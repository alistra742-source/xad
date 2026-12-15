'use strict';
const crypto = require('crypto');

const COOKIE = 'autoadv_session';
const MAX_AGE = 60 * 60 * 24 * 14;

function secret() {
  const s = process.env.SECRET_PHRASE || '';
  if (!s) throw new Error('SECRET_PHRASE is not set');
  return crypto.createHash('sha256').update('xad-session|' + s).digest();
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64url(str) {
  return Buffer.from(str.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

function sign(payload) {
  const body = b64url(JSON.stringify(payload));
  const mac = b64url(crypto.createHmac('sha256', secret()).update(body).digest());
  return body + '.' + mac;
}

function verify(token) {
  if (!token || typeof token !== 'string' || token.indexOf('.') < 0) return null;
  const [body, mac] = token.split('.');
  if (!body || !mac) return null;
  const want = crypto.createHmac('sha256', secret()).update(body).digest();
  let got;
  try {
    got = fromB64url(mac);
  } catch {
    return null;
  }
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
  let payload;
  try {
    payload = JSON.parse(fromB64url(body).toString('utf8'));
  } catch {
    return null;
  }
  if (!payload || typeof payload.e !== 'number' || payload.e < Date.now()) return null;
  return payload;
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  raw.split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i < 0) return;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}

function setSession(res, payload) {
  const value = sign(Object.assign({}, payload, { e: Date.now() + MAX_AGE * 1000 }));
  res.setHeader(
    'Set-Cookie',
    `${COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${MAX_AGE}${
      process.env.NODE_ENV === 'production' ? '; Secure' : ''
    }`
  );
}

function clearSession(res) {
  // The live session cookie is Secure in production. A browser rejects a
  // Set-Cookie without Secure when it tries to overwrite a Secure cookie,
  // so the old Log out did not remove it. Send both forms: the plain one
  // clears a local cookie, the Secure one clears the production cookie.
  const base = `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
  const secure = process.env.NODE_ENV === 'production';
  res.setHeader('Set-Cookie', secure ? [base, base + '; Secure'] : base);
}

function session(req) {
  return verify(parseCookies(req)[COOKIE]);
}

// The client address. A client can send its own X-Forwarded-For, so only
// the right-most entries that belong to our own proxies are trusted.
// TRUSTED_PROXY_HOPS is how many proxies sit in front of the app (Railway
// adds one). The address just left of them is the real client.
function isPrivate(ip) {
  return (
    /^10\./.test(ip) ||
    /^192\.168\./.test(ip) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ||
    /^127\./.test(ip) ||
    /^169\.254\./.test(ip) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip) ||
    ip === '::1' ||
    /^f[cd][0-9a-f]{2}:/i.test(ip) ||
    /^fe80:/i.test(ip)
  );
}

function normalize(ip) {
  return String(ip || '')
    .trim()
    .replace(/^::ffff:/i, '')
    .replace(/^\[|\]$/g, '')
    .slice(0, 64);
}

function clientIp(req) {
  const hops = Math.max(0, Number(process.env.TRUSTED_PROXY_HOPS || 1));
  const chain = String(req.headers['x-forwarded-for'] || '')
    .split(',')
    .map(normalize)
    .filter(Boolean);
  const socket = normalize(req.socket.remoteAddress);
  if (!chain.length) return socket;

  // The right-most entry is the address our own proxy saw. A client can
  // write anything to the left of it, so that is the only entry we trust.
  // TRUSTED_PROXY_HOPS > 1 means more of our own proxies sit in front.
  let i = chain.length - 1 - (hops - 1);
  if (i < 0) i = 0;
  const candidate = chain[i];
  // A private address in the client slot means a local proxy chain; fall
  // back to the socket so the panel never shows a made-up value.
  if (!candidate || isPrivate(candidate)) {
    return isPrivate(socket) ? socket : socket || candidate || '';
  }
  return candidate;
}

// Attach req.user from the session, no errors for anonymous callers.
async function loadUser(req, res, next) {
  const s = session(req);
  req.session = s || null;
  req.user = null;
  req.isAdmin = !!(s && s.a);
  req.clientIp = clientIp(req);
  if (s && s.u) {
    try {
      const r = await require('./db').q(
        'SELECT id, username, plan_expires_at, created_at, is_admin FROM users WHERE id = $1',
        [s.u]
      );
      if (r.rows[0]) {
        req.user = r.rows[0];
        // Admin stays unlocked for the account after a logout and login.
        if (r.rows[0].is_admin) req.isAdmin = true;
        // One write per minute at most, so the panel shows a live last-seen.
        require('./db')
          .q(
            `UPDATE users SET last_seen_at = now(), last_ip = $2
              WHERE id = $1 AND (last_seen_at IS NULL OR last_seen_at < now() - interval '60 seconds')`,
            [s.u, req.clientIp]
          )
          .catch(() => {});
      }
    } catch (err) {
      console.error('[auth] user lookup failed:', err.message);
    }
  }
  next();
}

function requireUser(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'log in first' });
  next();
}

function requireAdmin(req, res, next) {
  if (!req.isAdmin) return res.status(403).json({ error: 'admin only' });
  next();
}

function isPro(user) {
  return !!(user && user.plan_expires_at && new Date(user.plan_expires_at).getTime() > Date.now());
}

function safeEqual(a, b) {
  const A = Buffer.from(String(a || ''));
  const B = Buffer.from(String(b || ''));
  if (!A.length || !B.length || A.length !== B.length) return false;
  return crypto.timingSafeEqual(A, B);
}

function checkAdminKey(key) {
  const want = process.env.ADMIN_KEY || '';
  if (!want || !key) return false;
  return safeEqual(key, want);
}

module.exports = {
  COOKIE,
  sign,
  verify,
  parseCookies,
  setSession,
  clearSession,
  session,
  loadUser,
  requireUser,
  requireAdmin,
  isPro,
  checkAdminKey,
  safeEqual,
  clientIp,
  isPrivate,
};
