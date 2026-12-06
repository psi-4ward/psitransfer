'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('node:http');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'psitransfer-put-'));
process.env.PSITRANSFER_UPLOAD_DIR = tmpDir;
process.env.PSITRANSFER_ADMIN_PASS = 'admin-secret';
process.env.PSITRANSFER_UPLOAD_PASS = 'upload-secret';
process.env.PSITRANSFER_MAX_FILE_SIZE = String(64 * 1024);
process.env.PSITRANSFER_MAX_BUCKET_SIZE = String(128 * 1024);

const { test, before, after } = require('node:test');
const assert = require('node:assert');

const tusMeta = require('../../lib/tusboy/tus-metadata');
const app = require('../../lib/endpoints');

const TUS = { 'Tus-Resumable': '1.0.0' };
const ADMIN_AUTH = { 'x-passwd': 'admin-secret' };
const UPLOAD_AUTH = { 'x-passwd': 'upload-secret' };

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

async function tusUpload(sid, name, content, extra = {}) {
  const authHeader = extra.authHeader || UPLOAD_AUTH;
  const created = await request('POST', '/files/', {
    ...TUS,
    ...authHeader,
    'Upload-Length': String(content.length),
    'Upload-Metadata': tusMeta.encode({ name, sid, retention: extra.retention || '3600' }),
  });
  if (created.status !== 201) return { created };
  const fid = decodeURIComponent(created.headers.location.split('/').pop());
  const patched = await request('PATCH', `/files/${ encodeURIComponent(fid) }`, {
    ...TUS,
    ...authHeader,
    'Upload-Offset': '0',
    'Content-Type': 'application/offset+octet-stream',
  }, content);
  assert.strictEqual(patched.status, 204);
  if (extra.lock !== false) {
    assert.strictEqual((await request('PATCH', `/files/${ sid }?lock=yes`, authHeader)).status, 204);
  }
  return { created, fid, deleteToken: created.headers['x-delete-token'] };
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

test('PUT API supports curl -T uploads, JSON payloads, and size limits', async () => {
  assert.strictEqual((await request('PUT', '/a.txt', {}, Buffer.from('x'))).status, 401);

  const payload = Buffer.from('hello curl -T');
  const res = await request('PUT', '/a.txt', { ...UPLOAD_AUTH, 'Content-Length': String(payload.length) }, payload);
  assert.strictEqual(res.status, 201);
  const sid = res.headers['x-sid'];
  assert.ok(res.headers['x-delete-token']);
  assert.ok(res.body.toString('utf8').trim().endsWith(`/${ sid }`));

  const jsonBody = Buffer.from(JSON.stringify({ ok: true }));
  const jsonRes = await request('PUT', '/files/data.json', {
    ...UPLOAD_AUTH,
    'Content-Type': 'application/json',
    'Accept': 'application/json',
  }, jsonBody);
  assert.strictEqual(jsonRes.status, 201);
  const info = JSON.parse(jsonRes.body.toString('utf8'));
  const dl = await request('GET', `/files/${ info.sid }++${ info.key }`);
  assert.ok(dl.body.equals(jsonBody));

  const tooBig = Buffer.alloc(70 * 1024, 'z');
  assert.strictEqual((await request('PUT', '/big.bin', { ...UPLOAD_AUTH, 'Transfer-Encoding': 'chunked' }, tooBig)).status, 413);
});

test('self-delete never deletes on GET and deletes on POST/DELETE', async () => {
  const sid = 'selfdel00001';
  const up = await tusUpload(sid, 'file.txt', Buffer.from('bye'));
  assert.ok(up.deleteToken);

  assert.strictEqual((await request('GET', `/delete/${ sid }/invalid`)).status, 404);
  const getConfirm = await request('GET', `/delete/${ sid }/${ up.deleteToken }`);
  assert.strictEqual(getConfirm.status, 200);
  assert.strictEqual((await request('GET', `/${ sid }.json`)).status, 200);

  assert.strictEqual((await request('DELETE', `/delete/${ sid }/${ up.deleteToken }`)).status, 200);
  assert.strictEqual((await request('GET', `/${ sid }.json`)).status, 404);
});

test('single-use upload invites enforce limits and expire after bucket lock', async () => {
  const invRes = await request('POST', '/invites', {
    ...ADMIN_AUTH,
    'Content-Type': 'application/json',
  }, JSON.stringify({ maxUses: 1, maxFileSize: 512, retention: '3600', label: 'guest' }));
  assert.strictEqual(invRes.status, 201);
  const inv = JSON.parse(invRes.body.toString('utf8'));

  const cfg = JSON.parse((await request('GET', '/config.json', { 'x-invite-token': inv.token })).body.toString('utf8'));
  assert.strictEqual(cfg.maxFileSize, 512);

  const over = await tusUpload('inv000000001', 'big.bin', Buffer.alloc(1024, 'x'), {
    authHeader: { 'x-invite-token': inv.token },
    retention: '3600',
  });
  assert.strictEqual(over.created.status, 413);

  const ok = await tusUpload('inv000000002', 'ok.txt', Buffer.from('hi'), {
    authHeader: { 'x-invite-token': inv.token },
    retention: '3600',
    lock: true,
  });
  assert.strictEqual(ok.created.status, 201);

  const reused = await tusUpload('inv000000003', 'again.txt', Buffer.from('no'), {
    authHeader: { 'x-invite-token': inv.token },
    retention: '3600',
  });
  assert.strictEqual(reused.created.status, 403);
});

test('disambiguateFileNames resolves duplicate folder filenames cleanly', async () => {
  const { disambiguateFileNames } = await import('../../app/src/common/fileNames.js');
  assert.deepStrictEqual(
    disambiguateFileNames([], [
      { name: 'report.pdf', fullPath: '/q1/report.pdf' },
      { name: 'report.pdf', fullPath: '/q2/report.pdf' },
    ]),
    ['q1 - report.pdf', 'q2 - report.pdf']
  );
  assert.deepStrictEqual(
    disambiguateFileNames(['a.txt'], [{ name: 'a.txt' }, { name: 'a.txt' }]),
    ['a (2).txt', 'a (3).txt']
  );
});
