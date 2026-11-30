// HMAC-SHA256 JWT verification compatible with postgres-api auth tokens.
const crypto = require('crypto');

function verifyAdminJwt(req, secret) {
  if (!secret) return { ok: false, status: 500, error: 'AUTH_TOKEN_SECRET not configured' };
  const auth = String(req.headers.authorization || '');
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token || !token.includes('.')) {
    return { ok: false, status: 401, error: 'Yêu cầu đăng nhập tài khoản Quản trị (Admin).' };
  }
  const [data, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
    return { ok: false, status: 401, error: 'Phiên đăng nhập không hợp lệ.' };
  }
  try {
    const claims = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    if (claims.exp && Date.now() > claims.exp) {
      return { ok: false, status: 401, error: 'Phiên đăng nhập đã hết hạn.' };
    }
    if (claims.role !== 'admin') {
      return { ok: false, status: 403, error: 'Chỉ tài khoản Quản trị (Admin) mới có quyền thao tác.' };
    }
    return { ok: true, claims };
  } catch {
    return { ok: false, status: 401, error: 'Token không hợp lệ.' };
  }
}

module.exports = { verifyAdminJwt };
