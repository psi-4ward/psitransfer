'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('node:http');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'psitransfer-admin-'));
process.env.PSITRANSFER_UPLOAD_DIR = tmpDir;
process.env.PSITRANSFER_ADMIN_PASS = 'admin-secret';

const { test, before, after } = require('node:test');
const assert = require('node:assert');

const tusMeta = require('../../lib/tusboy/tus-metadata');
const app = require('../../lib/endpoints');

const TUS = { 'Tus-Resumable': '1.0.0' };
const AUTH = { 'x-passwd': 'admin-secret' };

let server;
let port;

function request(method, pathname, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, method, path: pathname, headers, agent: false },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      }
    );
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

async function upload(sid, name, content) {
  const created = await request('POST', '/files/', {
    ...TUS,
    'Upload-Length': String(content.length),
    'Upload-Metadata': tusMeta.encode({ name, sid, retention: '3600' }),
  });
  assert.strictEqual(created.status, 201);
  const fid = decodeURIComponent(created.headers.location.split('/').pop());
  const patched = await request('PATCH', `/files/${ encodeURIComponent(fid) }`, {
    ...TUS,
    'Upload-Offset': '0',
    'Content-Type': 'application/offset+octet-stream',
  }, content);
  assert.strictEqual(patched.status, 204);
  return { fid, key: fid.split('++')[1] };
}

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

test('admin endpoints track downloadCount and delete files and buckets', async () => {
  const sid = 'admindel0001';
  const f1 = await upload(sid, 'a.txt', Buffer.from('alpha'));
  const f2 = await upload(sid, 'b.txt', Buffer.from('beta'));

  assert.strictEqual((await request('GET', `/files/${ f1.fid }`)).status, 200);
  await tick();
  assert.strictEqual((await request('GET', `/files/${ f1.fid }`)).status, 200);
  await tick();

  const dataRes = await request('GET', '/admin/data.json', AUTH);
  assert.strictEqual(dataRes.status, 200);
  const dbJson = JSON.parse(dataRes.body.toString('utf8'));
  assert.strictEqual(dbJson[sid].find(f => f.key === f1.key).metadata.downloadCount, 2);

  // Unauthenticated delete is rejected
  assert.strictEqual((await request('DELETE', `/admin/${ sid }/${ f1.key }`)).status, 401);
  assert.strictEqual((await request('DELETE', `/admin/${ sid }`)).status, 401);

  // Delete individual file
  assert.strictEqual((await request('DELETE', `/admin/${ sid }/${ f1.key }`, AUTH)).status, 204);
  const afterOne = JSON.parse((await request('GET', `/${ sid }.json`)).body.toString('utf8'));
  assert.strictEqual(afterOne.items.length, 1);
  assert.strictEqual(afterOne.items[0].key, f2.key);

  // Delete entire bucket
  assert.strictEqual((await request('DELETE', `/admin/${ sid }`, AUTH)).status, 204);
  assert.strictEqual((await request('GET', `/${ sid }.json`)).status, 404);
  assert.strictEqual((await request('DELETE', `/admin/${ sid }`, AUTH)).status, 404);
});
