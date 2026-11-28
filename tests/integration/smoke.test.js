'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { GenericContainer, Wait } = require('testcontainers');
const { S3Client, CreateBucketCommand } = require('@aws-sdk/client-s3');
const axios = require('axios');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const tusMeta = require('../../lib/tusboy/tus-metadata');

async function startApp(port, storage, uploadDir) {
  const child = spawn(process.execPath, ['app.js'], {
    cwd: path.join(__dirname, '../..'),
    env: { ...process.env, NODE_ENV: 'test', PSITRANSFER_PORT: String(port),
      PSITRANSFER_STORAGE: JSON.stringify(storage), PSITRANSFER_UPLOAD_DIR: uploadDir },
  });
  let logs = '';
  child.stdout.on('data', chunk => { logs += chunk; });
  child.stderr.on('data', chunk => { logs += chunk; });
  const baseUrl = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error(`Application exited: ${logs}`);
    try {
      await axios.get(`${baseUrl}/robots.txt`, { timeout: 500 });
      return child;
    } catch {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  child.kill();
  throw new Error(`Application did not start: ${logs}`);
}

async function stopApp(child) {
  if (child && child.exitCode === null) {
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  }
}

async function transfer(baseUrl, retention) {
  const body = Buffer.from('Smoke test with two resumable chunks');
  const created = await axios.post(`${baseUrl}/files/`, null, { headers: {
    'Tus-Resumable': '1.0.0', 'Upload-Length': String(body.length),
    'Upload-Metadata': tusMeta.encode({ sid: randomUUID().replace(/-/g, ''),
      name: 'smoke.txt', retention, type: 'text/plain' }),
  } });
  assert.equal(created.status, 201);
  const url = new URL(created.headers.location, baseUrl).href;
  for (const [offset, chunk] of [[0, body.subarray(0, 10)], [10, body.subarray(10)]]) {
    const patched = await axios.patch(url, chunk, { headers: {
      'Tus-Resumable': '1.0.0', 'Upload-Offset': String(offset),
      'Content-Type': 'application/offset+octet-stream',
    } });
    assert.equal(patched.status, 204);
    assert.equal(+patched.headers['upload-offset'], offset + chunk.length);
  }
  const downloaded = await axios.get(url, { responseType: 'arraybuffer' });
  assert.deepEqual(Buffer.from(downloaded.data), body);
}

describe('Smoke Tests - Full Application Flow', {
  timeout: 120000, skip: process.env.PSITRANSFER_TEST_S3 !== '1',
}, () => {
  let dir;
  before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'psi-smoke-')); });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  describe('Filesystem Storage Backend', () => {
    let child;
    before(async () => { child = await startApp(3100, { type: 'filesystem' }, dir); });
    after(async () => stopApp(child));
    it('uploads and downloads ordinary and one-time files', async () => {
      await transfer('http://127.0.0.1:3100', '3600');
      await transfer('http://127.0.0.1:3100', 'one-time');
    });
  });

  describe('S3 Storage Backend (LocalStack)', () => {
    let container, child, client;
    before(async () => {
      container = await new GenericContainer('localstack/localstack:4.10.0')
        .withEnvironment({ SERVICES: 's3' })
        .withExposedPorts(4566)
        .withWaitStrategy(Wait.forLogMessage('Ready.'))
        .start();
      const storage = {
        type: 's3', bucket: 'psitransfer-smoke-test', region: 'us-east-1',
        endpoint: `http://${container.getHost()}:${container.getMappedPort(4566)}`,
        credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
      };
      client = new S3Client({ ...storage, forcePathStyle: true });
      await client.send(new CreateBucketCommand({ Bucket: storage.bucket }));
      child = await startApp(3101, storage, dir);
    });
    after(async () => {
      await stopApp(child);
      if (client) client.destroy();
      if (container) await container.stop();
    });
    it('uploads and downloads ordinary and one-time S3 files', async () => {
      await transfer('http://127.0.0.1:3101', '3600');
      await transfer('http://127.0.0.1:3101', 'one-time');
    });
  });
});
