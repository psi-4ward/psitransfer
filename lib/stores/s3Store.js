'use strict';
const {
  S3Client,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  DeleteObjectCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const debug = require('debug')('psitransfer:store:s3');
const httpErrors = require('http-errors');
const Store = require('./store');
const { PassThrough } = require('stream');
const { pipeline } = require('stream/promises');
const storeErrors = require('../tusboy/store/errors');

/**
 * S3-based storage implementation
 * Stores files and metadata in AWS S3 with signed URL support
 */
class S3Store extends Store {

  constructor(config) {
    super();
    this.bucket = config.bucket;
    this.region = config.region;
    this.signedUrlExpiry = config.signedUrlExpiry || 3600;
    this.s3PartSize = 5 * 1024 * 1024; // 5MB minimum S3 part size

    debug(`Initializing S3Store with bucket: ${this.bucket}, region: ${this.region}`);
    debug(`Credentials present: ${!!config.credentials}`);
    debug(`Endpoint: ${config.endpoint || 'default AWS'}`);

    // Initialize S3 client
    const s3Config = {
      region: this.region,
      credentials: config.credentials, // Optional: if not provided, SDK uses default credential chain
    };

    // Add endpoint and forcePathStyle for LocalStack/MinIO compatibility
    if (config.endpoint) {
      s3Config.endpoint = config.endpoint;
      s3Config.forcePathStyle = true; // Required for LocalStack and other S3-compatible services
      debug(`Using custom S3 endpoint: ${config.endpoint} with forcePathStyle`);
    }

    this.s3Client = new S3Client(s3Config);

    // In-memory buffers for accumulating TUS chunks before uploading to S3
    // Maps uploadId -> Buffer
    this.uploadBuffers = new Map();
    this.appending = new Set();

    debug(`Initialized S3Store with bucket: ${this.bucket}, region: ${this.region}`);
  }

  getType() {
    return 's3';
  }

  getFilename(fid) {
    // S3 key format: {sid}/{uuid}
    return fid.replace('++', '/');
  }

  /**
   * Get S3 key for metadata file
   */
  getMetadataKey(fid) {
    return this.getFilename(fid) + '.json';
  }

  async create(fid, opts = {}) {
    const key = this.getFilename(fid);
    debug(`Creating new S3 upload: ${key}`);

    try {
      // Start S3 multipart upload
      // Note: S3 metadata values must be ASCII-only, so encode non-ASCII characters
      const multipartCommand = new CreateMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        Metadata: {
          'original-filename': encodeURIComponent(opts.metadata?.name || ''),
          'content-type': opts.metadata?.type || 'application/octet-stream',
        },
      });

      const multipartResponse = await this.s3Client.send(multipartCommand);

      // Store metadata with S3 upload information
      const metadata = {
        ...opts,
        isPartial: true,
        s3UploadId: multipartResponse.UploadId,
        offset: 0,
        partNumber: 1,
        parts: [], // Array of {PartNumber, ETag}
      };

      // Save metadata as separate S3 object
      await this._saveMetadata(fid, metadata);

      debug(`Created S3 multipart upload: ${multipartResponse.UploadId}`);
      return { uploadId: fid };
    } catch (error) {
      debug(`Error creating S3 upload: ${error.message}`);
      throw error;
    }
  }

  async update(fid, data) {
    debug(`Updating metadata for: ${this.getFilename(fid)}`);
    await this._saveMetadata(fid, data);
    return data;
  }

  async info(fid) {
    const key = this.getFilename(fid);
    debug(`Fetching info for: ${key}`);

    try {
      // Get metadata from JSON file
      const metadata = await this._getMetadata(fid);

      // If upload is complete, get actual file size from S3
      if (!metadata.isPartial) {
        try {
          const headCommand = new HeadObjectCommand({
            Bucket: this.bucket,
            Key: key,
          });
          const headResponse = await this.s3Client.send(headCommand);
          metadata.size = headResponse.ContentLength;
          metadata.offset = headResponse.ContentLength;
        } catch (error) {
          // File might not exist yet if upload just started
          if (error.name !== 'NotFound') {
            throw error;
          }
        }
      } else {
        // For partial uploads, size is current offset
        metadata.size = metadata.offset || 0;
      }

      debug(`Fetched info for: ${key}, size: ${metadata.size}`);
      return metadata;
    } catch (error) {
      if (error.name === 'NoSuchKey' || error.name === 'NotFound') {
        throw httpErrors.NotFound();
      }
      throw error;
    }
  }

  async append(fid, readStream, tusOffset, { contentLength } = {}) {
    // Match the filesystem backend: validate before consuming the request and
    // allow only one writer per upload, including while fetching S3 metadata.
    if (this.appending.has(fid)) throw new storeErrors.UploadLocked();
    this.appending.add(fid);
    try {
      const metadata = await this._getMetadata(fid);
      if (metadata.offset !== tusOffset) {
        throw Object.assign(new storeErrors.OffsetMismatch(), { expected: metadata.offset });
      }
      const remaining = +metadata.uploadLength - metadata.offset;
      if (!(remaining >= 0) || contentLength > remaining) {
        throw new storeErrors.UploadLengthExceeded();
      }

      let buffer = this.uploadBuffers.get(fid) || Buffer.alloc(0);
      const uploadParts = async (final = false) => {
        while (buffer.length >= this.s3PartSize || (final && buffer.length)) {
          const part = buffer.subarray(0, this.s3PartSize);
          const response = await this.s3Client.send(new UploadPartCommand({
            Bucket: this.bucket,
            Key: this.getFilename(fid),
            UploadId: metadata.s3UploadId,
            PartNumber: metadata.partNumber,
            Body: part,
          }));
          metadata.parts.push({ PartNumber: metadata.partNumber++, ETag: response.ETag });
          buffer = buffer.subarray(part.length);
        }
      };

      try {
        for await (const chunk of readStream) {
          if (metadata.offset + chunk.length > +metadata.uploadLength) {
            throw new storeErrors.UploadLengthExceeded();
          }
          buffer = Buffer.concat([buffer, chunk]);
          // TUS offsets count received bytes, including the buffered remainder.
          metadata.offset += chunk.length;
          await uploadParts();
        }
        if (metadata.offset === +metadata.uploadLength) {
          await uploadParts(true);
          await this.s3Client.send(new CompleteMultipartUploadCommand({
            Bucket: this.bucket,
            Key: this.getFilename(fid),
            UploadId: metadata.s3UploadId,
            MultipartUpload: { Parts: metadata.parts },
          }));
          delete metadata.isPartial;
        }
      } catch (error) {
        if (error.code === 'ECONNRESET' || error.code === 'ERR_STREAM_PREMATURE_CLOSE') {
          throw new storeErrors.RequestAborted();
        }
        throw error;
      } finally {
        // Preserve accepted data on an aborted request or a rejected chunk.
        // Validation failures above never abort the existing multipart upload.
        if (buffer.length) this.uploadBuffers.set(fid, buffer);
        else this.uploadBuffers.delete(fid);
        metadata.size = metadata.offset;
        await this._saveMetadata(fid, metadata);
      }
      return { offset: metadata.offset, upload: metadata };
    } finally {
      this.appending.delete(fid);
    }
  }

  createReadStream(fid, start, end, cb) {
    const key = this.getFilename(fid);
    debug(`Creating read stream for: ${key}, range: ${start}-${end}`);

    // Create async stream
    const stream = new PassThrough();

    // Fetch file info and stream data
    (async () => {
      try {
        const info = await this.info(fid);

        let contentLength = info.size;
        if (start !== undefined || end !== undefined) {
          start = start ?? 0;
          end = end ?? info.size - 1;
          contentLength = end - start + 1;
        }

        // Call callback with metadata
        if (cb) {
          cb({ contentLength, metadata: info.metadata, info });
        }

        // Create S3 GetObject command with Range
        const getCommand = new GetObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Range: start !== undefined || end !== undefined ? `bytes=${start ?? 0}-${end ?? ''}` : undefined,
        });

        const response = await this.s3Client.send(getCommand);

        // Pipe S3 stream to our readable stream
        await pipeline(response.Body, stream);

      } catch (error) {
        stream.destroy(error);
      }
    })();

    return stream;
  }

  async del(fid) {
    const key = this.getFilename(fid);
    const metadataKey = this.getMetadataKey(fid);
    debug(`Deleting: ${key}`);

    try {
      // Delete metadata file
      await this.s3Client.send(new DeleteObjectCommand({
        Bucket: this.bucket,
        Key: metadataKey,
      }));
    } catch (error) {
      if (error.name !== 'NoSuchKey') {
        throw error;
      }
    }

    try {
      // Delete actual file
      await this.s3Client.send(new DeleteObjectCommand({
        Bucket: this.bucket,
        Key: key,
      }));
      debug(`Deleted: ${key}`);
    } catch (error) {
      if (error.name !== 'NoSuchKey') {
        throw error;
      }
    }

    // Clean up any lingering buffer
    this.uploadBuffers.delete(fid);
  }

  /**
   * Generate a presigned URL for downloading a file
   * @param {string} fid - File identifier
   * @param {object} options - Options for signed URL
   * @returns {Promise<string>} Presigned URL
   */
  async getSignedDownloadUrl(fid, options = {}) {
    const key = this.getFilename(fid);
    const info = await this.info(fid);

    debug(`Generating signed URL for: ${key}`);

    const command = new GetObjectCommand({
      Bucket: this.bucket,
      Key: key,
      ResponseContentDisposition: options.responseContentDisposition ||
        `attachment; filename="${options.filename || info.metadata?.name || 'download'}"`,
      ResponseContentType: info.metadata?.type || 'application/octet-stream',
    });

    const signedUrl = await getSignedUrl(this.s3Client, command, {
      expiresIn: options.expiresIn || this.signedUrlExpiry,
    });

    debug(`Generated signed URL (expires in ${options.expiresIn || this.signedUrlExpiry}s)`);
    return signedUrl;
  }

  /**
   * Save metadata to S3 as JSON object
   */
  async _saveMetadata(fid, metadata) {
    const metadataKey = this.getMetadataKey(fid);

    await this.s3Client.send(new PutObjectCommand({
      Bucket: this.bucket,
      Key: metadataKey,
      Body: JSON.stringify(metadata, null, 2),
      ContentType: 'application/json',
    }));
  }

  /**
   * Get metadata from S3 JSON object
   */
  async _getMetadata(fid) {
    const metadataKey = this.getMetadataKey(fid);

    const command = new GetObjectCommand({
      Bucket: this.bucket,
      Key: metadataKey,
    });

    const response = await this.s3Client.send(command);
    const body = await response.Body.transformToString();
    const metadata = JSON.parse(body);

    return metadata;
  }
}

module.exports = S3Store;
