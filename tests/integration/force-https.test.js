'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('node:http');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'psitransfer-pr2-'));
process.env.PSITRANSFER_UPLOAD_DIR = tmpDir;
process.env.PSITRANSFER_FORCE_HTTPS = 'true';
process.env.PSITRANSFER_TRUST_PROXY = '1';

const { test, before, after } = require('node:test');
const assert = require('node:assert');

const app = require('../../lib/endpoints');

let server;
let port;

function request(pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, method: 'GET', path: pathname, headers, agent: false },
      (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
      }
    );
    req.on('error', reject);
    req.end();
  });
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

test('forceHttps keeps explicit trustProxy setting instead of overwriting with true', () => {
  assert.strictEqual(app.get('trust proxy'), 1);
});

test('forceHttps redirects normal paths and neutralizes leading double-slashes', async () => {
  const normal = await request('/some/path?x=1', { Host: 'example.com' });
  assert.strictEqual(normal.status, 302);
  assert.strictEqual(normal.headers.location, 'https://example.com/some/path?x=1');

  const doubleSlash = await request('//evil.example/steal', { Host: 'example.com' });
  assert.strictEqual(doubleSlash.status, 302);
  assert.strictEqual(doubleSlash.headers.location, 'https://example.com/evil.example/steal');
});
