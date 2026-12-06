'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('node:http');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'psitransfer-pr3-'));
process.env.PSITRANSFER_UPLOAD_DIR = tmpDir;

const { test, before, after } = require('node:test');
const assert = require('node:assert');

const tusMeta = require('../../lib/tusboy/tus-metadata');
const Store = require('../../lib/store');
const DB = require('../../lib/db');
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

async function uploadFile(sid, name, content, extraMeta = {}) {
  const meta = { name, sid, retention: '3600', ...extraMeta };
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
  return created.headers.location;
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

test('Object.prototype property names return 404 instead of 500', async () => {
  for (const p of ['/constructor', '/toString', '/valueOf', '/__proto__', '/constructor.json', '/toString.json', '/files/constructor++00000000000000000000000000000000.zip']) {
    const res = await request('GET', p);
    assert.strictEqual(res.status, 404, `GET ${ p } should be 404, got ${ res.status }`);
  }
});

test('tusMeta.decode drops prototype-polluting keys and returns a null-prototype object', () => {
  const decoded = tusMeta.decode('__proto__ YQ==,constructor Yg==,prototype Yw==,name Zm9v');
  assert.strictEqual(Object.getPrototypeOf(decoded), null);
  assert.strictEqual(decoded.name, 'foo');
  assert.strictEqual(decoded.constructor, undefined);
  assert.strictEqual(decoded.prototype, undefined);
});

test('Tus HEAD strips password hash and survives locked/downloaded metadata types', async () => {
  const sid = 'bb1100000001';
  const loc = await uploadFile(sid, 'secret.txt', Buffer.from('hello'), { password: 'top-secret-password' });

  assert.strictEqual((await request('PATCH', `/files/${ sid }?lock=yes`)).status, 204);
  assert.strictEqual((await request('GET', loc)).status, 200);
  await new Promise(r => setTimeout(r, 30));

  const head = await request('HEAD', loc, TUS);
  assert.strictEqual(head.status, 200);
  const meta = tusMeta.decode(head.headers['upload-metadata'] || '');
  assert.strictEqual(meta.name, 'secret.txt');
  assert.strictEqual(meta.password, undefined);
  assert.strictEqual(meta.buckedLocked, undefined);
  assert.strictEqual(meta.lastDownload, undefined);
  assert.doesNotMatch(head.headers['upload-metadata'] || '', /argon2/i);
});

test('GET /:sid.json strips password hashes, handles query strings, and ignores query-spoofed .json', async () => {
  const sid = 'bb1100000002';
  await uploadFile(sid, 'doc.txt', Buffer.from('content'), { password: 'mypassword' });

  const jsonRes = await request('GET', `/${ sid }.json?v=1`, { 'x-download-pass': 'mypassword' });
  assert.strictEqual(jsonRes.status, 200);
  const raw = jsonRes.body.toString('utf8');
  assert.doesNotMatch(raw, /\$argon2/);
  const data = JSON.parse(raw);
  assert.strictEqual(data.items[0].metadata._password, true);
  assert.strictEqual(data.items[0].metadata.password, undefined);

  const htmlRes = await request('GET', `/${ sid }?probe=.json`);
  assert.strictEqual(htmlRes.status, 200);
  assert.match(htmlRes.headers['content-type'] || '', /text\/html/i);
});

test('Upload-Metadata cannot inject internal server fields like buckedLocked', async () => {
  const sid = 'bb1100000003';
  await uploadFile(sid, 'one.txt', Buffer.from('1'), { buckedLocked: 'true' });
  await uploadFile(sid, 'two.txt', Buffer.from('2'));
  const list = JSON.parse((await request('GET', `/${ sid }.json`)).body.toString('utf8'));
  assert.strictEqual(list.items.length, 2);
  assert.strictEqual(list.items[0].metadata.buckedLocked, undefined);
});

test('DB updateLastDownload and updateMetadata tolerate missing buckets', async () => {
  const unitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'psitransfer-pr3-db-'));
  try {
    const db = new DB(unitDir, new Store(unitDir));
    db.init();
    await db.updateLastDownload('nonexistent', 'key');
    await db.updateMetadata('nonexistent', 'key', { buckedLocked: true });
    assert.strictEqual(db.get('constructor'), undefined);
    assert.strictEqual(db.isLocked('constructor'), false);
  } finally {
    fs.rmSync(unitDir, { recursive: true, force: true });
  }
});
