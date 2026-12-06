'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('path');

const configPath = path.resolve(__dirname, '../../config.js');

function loadConfigWithEnv(envOverrides) {
  const prev = {};
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('PSITRANSFER_')) {
      prev[key] = process.env[key];
      delete process.env[key];
    }
  }
  for (const [key, val] of Object.entries(envOverrides)) {
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }

  delete require.cache[configPath];
  try {
    return require(configPath);
  } finally {
    delete require.cache[configPath];
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('PSITRANSFER_')) delete process.env[key];
    }
    Object.assign(process.env, prev);
  }
}

test('PSITRANSFER_*=false disables password, logging, SSL, forceHttps and port keys', () => {
  const cfg = loadConfigWithEnv({
    PSITRANSFER_ADMIN_PASS: 'false',
    PSITRANSFER_UPLOAD_PASS: 'FALSE',
    PSITRANSFER_ACCESS_LOG: 'false',
    PSITRANSFER_FORCE_HTTPS: 'false',
    PSITRANSFER_SSL_KEY_FILE: 'false',
    PSITRANSFER_SSL_CERT_FILE: 'false',
    PSITRANSFER_PORT: 'false',
    PSITRANSFER_SSL_PORT: 'false',
  });

  assert.strictEqual(cfg.adminPass, false);
  assert.strictEqual(cfg.uploadPass, false);
  assert.strictEqual(cfg.accessLog, false);
  assert.strictEqual(cfg.forceHttps, false);
  assert.strictEqual(cfg.sslKeyFile, false);
  assert.strictEqual(cfg.sslCertFile, false);
  assert.strictEqual(cfg.port, false);
  assert.strictEqual(cfg.sslPort, false);
});

test('boolean config keys parse true/false/1/0 properly from env vars', () => {
  const disabled = loadConfigWithEnv({
    PSITRANSFER_REQUIRE_BUCKET_PASSWORD: 'false',
    PSITRANSFER_DISABLE_QR_CODE: '0',
  });
  assert.strictEqual(disabled.requireBucketPassword, false);
  assert.strictEqual(disabled.disableQrCode, false);

  const enabled = loadConfigWithEnv({
    PSITRANSFER_REQUIRE_BUCKET_PASSWORD: 'true',
    PSITRANSFER_DISABLE_QR_CODE: '1',
  });
  assert.strictEqual(enabled.requireBucketPassword, true);
  assert.strictEqual(enabled.disableQrCode, true);
});

test('trustProxy parses booleans, hop counts, and proxy address strings', () => {
  assert.strictEqual(loadConfigWithEnv({ PSITRANSFER_TRUST_PROXY: 'true' }).trustProxy, true);
  assert.strictEqual(loadConfigWithEnv({ PSITRANSFER_TRUST_PROXY: 'false' }).trustProxy, false);
  assert.strictEqual(loadConfigWithEnv({ PSITRANSFER_TRUST_PROXY: '1' }).trustProxy, 1);
  assert.strictEqual(loadConfigWithEnv({ PSITRANSFER_TRUST_PROXY: '10.0.0.1' }).trustProxy, '10.0.0.1');
  assert.strictEqual(loadConfigWithEnv({ PSITRANSFER_TRUST_PROXY: 'loopback' }).trustProxy, 'loopback');
});

test('JSON-typed nullable env vars still parse numbers and JSON strings', () => {
  const cfg = loadConfigWithEnv({
    PSITRANSFER_MAX_FILE_SIZE: '1048576',
    PSITRANSFER_MAX_BUCKET_SIZE: '2097152',
    PSITRANSFER_FILE_UPLOADED_WEBHOOK: '"http://example.invalid/hook"',
    PSITRANSFER_ADMIN_PASS: 'real-secret',
  });
  assert.strictEqual(cfg.maxFileSize, 1048576);
  assert.strictEqual(cfg.maxBucketSize, 2097152);
  assert.strictEqual(cfg.fileUploadedWebhook, 'http://example.invalid/hook');
  assert.strictEqual(cfg.adminPass, 'real-secret');
});
