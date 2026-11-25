'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createHash } = require('node:crypto');
const { S3Client } = require('@aws-sdk/client-s3');
const memoryS3 = require('../helpers/memory-s3');

process.env.PSITRANSFER_STORAGE = JSON.stringify({
  type: 's3', bucket: 'test', region: 'us-east-1',
  credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
});
const originalSend = S3Client.prototype.send;
S3Client.prototype.send = memoryS3();
const app = require('../../lib/endpoints');
const tusMeta = require('../../lib/tusboy/tus-metadata');
const TUS = { 'Tus-Resumable': '1.0.0' };
let server, port;

function request(method, path, headers = {}, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method, path, headers, agent: false }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end(body);
  });
}
async function upload(sid, retention = 'one-time') {
  const created = await request('POST', '/files/', {
    ...TUS, 'Upload-Length': '10',
    'Upload-Metadata': tusMeta.encode({ name: 'file.txt', sid, retention, type: 'text/plain' }),
  });
  assert.equal(created.status, 201);
  const fid = decodeURIComponent(created.headers.location.split('/').pop());
  for (const [offset, body] of [[0, 'hello'], [5, 'world']]) {
    const patched = await request('PATCH', `/files/${fid}`, {
      ...TUS, 'Upload-Offset': String(offset), 'Content-Type': 'application/offset+octet-stream',
    }, body);
    assert.equal(patched.status, 204);
    assert.equal(+patched.headers['upload-offset'], offset + body.length);
  }
  return fid;
}
before(async () => {
  server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});
after(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  S3Client.prototype.send = originalSend;
});

test('S3 ordinary files redirect to a signed URL', async () => {
  const fid = await upload('s3normal', '3600');
  const res = await request('GET', `/files/${fid}`);
  assert.equal(res.status, 302);
  assert.match(res.headers.location, /X-Amz-Signature=/);
});

test('S3 HEAD preserves one-time files; concurrent GET delivers exact content once', async () => {
  const fid = await upload('s3onetime');
  assert.equal((await request('HEAD', `/files/${fid}`)).status, 200);
  const results = await Promise.all(Array.from({ length: 10 }, () => request('GET', `/files/${fid}`)));
  const success = results.filter(res => res.status === 200);
  assert.equal(success.length, 1);
  assert.equal(success[0].body.toString(), 'helloworld');
  assert.equal(results.filter(res => res.status === 404).length, 9);
});

for (const format of ['zip', 'tar.gz']) {
  test(`S3 ${format} archive streams both files and consumes one-time files`, async () => {
    const sid = format === 'zip' ? 's3zip' : 's3tar';
    const fids = [await upload(sid), await upload(sid)];
    const keys = fids.map(fid => fid.split('++')[1]).join();
    const token = createHash('sha256').update(keys).digest('hex').slice(0, 32);
    const res = await request('GET', `/files/${sid}++${token}.${format}`);
    assert.equal(res.status, 200);
    assert.ok(res.body.length > 20);
    for (const fid of fids) assert.equal((await request('GET', `/files/${fid}`)).status, 404);
  });
}


test('S3 completed range download consumes a one-time file', async () => {
  const fid = await upload('s3range');
  const invalid = await request('GET', `/files/${fid}`, { Range: 'bytes=100-200' });
  assert.equal(invalid.status, 416);
  const res = await request('GET', `/files/${fid}`, { Range: 'bytes=0-4' });
  assert.equal(res.status, 206);
  assert.equal(res.headers['content-range'], 'bytes 0-4/10');
  assert.equal(res.body.toString(), 'hello');
  assert.equal((await request('GET', `/files/${fid}`)).status, 404);
});
