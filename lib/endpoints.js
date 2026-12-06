const pug = require('pug');
const express = require('express');
const morgan = require('morgan');
const compression = require('compression');
const path = require('path');
const fs = require("fs");
const assert = require('assert');
const { createHash, randomBytes, randomUUID, timingSafeEqual } = require('node:crypto');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const tar = require('tar-stream');
const config = require('../config');
const eventBus = require('./eventBus');
const tusboy = require('./tusboy');
const Store = require('./store');
const Invites = require('./invites');
const tusMeta = require('./tusboy/tus-metadata');
const utils = require('./utils');
const debug = require('debug')('psitransfer:main');
const { hashPassword, verifyPassword } = require('./passwordHash');

function toAsciiFallbackFilename(name, fallback = 'file') {
  const safe = utils.toSafeBasename(name, fallback);
  const normalized = safe.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  const ascii = normalized.replace(/[^\x20-\x7E]+/g, '').trim();
  const cleaned = ascii.replace(/["\\]/g, '_');
  if (cleaned) return cleaned;
  const fallbackSafe = utils.toSafeBasename(fallback, 'file');
  return fallbackSafe.replace(/[^\x20-\x7E]+/g, '').trim() || 'file';
}

function contentDispositionUtf8Filename(name, fallback = 'file') {
  const safe = utils.toSafeBasename(name, fallback);
  const asciiFallback = toAsciiFallbackFilename(safe, fallback);
  const encoded = encodeURIComponent(safe)
    .replace(/['()]/g, c => `%${ c.charCodeAt(0).toString(16).toUpperCase() }`)
    .replace(/\*/g, '%2A');
  return `attachment; filename="${ asciiFallback }"; filename*=UTF-8''${ encoded }`;
}

function md5Hex(input) {
  return createHash('md5').update(input).digest('hex');
}

function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

/** Decoded path segment under the /files mount (must match req.params used by tusboy). */
function decodedUploadPathSegment(req) {
  const raw = req.path.startsWith('/') ? req.path.slice(1) : req.path;
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

const pugVars = {
  baseUrl: config.baseUrl
};

const errorPage = pug.compileFile(path.join(__dirname, '../public/pug/error.pug'), { pretty: true });
const adminPage = pug.compileFile(path.join(__dirname, '../public/pug/admin.pug'), { pretty: true });
const uploadPage = pug.compileFile(path.join(__dirname, '../public/pug/upload.pug'), { pretty: true });
const downloadPage = pug.compileFile(path.join(__dirname, '../public/pug/download.pug'), { pretty: true });

const store = new Store(config.uploadDir);
const invites = new Invites(config.uploadDir);
const Db = require('./db');
const { createGzip } = require("zlib");
const httpErrors = require("http-errors");
const db = new Db(config.uploadDir, store);
db.init();
const app = express();

const NON_NEG_INT_RE = /^(0|[1-9][0-9]*)$/;

function safeEqualUtf8(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function minPositive(a, b) {
  const vals = [a, b].map(Number).filter(v => Number.isFinite(v) && v > 0);
  return vals.length ? Math.min(...vals) : null;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

class PutLimitError extends Error {
  constructor() {
    super('Upload size limit exceeded');
    this.code = 'E_UPLOAD_LIMIT';
  }
}

class PutByteLimit extends Transform {
  constructor(maxBytes) {
    super();
    this.bytes = 0;
    this.maxBytes = maxBytes;
  }

  _transform(chunk, encoding, cb) {
    this.bytes += chunk.length;
    if (this.maxBytes !== null && this.bytes > this.maxBytes) {
      return cb(new PutLimitError());
    }
    this.push(chunk);
    cb();
  }
}

app.disable('x-powered-by');
app.use(compression());
const jsonBodyParser = express.json();
app.use((req, res, next) => {
  if (req.method === 'PUT') return next();
  return jsonBodyParser(req, res, next);
});

if (config.accessLog) {
  app.use(morgan(config.accessLog));
}

if (config.trustProxy) {
  app.set('trust proxy', config.trustProxy);
}

if (config.forceHttps) {
  app.enable('trust proxy');
  app.use(function(req, res, next) {
    if (req.secure) return next();
    const target = config.forceHttps === 'true' ? 'https://' + req.headers.host : config.forceHttps;
    res.redirect(target + req.url);
  });
}

// Static files
app.use(`${ config.baseUrl }app`, express.static(path.join(__dirname, '../public/app')));
app.use(`${ config.baseUrl }assets`, express.static(path.join(__dirname, '../public/assets')));

// Resolve language
app.use((req, res, next) => {
  const lang = req.acceptsLanguages(...Object.keys(config.languages)) || config.defaultLanguage;
  req.translations = config.languages[lang];
  next();
});

// robots.txt
app.get(`${ config.baseUrl }robots.txt`, (req, res) => {
  res.sendFile(path.join(__dirname, '../public/robots.txt'));
});

// Init plugins
config.plugins.forEach(pluginName => {
  require('../plugins/' + pluginName)(eventBus, app, config, db);
});

// Upload App
app.get(config.uploadAppPath, (req, res) => {
  res.send(uploadPage({
    ...pugVars,
    baseUrl: config.baseUrl,
    uploadAppPath: config.uploadAppPath,
    lang: req.translations
  }));
});

// Return translations
app.get(`${ config.baseUrl }lang.json`, (req, res) => {
  eventBus.emit('getLang', req.translations);
  res.json(req.translations);
});

function requireInviteAdminAuth(req, res) {
  const expected = config.adminPass || config.uploadPass;
  if (!expected) return null;
  const bfTimeout = 500;
  if (!req.get('x-passwd')) {
    setTimeout(() => res.status(401).send('Unauthorized'), bfTimeout);
    return false;
  }
  if (!safeEqualUtf8(req.get('x-passwd'), expected)) {
    setTimeout(() => res.status(403).send('Forbidden'), bfTimeout);
    return false;
  }
  return true;
}

function resolveUploadAuth(req, res, { bfTimeout = 500, sid = null, allowQueryInvite = false } = {}) {
  const passwd = req.get('x-passwd');
  const rawInvite = req.get('x-invite-token')
    || (allowQueryInvite && typeof req.query.invite === 'string' ? req.query.invite : '');

  if (config.uploadPass && passwd) {
    if (!safeEqualUtf8(passwd, config.uploadPass)) {
      setTimeout(() => res.status(403).send('Forbidden'), bfTimeout);
      return { ok: false };
    }
    return { ok: true, invite: null, inviteToken: null };
  }

  if (rawInvite) {
    const invite = sid ? invites.canUseForSid(rawInvite, sid) : invites.get(rawInvite);
    if (!invite) {
      setTimeout(() => res.status(403).send('Forbidden'), bfTimeout);
      return { ok: false };
    }
    return { ok: true, invite, inviteToken: rawInvite };
  }

  if (config.uploadPass) {
    setTimeout(() => res.status(401).send('Unauthorized'), bfTimeout);
    return { ok: false };
  }

  return { ok: true, invite: null, inviteToken: null };
}

function buildFrontendConfig(invite = null) {
  let retentions = config.retentions;
  let defaultRetention = config.defaultRetention;
  if (invite && invite.retention && Object.prototype.hasOwnProperty.call(config.retentions, invite.retention)) {
    retentions = { [invite.retention]: config.retentions[invite.retention] };
    defaultRetention = invite.retention;
  }
  const frontendConfig = {
    retentions,
    defaultRetention,
    mailTemplate: config.mailTemplate,
    requireBucketPassword: config.requireBucketPassword,
    maxFileSize: minPositive(config.maxFileSize, invite && invite.maxFileSize),
    maxBucketSize: minPositive(config.maxBucketSize, invite && invite.maxBucketSize),
    disableQrCode: config.disableQrCode,
  };
  eventBus.emit('getFrontendConfig', frontendConfig);
  return frontendConfig;
}

// Config
app.get(`${ config.baseUrl }config.json`, (req, res) => {
  const auth = resolveUploadAuth(req, res, { bfTimeout: 200, allowQueryInvite: true });
  if (!auth.ok) return;
  if (auth.invite) {
    res.set('Cache-Control', 'private, max-age=0, no-cache, no-store, must-revalidate');
  }
  res.json(buildFrontendConfig(auth.invite));
});

// Upload invite links management
app.get(`${ config.baseUrl }invites`, (req, res, next) => {
  const auth = requireInviteAdminAuth(req, res);
  if (auth === null) return next();
  if (!auth) return;
  res.json(invites.list().map(inv => ({
    ...inv,
    url: `${ config.uploadAppPath }?invite=${ inv.token }`,
  })));
});

app.post(`${ config.baseUrl }invites`, async (req, res, next) => {
  const auth = requireInviteAdminAuth(req, res);
  if (auth === null) return next();
  if (!auth) return;
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    if (body.retention && !Object.prototype.hasOwnProperty.call(config.retentions, body.retention)) {
      return res.status(400).json({ message: 'Invalid retention value.' });
    }
    const entry = await invites.create(body);
    res.status(201).json({
      ...entry,
      url: `${ config.uploadAppPath }?invite=${ entry.token }`,
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ message: 'Failed to create invite.' });
  }
});

app.delete(`${ config.baseUrl }invites/:token`, async (req, res, next) => {
  const auth = requireInviteAdminAuth(req, res);
  if (auth === null) return next();
  if (!auth) return;
  try {
    const removed = await invites.revoke(req.params.token);
    if (!removed) return res.status(404).end();
    res.status(204).end();
  } catch (e) {
    console.error(e);
    res.status(500).end();
  }
});

// Uploader self-delete endpoints (GET only renders confirmation so link-preview bots cannot destroy buckets)
function verifyBucketDeleteToken(sid, token) {
  if (!utils.isSafeBucketFid(sid) || typeof token !== 'string' || !token) return null;
  const bucket = db.get(sid);
  if (!bucket || !bucket.length) return null;
  const storedHash = bucket.find(f => f.metadata && f.metadata.deleteTokenHash)?.metadata.deleteTokenHash;
  if (!storedHash) return false;
  return safeEqualUtf8(sha256Hex(token), storedHash);
}

app.get(`${ config.baseUrl }delete/:sid/:token`, (req, res) => {
  const { sid, token } = req.params;
  if (verifyBucketDeleteToken(sid, token) !== true) {
    return res.status(404).send(errorPage({
      ...pugVars,
      error: 'Download bucket not found.',
      lang: req.translations,
      uploadAppPath: config.uploadAppPath || config.baseUrl,
    }));
  }
  const bucket = db.get(sid);
  const actionUrl = `${ config.baseUrl }delete/${ encodeURIComponent(sid) }/${ encodeURIComponent(token) }`;
  const fileNames = bucket.map(f => `<li>${ escapeHtml(f.metadata.name || f.key) }</li>`).join('');
  res.set('Cache-Control', 'private, max-age=0, no-cache, no-store, must-revalidate');
  res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'");
  res.status(200).type('html').send(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex,nofollow"><title>Delete upload</title>` +
    `<style>body{font-family:sans-serif;max-width:520px;margin:48px auto;padding:0 16px}button{background:#c9302c;color:#fff;border:0;padding:10px 18px;font-size:15px;cursor:pointer;border-radius:3px}</style>` +
    `</head><body><h2>Delete upload ${ escapeHtml(sid) }?</h2><ul>${ fileNames }</ul>` +
    `<form method="POST" action="${ actionUrl }"><button type="submit">Delete permanently</button></form></body></html>`
  );
});

async function handleSelfDelete(req, res) {
  const { sid, token } = req.params;
  if (verifyBucketDeleteToken(sid, token) !== true) {
    if (req.method === 'DELETE' || req.accepts(['html', 'json']) === 'json') {
      return res.status(404).json({ message: 'Not found' });
    }
    return res.status(404).send(errorPage({
      ...pugVars,
      error: 'Download bucket not found.',
      lang: req.translations,
      uploadAppPath: config.uploadAppPath || config.baseUrl,
    }));
  }
  try {
    await db.removeBucket(sid);
  } catch (e) {
    console.error(e);
    return res.status(500).end();
  }
  if (req.method === 'DELETE' || req.accepts(['html', 'json']) === 'json') {
    return res.status(200).json({ deleted: true, sid });
  }
  res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
  return res.status(200).type('html').send(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Deleted</title>` +
    `<style>body{font-family:sans-serif;max-width:520px;margin:48px auto;padding:0 16px}</style></head>` +
    `<body><h2>Upload deleted</h2><p>Bucket ${ escapeHtml(sid) } has been permanently removed.</p>` +
    `<p><a href="${ escapeHtml(config.uploadAppPath) }">New upload</a></p></body></html>`
  );
}

app.post(`${ config.baseUrl }delete/:sid/:token`, handleSelfDelete);
app.delete(`${ config.baseUrl }delete/:sid/:token`, handleSelfDelete);

app.get(`${ config.baseUrl }admin`, (req, res, next) => {
  if (!config.adminPass) return next();
  res.send(adminPage({ ...pugVars, lang: req.translations }));
});

app.get(`${ config.baseUrl }admin/data.json`, (req, res, next) => {
  if (!config.adminPass) return next();

  const bfTimeout = 500;
  if (!req.get('x-passwd')) {
    // delay answer to make brute force attacks more difficult
    setTimeout(() => res.status(401).send('Unauthorized'), bfTimeout);
    return;
  }
  if (req.get('x-passwd') !== config.adminPass) {
    setTimeout(() => res.status(403).send('Forbidden'), bfTimeout);
    return;
  }

  let result = JSON.parse(JSON.stringify(db.db));
  Object.values(result).forEach(bucket => {
    bucket.forEach(file => {
      if (file.metadata) delete file.metadata.deleteTokenHash;
      if (file.metadata.password) {
        file.metadata._password = true;
        delete file.metadata.password;
        delete file.metadata.key;
        delete file.key;
        delete file.url;
      }
    });
  });

  setTimeout(() => res.json(result), bfTimeout);
});


// List files / Download App
app.get(`${ config.baseUrl }:sid`, async (req, res, next) => {
  if (req.url.endsWith('.json')) {
    const sid = req.params.sid.substr(0, req.params.sid.length - 5);
    if (!db.get(sid)) return res.status(404).end();

    const downloadPassword = req.get('x-download-pass');
    const items = db.get(sid).map(item => ({
      ...item,
      url: `${ config.baseUrl }files/${ sid }++${ item.key }`
    }));

    res.header('Cache-control', 'private, max-age=0, no-cache, no-store, must-revalidate');

    // Currently, every item in a bucket must have the same password
    try {
      const pass = downloadPassword || '';
      for (const item of items) {
        if (!item.metadata.password) continue;
        const ok = await verifyPassword(item.metadata.password, pass);
        if (!ok) {
          setTimeout(() => res.status(401).send('Unauthorized'), 500);
          return;
        }
      }
    } catch (e) {
      console.error(e);
      setTimeout(() => res.status(401).send('Unauthorized'), 500);
      return;
    }

    const keyList = items.map(item => item.key).join();
    const archiveToken = sha256Hex(keyList).slice(0, 32);

    const sanitizedItems = items.map(item => {
      const metadata = { ...item.metadata };
      delete metadata.deleteTokenHash;
      return { ...item, metadata };
    });

    res.json({
      items: sanitizedItems,
      archiveToken,
      config: {
        maxPreviewSize: config.maxPreviewSize
      }
    });
  } else {
    if (!db.get(req.params.sid)) return next();
    res.send(downloadPage({ ...pugVars, lang: req.translations }));
  }
});


// Download files
app.get(`${ config.baseUrl }files/:fid`, async (req, res, next) => {
  // let tusboy handle HEAD requests with Tus Header
  if (req.method === 'HEAD' && req.get('Tus-Resumable')) return next();

  // Disable HTTP transport compression for file downloads.
  // Archives already handle their own compression (zip/gzip), and for single
  // files this preserves Content-Length and Range request support needed for
  // resumable downloads of large files.
  res.set('Cache-Control', 'no-transform');

  const sid = req.params.fid.split('++')[0];

  // Download all files
  if (req.params.fid.match(/^[a-z0-9+]+\.(tar\.gz|zip)$/)) {
    const format = req.params.fid.endsWith('.zip') ? 'zip' : 'tar.gz';
    const bucket = db.get(sid);

    if (!bucket) return res.status(404).send(errorPage({
        ...pugVars,
        error: 'Download bucket not found.',
        lang: req.translations,
        uploadAppPath: config.uploadAppPath || config.baseUrl,
      }));

    const keyList = bucket.map(f => f.key).join();
    const legacyMd5 = md5Hex(keyList);
    const newSha256 = sha256Hex(keyList).slice(0, 32);
    const expectedLegacy = `${ sid }++${ legacyMd5 }.${ format }`;
    const expectedNew = `${ sid }++${ newSha256 }.${ format }`;

    if (req.params.fid !== expectedLegacy && req.params.fid !== expectedNew) {
      res.status(404).send(errorPage({
        ...pugVars,
        error: 'Invalid link',
        uploadAppPath: config.uploadAppPath || config.baseUrl,
        lang: req.translations,
      }));
      return;
    }
    debug(`Download Bucket ${ sid }`);

    const isHead = req.method === 'HEAD';
    const files = bucket.slice();

    // atomically claim all one-time files; HEAD neither claims nor consumes
    const claimed = [];
    const release = () => claimed.splice(0).forEach(info => db.release(sid, info.key));
    for (const info of files.filter(info => info.metadata.retention === 'one-time')) {
      if (isHead ? db.isClaimed(sid, info.key) : !db.claim(sid, info.key)) {
        release();
        return res.status(404).send(errorPage({
          ...pugVars,
          error: 'File not found',
          lang: req.translations,
          uploadAppPath: config.uploadAppPath || config.baseUrl,
        }));
      }
      if (!isHead) claimed.push(info);
    }

    const filename = `${ sid }.${ format }`;
    res.header('Content-Disposition', `attachment; filename="${ filename }"`);

    // release the claims on aborted downloads
    res.on('close', () => {
      if (!res.writableFinished) release();
    });

    // remove one-time files after download
    res.on('finish', async () => {
      if (isHead || res.statusCode !== 200) return release();
      let removeFailed = false;
      try {
        await Promise.all(files.map(info => info.metadata.retention === 'one-time'
          ? db.remove(info.metadata.sid, info.metadata.key)
          : db.updateLastDownload(info.metadata.sid, info.metadata.key)
        ));

        eventBus.emit('archiveDownloaded', {
          sid,
          file: filename,
          metadata: files[0].metadata,
          bucket: files,
          url: req.protocol + '://' + req.get('host') + req.originalUrl,
        });
      }
      catch (e) {
        console.error(e);
        removeFailed = true;
      }
      // keep the claims if removal failed to prevent further downloads
      if (!removeFailed) release();
    });

    if(format === 'zip') {
      res.header('ContentType', 'application/zip');
      const { ZipArchive } = await import('archiver');
      const archive = new ZipArchive();
      archive.on('error', function(err) {
        console.error(err);
      });
      archive.pipe(res);

      const usedNames = new Map();
      const uniqueName = (rawName, fallback) => {
        const base = utils.toSafeBasename(rawName, fallback);
        const prev = usedNames.get(base) || 0;
        usedNames.set(base, prev + 1);
        if (prev === 0) return base;
        const ext = path.extname(base);
        const stem = ext ? base.slice(0, -ext.length) : base;
        return `${ stem } (${ prev + 1 })${ ext }`;
      };

      for (const info of bucket) {
        await new Promise((resolve, reject) => {
          const stream = fs.createReadStream(store.getFilename(info.metadata.sid + '++' + info.key));
          stream.on('end', resolve);
          archive.append(stream, { name: uniqueName(info.metadata.name, info.key) });
        });
      }

      await archive.finalize();
    } else {
      res.header('ContentType', 'application/x-gtar');
      const pack = tar.pack();
      pack.pipe(createGzip()).pipe(res);

      const usedNames = new Map();
      const uniqueName = (rawName, fallback) => {
        const base = utils.toSafeBasename(rawName, fallback);
        const prev = usedNames.get(base) || 0;
        usedNames.set(base, prev + 1);
        if (prev === 0) return base;
        const ext = path.extname(base);
        const stem = ext ? base.slice(0, -ext.length) : base;
        return `${ stem } (${ prev + 1 })${ ext }`;
      };

      for (const info of bucket) {
        await new Promise((resolve, reject) => {
          const readStream = fs.createReadStream(store.getFilename(info.metadata.sid + '++' + info.key));
          const entry = pack.entry({ name: uniqueName(info.metadata.name, info.key), size: info.size });
          readStream.on('error', reject);
          entry.on('error', reject);
          entry.on('finish',resolve);
          readStream.pipe(entry);
        });
      }
      pack.finalize();
    }

    return;
  }

  // Download single file
  debug(`Download ${ req.params.fid }`);
  try {
    if (req.params.fid.includes('++') && !utils.isSafeTusUploadId(req.params.fid)) {
      return res.status(404).send(errorPage({
        ...pugVars,
        error: 'Invalid link',
        lang: req.translations,
        uploadAppPath: config.uploadAppPath || config.baseUrl,
      }));
    }
    const info = await store.info(req.params.fid); // throws on 404
    const contentDisposition = contentDispositionUtf8Filename(utils.toSafeBasename(info.metadata.name, info.key), info.key);
    const isHead = req.method === 'HEAD';
    const oneTime = info.metadata.retention === 'one-time';

    // atomically claim one-time files; HEAD neither claims nor consumes
    let claimed = false;
    if (oneTime) {
      claimed = !isHead && db.claim(info.metadata.sid, info.metadata.key);
      if (isHead ? db.isClaimed(info.metadata.sid, info.metadata.key) : !claimed) {
        return res.status(404).send(errorPage({
          ...pugVars,
          error: 'File not found',
          lang: req.translations,
          uploadAppPath: config.uploadAppPath || config.baseUrl,
        }));
      }
    }
    const release = () => {
      if (!claimed) return;
      claimed = false;
      db.release(info.metadata.sid, info.metadata.key);
    };

    res.set('Content-Disposition', contentDisposition);
    res.sendFile(store.getFilename(req.params.fid), err => {
      if (!err) return;
      release();
      if (!res.headersSent) next(err);
    });

    // release the claim on aborted downloads
    res.on('close', () => {
      if (!res.writableFinished) release();
    });

    // remove one-time files after download
    res.on('finish', async () => {
      if (isHead || ![200, 206].includes(res.statusCode)) return release();
      let removeFailed = false;
      try {
        if (oneTime) {
          await db.remove(info.metadata.sid, info.metadata.key);
        } else {
          await db.updateLastDownload(info.metadata.sid, info.metadata.key);
        }

        eventBus.emit('fileDownloaded', {
          sid,
          file: info.metadata.name,
          metadata: info.metadata,
          url: req.protocol + '://' + req.get('host') + req.originalUrl,
        });
      }
      catch (e) {
        console.error(e);
        removeFailed = oneTime;
      }
      // keep the claim if removal failed to prevent further downloads
      if (!removeFailed) release();
    });
  }
  catch (e) {
    res.status(404).send(errorPage({
      ...pugVars,
      error: e.message,
      lang: req.translations,
      uploadAppPath: config.uploadAppPath || config.baseUrl,
    }));
  }
});


// Direct HTTP PUT upload API (e.g. `curl -T file.txt https://host/file.txt` or `/files/file.txt`)
async function handleDirectPutUpload(req, res) {
  const filename = req.params.filename;
  if (!utils.isSafeBasename(filename)) {
    return res.status(400).end('Invalid file name');
  }

  const rawSid = req.get('x-sid');
  const sid = rawSid ? String(rawSid) : randomBytes(6).toString('hex');
  if (!utils.isSafeBasename(sid)) {
    return res.status(400).end('Invalid bucket id');
  }

  const auth = resolveUploadAuth(req, res, { bfTimeout: 500, sid: null, allowQueryInvite: true });
  if (!auth.ok) return;

  const retention = req.get('x-retention')
    || (auth.invite && auth.invite.retention)
    || String(config.defaultRetention);
  if (!Object.prototype.hasOwnProperty.call(config.retentions, retention)) {
    return res.status(400).json({ message: `Invalid retention value ${ retention }.` });
  }
  if (auth.invite && auth.invite.retention && retention !== auth.invite.retention) {
    return res.status(400).json({ message: 'Retention does not match invite.' });
  }

  const rawBucketPassword = req.get('x-bucket-password') || req.get('x-download-pass') || '';
  if (config.requireBucketPassword && !rawBucketPassword) {
    return res.status(400).json({ message: 'A bucket password is required.' });
  }

  const effectiveMaxFileSize = minPositive(config.maxFileSize, auth.invite && auth.invite.maxFileSize);
  const effectiveMaxBucketSize = minPositive(config.maxBucketSize, auth.invite && auth.invite.maxBucketSize);

  const rawContentLength = req.get('content-length');
  let declaredLength = null;
  if (rawContentLength !== undefined) {
    if (!NON_NEG_INT_RE.test(rawContentLength) || !Number.isSafeInteger(Number(rawContentLength))) {
      return res.status(400).end('Invalid Content-Length header');
    }
    declaredLength = Number(rawContentLength);
    if (effectiveMaxFileSize && declaredLength > effectiveMaxFileSize) {
      return res.status(413).json({ message: `File exceeds maximum upload size ${ effectiveMaxFileSize }.` });
    }
  }

  if (db.isLocked(sid)) {
    return res.status(400).end('Bucket locked');
  }

  let streamMaxBytes = effectiveMaxFileSize;
  const currentBucketSize = db.bucketSize(sid);
  if (effectiveMaxBucketSize !== null) {
    if (declaredLength !== null && currentBucketSize + declaredLength > effectiveMaxBucketSize) {
      return res.status(413).json({ message: `Bucket exceeds maximum upload size ${ effectiveMaxBucketSize }.` });
    }
    const remainingBucket = Math.max(0, effectiveMaxBucketSize - currentBucketSize);
    streamMaxBytes = minPositive(streamMaxBytes, remainingBucket);
    if (remainingBucket === 0 && (declaredLength === null || declaredLength > 0)) {
      return res.status(413).json({ message: `Bucket exceeds maximum upload size ${ effectiveMaxBucketSize }.` });
    }
  }

  if (auth.inviteToken && !invites.canUseForSid(auth.inviteToken, sid)) {
    return res.status(403).send('Forbidden');
  }

  const existingItems = db.get(sid) || [];
  let hashedPassword;
  if (rawBucketPassword.length > 0) {
    hashedPassword = await hashPassword(rawBucketPassword);
  }

  let createdDeleteToken = null;
  let deleteTokenHash = existingItems.find(item => item.metadata && item.metadata.deleteTokenHash)?.metadata.deleteTokenHash;
  if (!deleteTokenHash && existingItems.length === 0) {
    createdDeleteToken = randomBytes(24).toString('base64url');
    deleteTokenHash = sha256Hex(createdDeleteToken);
  }

  const key = randomUUID();
  const fid = `${ sid }++${ key }`;
  const meta = {
    name: filename,
    sid,
    retention,
    key,
    createdAt: Date.now().toString(),
    uploadLength: String(declaredLength !== null ? declaredLength : 0),
    comment: req.get('x-comment') ? String(req.get('x-comment')).slice(0, 1000) : '',
    type: req.get('content-type') ? String(req.get('content-type')).split(';')[0].trim() : 'application/octet-stream',
  };
  if (hashedPassword) meta.password = hashedPassword;
  if (deleteTokenHash) meta.deleteTokenHash = deleteTokenHash;

  try {
    await store.create(fid, {
      uploadLength: declaredLength !== null ? declaredLength : 0,
      metadata: meta,
    });
    db.add(sid, key, { isPartial: true, metadata: meta });
  } catch (e) {
    if (auth.inviteToken && !db.get(sid)) invites.releaseSid(auth.inviteToken, sid);
    console.error(e);
    return res.status(500).end();
  }

  let aborted = false;
  const limiter = new PutByteLimit(streamMaxBytes);
  const ws = fs.createWriteStream(store.getFilename(fid));
  const onClose = () => {
    if (!req.readableEnded) {
      aborted = true;
      limiter.destroy(new Error('Request aborted'));
    }
  };
  req.on('close', onClose);
  req.pipe(limiter);

  try {
    await pipeline(limiter, ws);
    req.off('close', onClose);
    if (aborted) throw new Error('Request aborted');

    const writtenBytes = limiter.bytes;
    meta.uploadLength = String(writtenBytes);
    const finalized = {
      size: writtenBytes,
      offset: writtenBytes,
      uploadLength: writtenBytes,
      metadata: meta,
    };
    await store.update(fid, finalized);
    db.add(sid, key, finalized);
    eventBus.emit('fileUploaded', finalized);

    const lockHeader = (req.get('x-lock') || '').toLowerCase();
    const shouldLock = lockHeader !== 'false' && lockHeader !== 'no' && lockHeader !== '0';
    if (shouldLock) {
      await db.lock(sid);
      if (auth.inviteToken) await invites.consume(auth.inviteToken, sid);
    }

    const host = req.get('host');
    const origin = host ? `${ req.protocol }://${ host }` : '';
    const shareUrl = `${ origin }${ config.baseUrl }${ sid }`;
    const fileUrl = `${ origin }${ config.baseUrl }files/${ sid }++${ key }`;
    const deleteUrl = createdDeleteToken
      ? `${ origin }${ config.baseUrl }delete/${ sid }/${ createdDeleteToken }`
      : null;

    res.set('X-Sid', sid);
    if (createdDeleteToken) {
      res.set('X-Delete-Token', createdDeleteToken);
      res.set('X-Delete-Url', deleteUrl);
    }

    if (req.get('accept') && req.get('accept').includes('application/json')) {
      return res.status(201).json({
        sid,
        key,
        name: filename,
        size: writtenBytes,
        url: shareUrl,
        fileUrl,
        deleteUrl,
        deleteToken: createdDeleteToken,
      });
    }
    return res.status(201).type('text/plain').send(`${ shareUrl }\n`);
  } catch (e) {
    req.off('close', onClose);
    await db.remove(sid, key).catch(err => console.error(err));
    if (auth.inviteToken && !db.get(sid)) invites.releaseSid(auth.inviteToken, sid);
    if (e instanceof PutLimitError || e.code === 'E_UPLOAD_LIMIT') {
      if (!res.headersSent) return res.status(413).json({ message: 'Upload exceeds maximum allowed size.' });
    }
    if (!aborted) console.error(e);
    if (!res.headersSent) return res.status(aborted ? 499 : 500).end();
    return res.end();
  }
}

app.put(`${ config.uploadAppPath }files/:filename`, handleDirectPutUpload);
app.put(`${ config.uploadAppPath }:filename`, handleDirectPutUpload);

// Upload file
app.use(`${ config.uploadAppPath }files`,
  async function(req, res, next) {
    const fid = decodedUploadPathSegment(req);
    if (fid === null) {
      return res.status(400).end('Invalid path encoding');
    }

    const pathSid = fid ? (fid.includes('++') ? fid.split('++')[0] : fid) : null;
    const auth = resolveUploadAuth(req, res, { bfTimeout: 500, sid: req.method === 'POST' ? null : pathSid });
    if (!auth.ok) return;

    if (req.method === 'GET') return res.status(405).end();

    // Lock bucket by PATCH /files/:sid?lock=yes
    if (fid && !fid.includes('++') && req.method === 'PATCH' && req.query.lock) {
      if (!utils.isSafeBucketFid(fid)) {
        return res.status(400).end('Invalid bucket id');
      }
      await db.lock(fid);
      if (auth.inviteToken) {
        await invites.consume(auth.inviteToken, fid);
      }
      return res.status(204).end('Bucket locked');
    }

    if (['POST', 'PATCH'].includes(req.method)) {
      if (fid && !fid.includes('++') && !utils.isSafeBucketFid(fid)) {
        return res.status(400).end('Invalid bucket id');
      }
      if (fid && !fid.includes('++') && db.isLocked(fid)) {
        return res.status(400).end('Bucket locked');
      }
      if (fid) {
        if (fid.includes('++') && !utils.isSafeTusUploadId(fid)) {
          return res.status(400).end('Invalid upload id');
        }
        if (fid.includes('++') && db.isLocked(fid.split('++')[0])) {
          return res.status(400).end('Bucket locked');
        }
        try {
          const info = await store.info(fid);
          if (!info.isPartial) {
            return res.status(400).end('Upload already completed');
          }
        } catch (e) {
          if (!(e instanceof httpErrors.NotFound)) {
            console.error(e);
            return next(e);
          }
        }
      }
    }

    if (req.method === 'POST') {
      // validate meta-data
      // !! tusMeta.encode supports only strings !!
      const meta = tusMeta.decode(req.get('Upload-Metadata'));

      try {
        assert(meta.name, 'tus meta prop missing: name');
        assert(meta.sid, 'tus meta prop missing: sid');
        if (!utils.isSafeBasename(meta.sid)) {
          return res.status(400).end('Invalid bucket id');
        }
        assert(meta.retention, 'tus meta prop missing: retention');
        assert(Object.keys(config.retentions).indexOf(meta.retention) >= 0,
          `invalid tus meta prop retention. Value ${ meta.retention } not in [${ Object.keys(config.retentions).join(',') }]`);
        if (auth.invite && auth.invite.retention && meta.retention !== auth.invite.retention) {
          return res.status(400).json({ message: 'Retention does not match invite.' });
        }

        // Prevent ZipSlip/tar path traversal by requiring a safe basename at upload time.
        // Policy (flat archive): no directories, no absolute paths, no traversal, no control chars.
        if (!utils.isSafeBasename(meta.name)) {
          return res.status(400).end('Invalid file name');
        }

        const uploadLength = req.get('Upload-Length');
        assert(uploadLength, 'missing Upload-Length header');

        // Restrict creating new files for locked buckets
        if(db.isLocked(meta.sid)) {
          return res.status(400).end('Bucket locked');
        }

        const effectiveMaxFileSize = minPositive(config.maxFileSize, auth.invite && auth.invite.maxFileSize);
        const effectiveMaxBucketSize = minPositive(config.maxBucketSize, auth.invite && auth.invite.maxBucketSize);

        // limit file and bucket size before binding single-use invite
        if (effectiveMaxFileSize && effectiveMaxFileSize < +uploadLength) {
          return res
            .status(413)
            .json({ message: `File exceeds maximum upload size ${ effectiveMaxFileSize }.` });
        } else if (effectiveMaxBucketSize && db.bucketSize(meta.sid) + +uploadLength > effectiveMaxBucketSize) {
          return res
            .status(413)
            .json({ message: `Bucket exceeds maximum upload size ${ effectiveMaxBucketSize }.` });
        }

        if (auth.inviteToken && !invites.canUseForSid(auth.inviteToken, meta.sid)) {
          return res.status(403).send('Forbidden');
        }

        meta.uploadLength = uploadLength;
        meta.key = randomUUID();
        meta.createdAt = Date.now().toString();

        if (typeof meta.password === 'string' && meta.password.length > 0) {
          meta.password = await hashPassword(meta.password);
        } else {
          delete meta.password;
        }

        // Re-check bucket size after async password hashing
        if (effectiveMaxBucketSize && db.bucketSize(meta.sid) + +uploadLength > effectiveMaxBucketSize) {
          return res
            .status(413)
            .json({ message: `Bucket exceeds maximum upload size ${ effectiveMaxBucketSize }.` });
        }

        const existingItems = db.get(meta.sid) || [];
        let createdDeleteToken = null;
        let deleteTokenHash = existingItems.find(item => item.metadata && item.metadata.deleteTokenHash)?.metadata.deleteTokenHash;
        if (!deleteTokenHash && existingItems.length === 0) {
          createdDeleteToken = randomBytes(24).toString('base64url');
          deleteTokenHash = sha256Hex(createdDeleteToken);
        }
        if (deleteTokenHash) meta.deleteTokenHash = deleteTokenHash;

        // store changed metadata for tusboy
        req.headers['upload-metadata'] = tusMeta.encode(meta);
        // for tusboy getKey()
        req.FID = meta.sid + '++' + meta.key;

        if (createdDeleteToken) {
          res.set('X-Delete-Token', createdDeleteToken);
        }

        db.add(meta.sid, meta.key, {
          "isPartial": true,
          metadata: meta
        });
      }
      catch (e) {
        console.error(e);
        return res.status(400).end(e.message);
      }
    }

    next();
  },

  // let tusboy handle the upload
  tusboy(store, {
    getKey: req => req.FID,
    maxUploadLength: config.maxFileSize || Infinity,
    afterComplete: (req, upload, fid) => {
      db.add(upload.metadata.sid, upload.metadata.key, upload);
      debug(`Completed upload ${ fid }, size=${ upload.size } name=${ upload.metadata.name }`);
      eventBus.emit('fileUploaded', upload);
    },
  })
);

app.use((req, res, next) => {
  if (req.url === config.baseUrl) {
    return res.redirect(config.uploadAppPath);
  }

  res.status(404).send(errorPage({
    ...pugVars,
    error: 'Download bucket not found.',
    uploadAppPath: config.uploadAppPath || config.baseUrl,
    lang: req.translations
  }));
});

module.exports = app;
