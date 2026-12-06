'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('node:http');
const { execFileSync } = require('node:child_process');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'psitransfer-preview-'));
process.env.PSITRANSFER_UPLOAD_DIR = tmpDir;

const { test, before, after } = require('node:test');
const assert = require('node:assert');

const tusMeta = require('../../lib/tusboy/tus-metadata');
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
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      }
    );
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

async function upload(sid, name, type, content) {
  const created = await request('POST', '/files/', {
    ...TUS,
    'Upload-Length': String(content.length),
    'Upload-Metadata': tusMeta.encode({ name, sid, retention: '3600', type }),
  });
  assert.strictEqual(created.status, 201);
  const fid = decodeURIComponent(created.headers.location.split('/').pop());
  const patched = await request('PATCH', `/files/${ encodeURIComponent(fid) }`, {
    ...TUS,
    'Upload-Offset': '0',
    'Content-Type': 'application/offset+octet-stream',
  }, content);
  assert.strictEqual(patched.status, 204);
  return fid;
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

test('SVG is served as sandboxed image/svg+xml, HTML is not served as text/html', async () => {
  const svgFid = await upload('previewsvg', 'icon.svg', 'image/svg+xml',
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle r="10"/></svg>'));
  const htmlFid = await upload('previewsvg', 'page.html', 'text/html', Buffer.from('<script>alert(1)</script>'));

  const svg = await request('GET', `/files/${ svgFid }`);
  assert.strictEqual(svg.status, 200);
  assert.ok(svg.headers['content-type'].startsWith('image/svg+xml'));
  assert.ok(svg.headers['content-security-policy'].includes('sandbox'));
  assert.strictEqual(svg.headers['x-content-type-options'], 'nosniff');
  assert.ok(svg.headers['content-disposition'].startsWith('attachment;'));

  const html = await request('GET', `/files/${ htmlFid }`);
  assert.strictEqual(html.status, 200);
  assert.ok(!html.headers['content-type'].includes('text/html'));
  // let the lastDownload metadata writes finish before the temp dir is removed
  await new Promise(resolve => setTimeout(resolve, 100));
});

test('uploadAppPath is not prefixed twice with baseUrl', () => {
  const configPath = path.resolve(__dirname, '../../config.js');
  const run = env => JSON.parse(execFileSync(process.execPath, ['-e',
    `const c = require(${ JSON.stringify(configPath) }); console.log(JSON.stringify([c.baseUrl, c.uploadAppPath]));`,
  ], { env: { ...process.env, ...env } }).toString());

  assert.deepStrictEqual(run({ PSITRANSFER_BASE_URL: '/psi', PSITRANSFER_UPLOAD_APP_PATH: '/psi' }), ['/psi/', '/psi/']);
  assert.deepStrictEqual(run({ PSITRANSFER_BASE_URL: '/psi/', PSITRANSFER_UPLOAD_APP_PATH: '/psi/up/' }), ['/psi/', '/psi/up/']);
  assert.deepStrictEqual(run({ PSITRANSFER_BASE_URL: '/psi', PSITRANSFER_UPLOAD_APP_PATH: '/upload' }), ['/psi/', '/psi/upload/']);
  assert.deepStrictEqual(run({ PSITRANSFER_BASE_URL: '/psi', PSITRANSFER_UPLOAD_APP_PATH: '/' }), ['/psi/', '/psi/']);
});

test('preview type ignores Office OpenXML files and sid parsing tolerates trailing slashes', async () => {
  const { getPreviewType, extractSidFromPathname } = await import('../../app/src/common/previewType.js');
  const max = 2 * 1024 * 1024;
  const office = [
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ];
  for (const type of office) {
    assert.strictEqual(getPreviewType({ size: 100, metadata: { name: 'x', type } }, max), false);
  }
  assert.strictEqual(getPreviewType({ size: 100, metadata: { name: 'a.xml', type: 'application/xml' } }, max), 'text');
  assert.strictEqual(getPreviewType({ size: 100, metadata: { name: 'a.json', type: 'application/json' } }, max), 'text');
  assert.strictEqual(getPreviewType({ size: 100, metadata: { name: 'a.svg', type: 'image/svg+xml' } }, max), 'image');
  assert.strictEqual(getPreviewType({ size: 100, metadata: { name: 'a.md', type: '' } }, max), 'text');

  assert.strictEqual(extractSidFromPathname('/abc'), 'abc');
  assert.strictEqual(extractSidFromPathname('/abc/'), 'abc');
  assert.strictEqual(extractSidFromPathname('/sub/abc//'), 'abc');
});
