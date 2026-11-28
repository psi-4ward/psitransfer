'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Readable, PassThrough } = require('node:stream');
const S3Store = require('../../lib/stores/s3Store');
const errors = require('../../lib/tusboy/store/errors');
const memoryS3 = require('../helpers/memory-s3');

function setup() {
  const store = new S3Store({ bucket: 'test', region: 'us-east-1' });
  store.s3Client.send = memoryS3();
  return store;
}
const data = text => Readable.from([Buffer.from(text)]);
const contents = async stream => {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
};

test('S3 resume offset includes buffered bytes and preserves exact content', async () => {
  const store = setup();
  await store.create('sid++key', { uploadLength: 10, metadata: { name: '100%20real.txt' } });
  assert.equal((await store.append('sid++key', data('hello'), 0)).offset, 5);
  assert.equal((await store.info('sid++key')).offset, 5);
  assert.equal((await store.append('sid++key', data('world'), 5)).offset, 10);
  assert.equal((await contents(store.createReadStream('sid++key'))).toString(), 'helloworld');
  assert.equal((await store.info('sid++key')).metadata.name, '100%20real.txt');
  assert.equal(store.uploadBuffers.size, 0);
});

test('S3 rejects offset mismatch without destroying the upload', async () => {
  const store = setup();
  await store.create('sid++key', { uploadLength: 5 });
  await assert.rejects(store.append('sid++key', data('hello'), 2), errors.OffsetMismatch);
  assert.equal((await store.append('sid++key', data('hello'), 0)).offset, 5);
});

test('S3 rejects declared and streamed bodies exceeding Upload-Length', async () => {
  const store = setup();
  await store.create('sid++key', { uploadLength: 5 });
  await assert.rejects(store.append('sid++key', data('hello!'), 0, { contentLength: 6 }), errors.UploadLengthExceeded);
  await assert.rejects(store.append('sid++key', data('hello!'), 0), errors.UploadLengthExceeded);
  assert.equal((await store.info('sid++key')).offset, 0);
  assert.equal((await store.append('sid++key', data('hello'), 0)).offset, 5);
});

test('S3 rejects concurrent writes and releases the lock afterward', async () => {
  const store = setup();
  await store.create('sid++key', { uploadLength: 5 });
  const stream = new PassThrough();
  const pending = store.append('sid++key', stream, 0);
  await assert.rejects(store.append('sid++key', data('hello'), 0), errors.UploadLocked);
  stream.end('hello');
  assert.equal((await pending).offset, 5);
  assert.equal(store.appending.size, 0);
});

test('S3 multipart boundary preserves buffered data across requests', async () => {
  const store = setup();
  const first = Buffer.alloc(6 * 1024 * 1024, 'a');
  const second = Buffer.alloc(6 * 1024 * 1024, 'b');
  await store.create('sid++key', { uploadLength: first.length + second.length });
  const result = await store.append('sid++key', Readable.from([first]), 0);
  assert.equal(result.offset, first.length);
  await store.append('sid++key', Readable.from([second]), result.offset);
  assert.deepEqual(await contents(store.createReadStream('sid++key')), Buffer.concat([first, second]));
});

test('S3 range starting and ending at zero reads one byte', async () => {
  const store = setup();
  await store.create('sid++key', { uploadLength: 5 });
  await store.append('sid++key', data('hello'), 0);
  assert.equal((await contents(store.createReadStream('sid++key', 0, 0))).toString(), 'h');
});

test('S3 aborted upload keeps accepted bytes and can resume', async () => {
  const store = setup();
  await store.create('sid++key', { uploadLength: 5 });
  const stream = new PassThrough();
  const pending = store.append('sid++key', stream, 0);
  // Attach the rejection assertion before aborting the request.
  const rejected = assert.rejects(pending, errors.RequestAborted);
  stream.write('he');
  await new Promise(resolve => setImmediate(resolve));
  stream.destroy(Object.assign(new Error('Request aborted'), { code: 'ECONNRESET' }));
  await rejected;
  assert.equal((await store.info('sid++key')).offset, 2);
  assert.equal((await store.append('sid++key', data('llo'), 2)).offset, 5);
  assert.equal((await contents(store.createReadStream('sid++key'))).toString(), 'hello');
});
