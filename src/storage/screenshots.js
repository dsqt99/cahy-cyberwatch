// Screenshot storage: local disk (always) + optional S3/MinIO copy that outlives local retention cleanup.
const fs = require('fs');
const path = require('path');
const { createS3Client } = require('./s3');

const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
const mimeOf = (file) => MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';

let cached = { sig: '', client: null };

// S3 client from config, or null when S3 is not configured.
function getS3(cfg) {
  if (!cfg.s3Endpoint || !cfg.s3AccessKey || !cfg.s3SecretKey) return null;
  const sig = [cfg.s3Endpoint, cfg.s3AccessKey, cfg.s3SecretKey, cfg.s3Bucket, cfg.s3Region].join('|');
  if (cached.sig !== sig) {
    cached = {
      sig,
      client: createS3Client({
        endpoint: cfg.s3Endpoint,
        accessKey: cfg.s3AccessKey,
        secretKey: cfg.s3SecretKey,
        bucket: cfg.s3Bucket || 'cahy-screenshots',
        region: cfg.s3Region || 'us-east-1',
      }),
    };
  }
  return cached.client;
}

// Object key = path relative to the screenshot dir (e.g. news_news/post_news_x.png); null if outside it.
function relKey(cfg, filePath) {
  const base = path.resolve(cfg.screenshotDir);
  const rel = path.relative(base, path.resolve(filePath)).replace(/\\/g, '/');
  return !rel || rel.startsWith('..') || path.isAbsolute(rel) ? null : rel;
}

// Uploads a saved screenshot to S3. Never throws: capture must not fail because storage is down.
async function storeScreenshot(cfg, filePath, writeLog = () => {}) {
  const s3 = getS3(cfg);
  if (!s3) return null;
  const key = relKey(cfg, filePath);
  if (!key) return null;
  try {
    await s3.putObject(key, fs.readFileSync(filePath), mimeOf(filePath));
    return { bucket: s3.bucket, key };
  } catch (err) {
    writeLog(`fail s3_upload key=${key} ${err.message}`);
    return null;
  }
}

// Safe relative path from user input, or null on traversal / empty input.
function sanitizeRel(input) {
  const rel = path.posix.normalize(String(input || '').replace(/\\/g, '/').replace(/^\/+/, ''));
  if (!rel || rel === '.' || rel.startsWith('..') || rel.includes('/../')) return null;
  return rel;
}

// { stream, mime } from local disk first, then S3; null when the screenshot exists nowhere.
async function openScreenshot(cfg, relInput) {
  const rel = sanitizeRel(relInput);
  if (!rel) return null;
  const base = path.resolve(cfg.screenshotDir);
  const target = path.resolve(base, rel);
  if (target.startsWith(base + path.sep) && fs.existsSync(target) && fs.statSync(target).isFile()) {
    return { stream: fs.createReadStream(target), mime: mimeOf(target), source: 'local' };
  }
  const s3 = getS3(cfg);
  if (!s3) return null;
  const res = await s3.getObject(rel);
  if (!res) return null;
  const { Readable } = require('stream');
  return { stream: Readable.fromWeb(res.body), mime: res.headers.get('content-type') || mimeOf(rel), source: 's3' };
}

module.exports = { getS3, storeScreenshot, openScreenshot, sanitizeRel, relKey, mimeOf };
