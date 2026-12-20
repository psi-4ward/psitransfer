'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('node:http');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'psitransfer-failed-creation-'));
process.env.PSITRANSFER_UPLOAD_DIR = tmpDir;

const { test, before, after } = require('node:test');
const assert = require('node:assert');

const tusMeta = require('../../lib/tusboy/tus-metadata');
const app = require('../../lib/endpoints');

let server;
let port;

function request(method, pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, method, path: pathname, headers, agent: false },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) });
        });
        // a download the server gives up on ends without 'end'
        res.on('error', reject);
        res.on('close', () => reject(new Error('response aborted')));
      }
    );
    req.on('error', reject);
    req.end();
  });
}

// Wait until the server-side close handlers have run
const tick = () => new Promise(resolve => setTimeout(resolve, 100));

before(async () => {
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});

after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// A creation without Tus-Resumable passes the metadata checks and is refused by tusboy afterwards
function failedCreation(sid) {
  return request('POST', '/files/', {
    'Upload-Length': '10',
    'Upload-Metadata': tusMeta.encode({ name: 'file.bin', sid, retention: '3600' }),
  });
}

test('a failed creation leaves no entry in the bucket', async () => {
  const created = await failedCreation('failedcreation');
  assert.notStrictEqual(created.status, 201);
  await tick();

  const list = await request('GET', '/failedcreation.json');
  assert.strictEqual(list.status, 404);
});

test('a failed creation does not count towards the bucket size', async () => {
  const config = require('../../config');
  const maxBucketSize = config.maxBucketSize;
  config.maxBucketSize = 15;
  try {
    await failedCreation('failedsize');
    await tick();

    const created = await request('POST', '/files/', {
      'Tus-Resumable': '1.0.0',
      'Upload-Length': '10',
      'Upload-Metadata': tusMeta.encode({ name: 'file.bin', sid: 'failedsize', retention: '3600' }),
    });
    assert.strictEqual(created.status, 201);
  } finally {
    config.maxBucketSize = maxBucketSize;
  }
});

test('an archive with a missing file fails without taking the server down', async () => {
  const created = await request('POST', '/files/', {
    'Tus-Resumable': '1.0.0',
    'Upload-Length': '10',
    'Upload-Metadata': tusMeta.encode({ name: 'file.bin', sid: 'missingfile', retention: '3600' }),
  });
  assert.strictEqual(created.status, 201);
  const fid = decodeURIComponent(created.headers.location.split('/').pop());

  // the file disappears below the entry
  fs.unlinkSync(path.join(tmpDir, 'missingfile', fid.split('++')[1]));

  const list = await request('GET', '/missingfile.json');
  assert.strictEqual(list.status, 200);
  const { archiveToken } = JSON.parse(list.body.toString());

  for (const format of ['zip', 'tar.gz']) {
    await request('GET', `/files/missingfile++${ archiveToken }.${ format }`).catch(() => {});
    await tick();
    const alive = await request('GET', '/missingfile.json');
    assert.strictEqual(alive.status, 200, `server answers after a failed ${ format } download`);
  }
});
