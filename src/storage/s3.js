// Minimal zero-dependency S3 client (AWS Signature V4, path-style) for MinIO screenshot storage.
const crypto = require('crypto');

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();

// RFC 3986 encoding as required by SigV4 (keeps '/' when encoding object keys).
function uriEncode(str, keepSlash = false) {
  return String(str)
    .split('')
    .map((ch) => {
      if (/[A-Za-z0-9\-._~]/.test(ch)) return ch;
      if (ch === '/' && keepSlash) return ch;
      return Buffer.from(ch, 'utf8')
        .toString('hex')
        .toUpperCase()
        .replace(/(..)/g, '%$1');
    })
    .join('');
}

function amzDates(now) {
  const iso = new Date(now).toISOString().replace(/[:-]|\.\d{3}/g, '');
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

// Returns the headers (incl. Authorization) for a signed request.
function signRequest({ method, host, path, query = {}, headers = {}, payloadHash, accessKey, secretKey, region, now = Date.now() }) {
  const { amzDate, dateStamp } = amzDates(now);
  const allHeaders = { ...headers, host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
  const names = Object.keys(allHeaders)
    .map((h) => h.toLowerCase())
    .sort();
  const lower = Object.fromEntries(Object.entries(allHeaders).map(([k, v]) => [k.toLowerCase(), String(v).trim()]));
  const canonicalHeaders = names.map((h) => `${h}:${lower[h]}\n`).join('');
  const signedHeaders = names.join(';');
  const canonicalQuery = Object.keys(query)
    .sort()
    .map((k) => `${uriEncode(k)}=${uriEncode(query[k])}`)
    .join('&');
  const canonicalRequest = [method, uriEncode(path, true), canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonicalRequest)].join('\n');
  const kSigning = hmac(hmac(hmac(hmac(`AWS4${secretKey}`, dateStamp), region), 's3'), 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  return {
    ...allHeaders,
    authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

function createS3Client({ endpoint, accessKey, secretKey, bucket, region = 'us-east-1', timeoutMs = 30000 }) {
  const base = new URL(endpoint);
  const host = base.host;

  async function request(method, key, { body, headers = {}, query = {} } = {}) {
    const path = key ? `/${bucket}/${key}` : `/${bucket}`;
    const payload = body ?? Buffer.alloc(0);
    const signed = signRequest({
      method,
      host,
      path,
      query,
      headers,
      payloadHash: sha256(payload),
      accessKey,
      secretKey,
      region,
    });
    const qs = Object.keys(query).length ? '?' + new URLSearchParams(query) : '';
    return fetch(`${base.protocol}//${host}${uriEncode(path, true)}${qs}`, {
      method,
      headers: signed,
      body: method === 'PUT' && body ? payload : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  const fail = async (res, what) => {
    const text = await res.text().catch(() => '');
    const code = (text.match(/<Code>([^<]+)<\/Code>/) || [])[1] || '';
    return Object.assign(new Error(`S3 ${what}: ${res.status} ${code}`.trim()), { status: res.status });
  };

  return {
    bucket,
    async ensureBucket() {
      const head = await request('HEAD');
      if (head.ok) return false;
      if (head.status !== 404) throw await fail(head, 'HEAD bucket');
      const created = await request('PUT');
      if (!created.ok && created.status !== 409) throw await fail(created, 'create bucket');
      return true;
    },
    async putObject(key, body, contentType = 'application/octet-stream') {
      const res = await request('PUT', key, { body, headers: { 'content-type': contentType } });
      if (!res.ok) throw await fail(res, `PUT ${key}`);
      return { bucket, key, etag: res.headers.get('etag') };
    },
    // Returns the fetch Response (caller streams body) or null when the object does not exist.
    async getObject(key) {
      const res = await request('GET', key);
      if (res.status === 404) {
        await res.body?.cancel().catch(() => {});
        return null;
      }
      if (!res.ok) throw await fail(res, `GET ${key}`);
      return res;
    },
  };
}

module.exports = { createS3Client, signRequest, uriEncode };
