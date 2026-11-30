// HMAC-SHA256 bearer token signing, verification, and Admin RBAC guard.
const crypto = require('node:crypto');
const { TOKEN_SECRET } = require('./config');
const { sendJson } = require('./http');

function signToken(payload) {
  const data = Buffer.from(JSON.stringify({ ...payload, exp: Date.now() + 86400000 })).toString('base64url');
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(data).digest('base64url');
  return `${data}.${sig}`;
}

function verifyToken(token) {
  if (!token || !token.includes('.')) return null;
  const [data, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', TOKEN_SECRET).update(data).digest('base64url');
  if (sig !== expected) return null;
  try {
    const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    if (parsed.exp && Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

function extractBearer(req) {
  const auth = String(req.headers.authorization || '');
  return auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
}

function isInternalDockerServiceCall(req) {
  if (req.headers.origin) return false;
  const host = String(req.headers.host || '').toLowerCase();
  if (!host.startsWith('postgres_api:')) return false;
  const ip = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  return (
    ip === '127.0.0.1' ||
    ip === '::1' ||
    ip.startsWith('10.') ||
    ip.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)
  );
}

/**
 * Enforce admin-only access on write & management routes.
 * Allows either a valid JWT with role === 'admin' or internal Docker n8n service calls.
 */
function requireAdmin(req, res) {
  if (isInternalDockerServiceCall(req)) {
    return { sub: 'internal-n8n', role: 'admin', internal: true };
  }
  const token = extractBearer(req);
  if (!token) {
    sendJson(res, 401, { ok: false, error: 'Yêu cầu đăng nhập tài khoản Quản trị (Admin).' });
    return null;
  }
  const claims = verifyToken(token);
  if (!claims) {
    sendJson(res, 401, { ok: false, error: 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn.' });
    return null;
  }
  if (claims.role !== 'admin') {
    sendJson(res, 403, { ok: false, error: 'Chỉ tài khoản Quản trị (Admin) mới có quyền thực hiện thao tác này.' });
    return null;
  }
  return claims;
}

module.exports = { signToken, verifyToken, extractBearer, requireAdmin };
