'use strict';
const { Readable } = require('node:stream');

// An isolated S3 command double; LocalStack remains the service integration test.
module.exports = function memoryS3() {
  const objects = new Map();
  const uploads = new Map();
  let nextUpload = 0;
  return async command => {
    const { Key, Body, UploadId, PartNumber, MultipartUpload, Range } = command.input;
    switch (command.constructor.name) {
      case 'ListObjectsV2Command':
        return { Contents: [...objects.keys()].map(Key => ({ Key })) };
      case 'CreateMultipartUploadCommand': {
        const id = String(++nextUpload);
        uploads.set(id, new Map());
        return { UploadId: id };
      }
      case 'PutObjectCommand':
        objects.set(Key, Buffer.from(Body));
        return {};
      case 'GetObjectCommand': {
        if (!objects.has(Key)) throw Object.assign(new Error('Missing object'), { name: 'NoSuchKey' });
        let body = objects.get(Key);
        if (Range) {
          const [, start, end] = /^bytes=(\d+)-(\d*)$/.exec(Range);
          body = body.subarray(+start, end ? +end + 1 : undefined);
        }
        const stream = Readable.from([body]);
        stream.transformToString = async () => body.toString();
        return { Body: stream };
      }
      case 'HeadObjectCommand':
        if (!objects.has(Key)) throw Object.assign(new Error('Missing object'), { name: 'NotFound' });
        return { ContentLength: objects.get(Key).length };
      case 'UploadPartCommand':
        uploads.get(UploadId).set(PartNumber, Buffer.from(Body));
        return { ETag: String(PartNumber) };
      case 'CompleteMultipartUploadCommand':
        objects.set(Key, Buffer.concat(MultipartUpload.Parts.map(part => uploads.get(UploadId).get(part.PartNumber))));
        uploads.delete(UploadId);
        return {};
      case 'AbortMultipartUploadCommand':
        uploads.delete(UploadId);
        return {};
      case 'DeleteObjectCommand':
        objects.delete(Key);
        return {};
      default:
        throw new Error(`Unexpected command: ${command.constructor.name}`);
    }
  };
};
