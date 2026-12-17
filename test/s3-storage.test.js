const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { signRequest, uriEncode } = require('../src/storage/s3');
const { sanitizeRel, relKey, openScreenshot, storeScreenshot } = require('../src/storage/screenshots');

// AWS documented SigV4 example: "GET Object" (s3 sig-v4-header-based-auth docs).
test('signRequest matches the AWS SigV4 GET Object example', () => {
  const headers = signRequest({
    method: 'GET',
    host: 'examplebucket.s3.amazonaws.com',
    path: '/test.txt',
    headers: { range: 'bytes=0-9' },
    payloadHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    accessKey: 'AKIAIOSFODNN7EXAMPLE',
    secretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    region: 'us-east-1',
    now: Date.UTC(2013, 4, 24, 0, 0, 0),
  });
  assert.strictEqual(
    headers.authorization,
    'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, ' +
      'SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, ' +
      'Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
  );
});

test('uriEncode keeps unreserved chars and slashes only when asked', () => {
  assert.strictEqual(uriEncode('a b/ả.png', true), 'a%20b/%E1%BA%A3.png');
  assert.strictEqual(uriEncode('a/b'), 'a%2Fb');
});

test('sanitizeRel rejects traversal and normalizes separators', () => {
  assert.strictEqual(sanitizeRel('news_news/a.png'), 'news_news/a.png');
  assert.strictEqual(sanitizeRel('/news_news\\a.png'), 'news_news/a.png');
  assert.strictEqual(sanitizeRel('../etc/passwd'), null);
  assert.strictEqual(sanitizeRel('a/../../x'), null);
  assert.strictEqual(sanitizeRel(''), null);
});

test('relKey only maps files inside the screenshot dir', () => {
  const cfg = { screenshotDir: path.join(os.tmpdir(), 'shots') };
  assert.strictEqual(relKey(cfg, path.join(cfg.screenshotDir, 'news_news', 'a.png')), 'news_news/a.png');
  assert.strictEqual(relKey(cfg, path.join(os.tmpdir(), 'other.png')), null);
});

test('openScreenshot serves local files and returns null when S3 is off', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cahy-shots-'));
  fs.mkdirSync(path.join(dir, 'news_news'));
  fs.writeFileSync(path.join(dir, 'news_news', 'a.png'), 'png');
  const cfg = { screenshotDir: dir };

  const hit = await openScreenshot(cfg, 'news_news/a.png');
  assert.strictEqual(hit.source, 'local');
  assert.strictEqual(hit.mime, 'image/png');
  hit.stream.destroy();

  assert.strictEqual(await openScreenshot(cfg, 'news_news/missing.png'), null);
  assert.strictEqual(await openScreenshot(cfg, '../secret.png'), null);
  assert.strictEqual(await storeScreenshot(cfg, path.join(dir, 'news_news', 'a.png')), null);
});
