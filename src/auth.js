const crypto = require('node:crypto');
const { promisify } = require('node:util');

const scrypt = promisify(crypto.scrypt);
const SESSION_TTL_MS = 15 * 60 * 1000;
const LOCKOUT_MS = 60 * 1000;

async function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const derived = await scrypt(password, salt, 64);
  return { hash: derived.toString('hex'), salt };
}

async function verifyPassword(password, hash, salt) {
  const derived = await scrypt(password, salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return expected.length === derived.length && crypto.timingSafeEqual(expected, derived);
}

function cookieOptions() {
  return { httpOnly: true, sameSite: 'strict', secure: process.env.NODE_ENV === 'production', path: '/' };
}

function requireAuth(db, options = {}) {
  return (req, res, next) => {
    const token = req.cookies && req.cookies.stock_session;
    if (!token) return res.status(401).json({ error: 'Sign in required.' });
    const session = db.prepare(`
      SELECT s.token, s.user_id, s.last_seen, s.last_route, u.username, u.role, u.must_change_pw
      FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token = ?
    `).get(token);
    if (!session) return res.status(401).json({ error: 'Session expired. Sign in again.' });
    const lastSeen = Date.parse(session.last_seen);
    if (!Number.isFinite(lastSeen) || Date.now() - lastSeen >= SESSION_TTL_MS) {
      db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
      res.clearCookie('stock_session', cookieOptions());
      return res.status(401).json({ error: 'Session expired. Sign in again.' });
    }

    session.last_route = req.body && typeof req.body.lastRoute === 'string'
      ? sanitizeRoute(req.body.lastRoute)
      : session.last_route;
    session.last_seen = new Date().toISOString();
    db.prepare('UPDATE sessions SET last_seen = ?, last_route = ? WHERE token = ?')
      .run(session.last_seen, session.last_route, token);
    res.cookie('stock_session', token, { ...cookieOptions(), maxAge: SESSION_TTL_MS });
    req.user = session;
    if (session.must_change_pw && !options.allowPasswordChange) {
      return res.status(403).json({ error: 'Change your password before continuing.', code: 'PASSWORD_CHANGE_REQUIRED' });
    }
    return next();
  };
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Sign in required.' });
    if (!roles.includes(req.user.role)) return res.status(403).json({ error: 'You do not have permission to do that.' });
    return next();
  };
}

function sanitizeRoute(route) {
  return /^#(?:find(?:\/floor\/\d+|\/rack\/\d+(?:\/slot\/\d+\/\d+)?)?|manage|history|crew)$/.test(route) ? route : '#find';
}

module.exports = {
  LOCKOUT_MS,
  SESSION_TTL_MS,
  cookieOptions,
  hashPassword,
  requireAuth,
  requireRole,
  sanitizeRoute,
  verifyPassword
};
