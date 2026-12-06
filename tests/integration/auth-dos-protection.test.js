'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('node:http');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'psitransfer-pr4-'));
process.env.PSITRANSFER_UPLOAD_DIR = tmpDir;

const { test, before, after } = require('node:test');
const assert = require('node:assert');

const config = require('../../config');
const tusMeta = require('../../lib/tusboy/tus-metadata');
const { hashPassword, verifyPassword, PasswordBusyError } = require('../../lib/passwordHash');
const app = require('../../lib/endpoints');

const TUS = { 'Tus-Resumable': '1.0.0' };
let server;
let port;

function request(method, pathname, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, method, path: pathname, headers, agent: false },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
        }));
      }
    );
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

async function uploadFile(sid, name, content, password) {
  const meta = { name, sid, retention: '3600' };
  if (password) meta.password = password;
  const created = await request('POST', '/files/', {
    ...TUS,
    'Upload-Length': String(content.length),
    'Upload-Metadata': tusMeta.encode(meta),
  });
  assert.strictEqual(created.status, 201);
  const patched = await request('PATCH', created.headers.location, {
    ...TUS,
    'Upload-Offset': '0',
    'Content-Type': 'application/offset+octet-stream',
    'Content-Length': String(content.length),
  }, content);
  assert.strictEqual(patched.status, 204);
}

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

test('Argon2id concurrency cap rejects excess parallel checks with PasswordBusyError', async () => {
  assert.strictEqual(typeof PasswordBusyError, 'function');
  const hash = await hashPassword('busy-secret');
  const results = await Promise.allSettled(
    Array.from({ length: 28 }, () => verifyPassword(hash, 'wrong-guess'))
  );
  const busy = results.filter(
    r => r.status === 'rejected' && (r.reason instanceof PasswordBusyError || r.reason?.code === 'E_PASSWORD_BUSY')
  );
  const completed = results.filter(r => r.status === 'fulfilled');
  assert.ok(completed.length >= 20, `expected >=20 completed checks, got ${ completed.length }`);
  assert.ok(busy.length >= 1, `expected excess parallel checks to reject with PasswordBusyError, got ${ busy.length }`);
});

test('multi-file password-protected bucket unlocks cleanly and rejects mismatched per-file passwords', async () => {
  const sidSame = 'cc1100000001';
  for (let i = 0; i < 4; i++) {
    await uploadFile(sidSame, `f${ i }.txt`, Buffer.from('x'), 'shared-pass');
  }
  const ok = await request('GET', `/${ sidSame }.json`, { 'x-download-pass': 'shared-pass' });
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(JSON.parse(ok.body.toString('utf8')).items.length, 4);

  const sidMixed = 'cc1100000002';
  await uploadFile(sidMixed, 'a.txt', Buffer.from('a'), 'one');
  await uploadFile(sidMixed, 'b.txt', Buffer.from('b'), 'two');
  assert.strictEqual((await request('GET', `/${ sidMixed }.json`, { 'x-download-pass': 'one' })).status, 401);
  assert.strictEqual((await request('GET', `/${ sidMixed }.json`, { 'x-download-pass': 'two' })).status, 401);
});

test('failed password guesses are rate limited with 429 on upload, admin, and download endpoints', async (t) => {
  const prevUpload = config.uploadPass;
  const prevAdmin = config.adminPass;
  config.uploadPass = 'real-upload-pass';
  config.adminPass = 'real-admin-pass';
  t.after(() => {
    config.uploadPass = prevUpload;
    config.adminPass = prevAdmin;
  });

  // Missing password stays 401 and does not count toward failure limit
  for (let i = 0; i < 12; i++) {
    assert.strictEqual((await request('GET', '/config.json')).status, 401);
  }
  const uploadFails = await Promise.all(
    Array.from({ length: 10 }, () => request('GET', '/config.json', { 'x-passwd': 'wrong' }))
  );
  assert.ok(uploadFails.every(r => r.status === 403));
  const uploadBlocked = await request('GET', '/config.json', { 'x-passwd': 'wrong' });
  assert.strictEqual(uploadBlocked.status, 429);
  assert.ok(Number(uploadBlocked.headers['retry-after']) > 0);

  const adminFails = await Promise.all(
    Array.from({ length: 10 }, () => request('GET', '/admin/data.json', { 'x-passwd': 'wrong' }))
  );
  assert.ok(adminFails.every(r => r.status === 403));
  const adminBlocked = await request('GET', '/admin/data.json', { 'x-passwd': 'wrong' });
  assert.strictEqual(adminBlocked.status, 429);

  config.uploadPass = false;
  const sid = 'cc1100000003';
  await uploadFile(sid, 'rl.txt', Buffer.from('secret'), 'real-dl-password');
  const dlFails = await Promise.all(
    Array.from({ length: 10 }, () => request('GET', `/${ sid }.json`, { 'x-download-pass': 'wrong' }))
  );
  assert.ok(dlFails.every(r => r.status === 401));
  const dlBlocked = await request('GET', `/${ sid }.json`, { 'x-download-pass': 'wrong' });
  assert.strictEqual(dlBlocked.status, 429);
});
