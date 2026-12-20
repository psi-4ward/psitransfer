'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('node:http');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'psitransfer-password-hash-'));
process.env.PSITRANSFER_UPLOAD_DIR = tmpDir;

const { test, before, after } = require('node:test');
const assert = require('node:assert');

const tusMeta = require('../../lib/tusboy/tus-metadata');
const app = require('../../lib/endpoints');

const TUS = { 'Tus-Resumable': '1.0.0' };

let server;
let port;
let fid;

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
      }
    );
    req.on('error', reject);
    req.end();
  });
}

before(async () => {
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;

  const created = await request('POST', '/files/', {
    ...TUS,
    'Upload-Length': '10',
    'Upload-Metadata': tusMeta.encode({ name: 'file.bin', sid: 'protected', retention: '3600', password: 'secret' }),
  });
  assert.strictEqual(created.status, 201);
  fid = decodeURIComponent(created.headers.location.split('/').pop());
});

after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('bucket listing does not expose the password hash', async () => {
  const list = await request('GET', '/protected.json', { 'x-download-pass': 'secret' });
  assert.strictEqual(list.status, 200);
  const { items } = JSON.parse(list.body.toString());
  assert.strictEqual(items.length, 1);
  assert.ok(!('password' in items[0].metadata));
  assert.ok(!list.body.toString().includes('$argon2'));

  // the hash in the db is untouched, the password is still checked
  const denied = await request('GET', '/protected.json', { 'x-download-pass': 'wrong' });
  assert.strictEqual(denied.status, 401);
});

test('tus HEAD does not expose the password hash', async () => {
  const head = await request('HEAD', `/files/${ encodeURIComponent(fid) }`, TUS);
  assert.strictEqual(head.status, 200);
  const meta = tusMeta.decode(head.headers['upload-metadata']);
  assert.strictEqual(meta.name, 'file.bin');
  assert.ok(!('password' in meta));
});
