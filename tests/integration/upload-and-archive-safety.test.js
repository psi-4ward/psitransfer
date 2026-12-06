'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('node:http');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'psitransfer-pr1-'));
process.env.PSITRANSFER_UPLOAD_DIR = tmpDir;

const { test, before, after } = require('node:test');
const assert = require('node:assert');

const config = require('../../config');
const tusMeta = require('../../lib/tusboy/tus-metadata');
const { parseHeaders } = require('../../lib/tusboy/tus-header-parser');
const tusErrors = require('../../lib/tusboy/errors');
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
        res.on('error', reject);
        res.on('close', () => {
          if (!res.complete) reject(new Error(`Response closed before end (status ${ res.statusCode })`));
        });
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
  assert.strictEqual(created.status, 201, `POST /files/ failed: ${ created.status } ${ created.body.toString() }`);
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

test('tusboy preconditionError returns 412 and parseHeaders omits invalid numeric headers', () => {
  const err = tusErrors.preconditionError('Missing header');
  assert.strictEqual(err.status, 412);
  assert.strictEqual(err.message, 'Missing header');

  const parsed = parseHeaders({
    'upload-length': 'NaN',
    'upload-offset': '-5',
    'upload-defer-length': '2',
    'tus-resumable': '1.0.0',
  });
  assert.strictEqual('uploadLength' in parsed, false);
  assert.strictEqual('uploadOffset' in parsed, false);
  assert.strictEqual('uploadDeferLength' in parsed, false);
  assert.strictEqual(parsed.tusResumable, '1.0.0');
});

test('invalid Upload-Length cannot bypass maxBucketSize or leave phantom entries', async (t) => {
  const prevBucket = config.maxBucketSize;
  const prevFile = config.maxFileSize;
  config.maxBucketSize = 100;
  config.maxFileSize = 100;
  t.after(() => {
    config.maxBucketSize = prevBucket;
    config.maxFileSize = prevFile;
  });

  const sid = 'aa1100000001';
  for (const badLen of ['NaN', '-10', '1.5', 'abc', '99999999999999999999999']) {
    const res = await request('POST', '/files/', {
      ...TUS,
      'Upload-Length': badLen,
      'Upload-Metadata': tusMeta.encode({ name: 'a.txt', sid, retention: '3600' }),
    });
    assert.strictEqual(res.status, 400, `Upload-Length=${ badLen } should be 400`);
  }

  assert.strictEqual((await request('GET', `/${ sid }.json`)).status, 404);

  await uploadFile(sid, 'first.txt', Buffer.alloc(60, 0x41));
  const overLimit = await request('POST', '/files/', {
    ...TUS,
    'Upload-Length': '50',
    'Upload-Metadata': tusMeta.encode({ name: 'second.txt', sid, retention: '3600' }),
  });
  assert.strictEqual(overLimit.status, 413);
});

test('missing Tus-Resumable, Upload-Defer-Length, and POST /files/:extra fail cleanly without phantom DB entries', async () => {
  const sid1 = 'aa1100000002';
  const noTus = await request('POST', '/files/', {
    'Upload-Length': '5',
    'Upload-Metadata': tusMeta.encode({ name: 'a.txt', sid: sid1, retention: '3600' }),
  });
  assert.strictEqual(noTus.status, 412);
  assert.strictEqual((await request('GET', `/${ sid1 }.json`)).status, 404);

  const sid2 = 'aa1100000003';
  const deferred = await request('POST', '/files/', {
    ...TUS,
    'Upload-Length': '5',
    'Upload-Defer-Length': '1',
    'Upload-Metadata': tusMeta.encode({ name: 'a.txt', sid: sid2, retention: '3600' }),
  });
  assert.strictEqual(deferred.status, 412);
  assert.strictEqual((await request('GET', `/${ sid2 }.json`)).status, 404);

  const sid3 = 'aa1100000004';
  const badPath = await request('POST', '/files/unexpected', {
    ...TUS,
    'Upload-Length': '5',
    'Upload-Metadata': tusMeta.encode({ name: 'a.txt', sid: sid3, retention: '3600' }),
  });
  assert.strictEqual(badPath.status, 404);
  assert.strictEqual((await request('GET', `/${ sid3 }.json`)).status, 404);
});

test('X-HTTP-Method-Override: PATCH is enforced by /files middleware and creates no phantom entries', async () => {
  const sid = 'aa1100000005';
  const payload = Buffer.from('override-body');
  const created = await request('POST', '/files/', {
    ...TUS,
    'Upload-Length': String(payload.length),
    'Upload-Metadata': tusMeta.encode({ name: 'ov.txt', sid, retention: '3600' }),
  });
  assert.strictEqual(created.status, 201);

  const patched = await request('POST', created.headers.location, {
    ...TUS,
    'X-HTTP-Method-Override': 'PATCH',
    'Upload-Offset': '0',
    'Content-Type': 'application/offset+octet-stream',
    'Content-Length': String(payload.length),
  }, payload);
  assert.strictEqual(patched.status, 204);

  const locked = await request('POST', `/files/${ sid }?lock=yes`, {
    'X-HTTP-Method-Override': 'PATCH',
  });
  assert.strictEqual(locked.status, 204);

  const blocked = await request('POST', created.headers.location, {
    ...TUS,
    'X-HTTP-Method-Override': 'PATCH',
    'Upload-Offset': String(payload.length),
    'Content-Type': 'application/offset+octet-stream',
    'Content-Length': '0',
  }, Buffer.alloc(0));
  assert.strictEqual(blocked.status, 400);
});

test('archive downloads set Content-Type properly and handle missing backing files without crashing', async () => {
  const sid = 'aa1100000006';
  await uploadFile(sid, 'a.txt', Buffer.from('alpha'));
  await uploadFile(sid, 'b.txt', Buffer.from('beta'));

  const list = JSON.parse((await request('GET', `/${ sid }.json`)).body.toString('utf8'));
  const zipRes = await request('GET', `/files/${ sid }++${ list.archiveToken }.zip`);
  assert.strictEqual(zipRes.status, 200);
  assert.strictEqual(zipRes.headers['content-type'], 'application/zip');
  assert.strictEqual(zipRes.headers['contenttype'], undefined);

  const tarRes = await request('GET', `/files/${ sid }++${ list.archiveToken }.tar.gz`);
  assert.strictEqual(tarRes.status, 200);
  assert.strictEqual(tarRes.headers['content-type'], 'application/x-gtar');
  assert.strictEqual(tarRes.headers['contenttype'], undefined);

  const missingSid = 'aa1100000007';
  const loc = await uploadFile(missingSid, 'gone.txt', Buffer.from('ephemeral'), { retention: 'one-time' });
  const key = loc.split('++')[1];
  const listMissing = JSON.parse((await request('GET', `/${ missingSid }.json`)).body.toString('utf8'));
  fs.unlinkSync(path.join(tmpDir, missingSid, key));

  const badZip = await request('GET', `/files/${ missingSid }++${ listMissing.archiveToken }.zip`);
  assert.strictEqual(badZip.status, 500);
  const badTar = await request('GET', `/files/${ missingSid }++${ listMissing.archiveToken }.tar.gz`);
  assert.strictEqual(badTar.status, 500);

  assert.strictEqual((await request('GET', '/lang.json')).status, 200);
});
