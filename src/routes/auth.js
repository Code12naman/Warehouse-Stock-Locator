const crypto = require('node:crypto');
const express = require('express');
const { writeEvent } = require('../audit');
const { createRateLimiter } = require('../rateLimit');
const {
  cookieOptions,
  hashPassword,
  requireAuth,
  requireRole,
  sanitizeRoute,
  verifyPassword
} = require('../auth');

const USERNAME_RE = /^[a-zA-Z0-9._-]{3,32}$/;
const PASSWORD_MIN = 10;

function createAuthRouter(db) {
  const router = express.Router();
  const limitAuthAttempts = createRateLimiter({ limit: 20, windowMs: 60_000 });

  router.get('/setup', (req, res) => {
    res.json({ setupRequired: db.prepare('SELECT COUNT(*) AS count FROM users').get().count === 0 });
  });

  router.post('/setup', limitAuthAttempts, async (req, res, next) => {
    try {
      if (db.prepare('SELECT COUNT(*) AS count FROM users').get().count !== 0) {
        return res.status(409).json({ error: 'Initial setup has already been completed.' });
      }
      const { username, password } = req.body || {};
      const invalid = validateCredentials(username, password);
      if (invalid) return res.status(400).json({ error: invalid });
      const { hash, salt } = await hashPassword(password);
      const createAdmin = db.transaction(() => {
        if (db.prepare('SELECT COUNT(*) AS count FROM users').get().count !== 0) return null;
        const result = db.prepare(`
          INSERT INTO users (username, pass_hash, salt, role, must_change_pw, created_at)
          VALUES (?, ?, ?, 'admin', 0, ?)
        `).run(username, hash, salt, new Date().toISOString());
        const user = { id: Number(result.lastInsertRowid), username, role: 'admin', must_change_pw: 0 };
        writeEvent(db, { userId: user.id, action: 'create', entity: 'user', entityId: user.id, after: user });
        return user;
      });
      const user = createAdmin();
      if (!user) return res.status(409).json({ error: 'Initial setup has already been completed.' });
      return createSession(db, user, res, '#find');
    } catch (error) {
      return next(error);
    }
  });

  router.post('/login', limitAuthAttempts, async (req, res, next) => {
    try {
      const { username, password } = req.body || {};
      if (typeof username !== 'string' || typeof password !== 'string') {
        return res.status(400).json({ error: 'Enter a username and password.' });
      }
      const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
      if (!user) {
        await verifyPassword(password, '0'.repeat(128), '0'.repeat(32));
        return res.status(401).json({ error: 'Incorrect username or password.' });
      }
      if (!reservePasswordAttempt(db, user.id)) return incorrectCredentials(res);
      if (!await verifyPassword(password, user.pass_hash, user.salt)) return incorrectCredentials(res);
      const unlocked = db.transaction(() => {
        const current = db.prepare('SELECT locked_until FROM users WHERE id = ?').get(user.id);
        if (isLocked(current.locked_until)) return false;
        db.prepare('UPDATE users SET failed_count = 0, locked_until = NULL WHERE id = ?').run(user.id);
        return true;
      })();
      if (!unlocked) return incorrectCredentials(res);
      return createSession(db, user, res, '#find');
    } catch (error) {
      return next(error);
    }
  });

  router.post('/logout', requireAuth(db), (req, res) => {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(req.user.token);
    res.clearCookie('stock_session', cookieOptions());
    res.json({ ok: true });
  });

  router.get('/me', requireAuth(db), (req, res) => {
    res.json({
      user: publicUser(req.user),
      lastRoute: req.user.last_route,
      setupRequired: false
    });
  });

  router.post('/change-password', requireAuth(db, { allowPasswordChange: true }), async (req, res, next) => {
    try {
      const { currentPassword, newPassword } = req.body || {};
      if (typeof newPassword !== 'string' || newPassword.length < PASSWORD_MIN) {
        return res.status(400).json({ error: `Password must be at least ${PASSWORD_MIN} characters.` });
      }
      const stored = db.prepare('SELECT pass_hash, salt FROM users WHERE id = ?').get(req.user.user_id);
      if (!reservePasswordAttempt(db, req.user.user_id)) return res.status(401).json({ error: 'Current password is incorrect.' });
      if (!(await verifyPassword(typeof currentPassword === 'string' ? currentPassword : '', stored.pass_hash, stored.salt))) {
        return res.status(401).json({ error: 'Current password is incorrect.' });
      }
      const { hash, salt } = await hashPassword(newPassword);
      const before = db.prepare('SELECT username, role, must_change_pw FROM users WHERE id = ?').get(req.user.user_id);
      const changePassword = db.transaction(() => {
        const current = db.prepare('SELECT locked_until FROM users WHERE id = ?').get(req.user.user_id);
        if (isLocked(current.locked_until)) return false;
        db.prepare('UPDATE users SET pass_hash = ?, salt = ?, must_change_pw = 0, failed_count = 0, locked_until = NULL WHERE id = ?')
          .run(hash, salt, req.user.user_id);
        db.prepare('DELETE FROM sessions WHERE user_id = ? AND token != ?').run(req.user.user_id, req.user.token);
        writeEvent(db, {
          userId: req.user.user_id, action: 'change_password', entity: 'user', entityId: req.user.user_id,
          before: { id: req.user.user_id, ...before },
          after: { id: req.user.user_id, ...before, must_change_pw: false }
        });
        return true;
      });
      if (!changePassword()) return res.status(401).json({ error: 'Current password is incorrect.' });
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });

  router.post('/route', requireAuth(db), (req, res) => {
    const route = sanitizeRoute((req.body || {}).route);
    db.prepare('UPDATE sessions SET last_route = ? WHERE token = ?').run(route, req.user.token);
    res.json({ lastRoute: route });
  });

  router.get('/crew', requireAuth(db), requireRole('admin'), (req, res) => {
    const users = db.prepare('SELECT id, username, role, must_change_pw, created_at FROM users ORDER BY username').all();
    res.json({ users });
  });

  router.post('/crew', requireAuth(db), requireRole('admin'), async (req, res, next) => {
    try {
      const { username, password, role } = req.body || {};
      const invalid = validateCredentials(username, password);
      if (invalid) return res.status(400).json({ error: invalid });
      if (!['manager', 'viewer', 'admin'].includes(role)) return res.status(400).json({ error: 'Choose a valid role.' });
      const { hash, salt } = await hashPassword(password);
      const createUser = db.transaction(() => {
        const result = db.prepare(`
          INSERT INTO users (username, pass_hash, salt, role, must_change_pw, created_at)
          VALUES (?, ?, ?, ?, 1, ?)
        `).run(username, hash, salt, role, new Date().toISOString());
        const user = { id: Number(result.lastInsertRowid), username, role, must_change_pw: 1 };
        writeEvent(db, { userId: req.user.user_id, action: 'create', entity: 'user', entityId: user.id, after: user });
        return user;
      });
      res.status(201).json({ user: createUser() });
    } catch (error) {
      if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') return res.status(409).json({ error: 'That username is already in use.' });
      next(error);
    }
  });

  router.patch('/crew/:id/role', requireAuth(db), requireRole('admin'), (req, res) => {
    const { role } = req.body || {};
    if (!['admin', 'manager', 'viewer'].includes(role)) return res.status(400).json({ error: 'Choose a valid role.' });
    const userId = Number(req.params.id);
    if (!Number.isSafeInteger(userId) || userId < 1 || !/^[1-9]\d*$/.test(req.params.id)) {
      return res.status(400).json({ error: 'Account ID must be a positive integer.' });
    }
    const updateRole = db.transaction(() => {
      const before = db.prepare('SELECT id, username, role, must_change_pw FROM users WHERE id = ?').get(userId);
      if (!before) return { status: 404, error: 'Account not found.' };
      if (before.role === 'admin' && role !== 'admin' &&
        db.prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'admin'").get().count <= 1) {
        return { status: 409, error: 'At least one administrator is required.' };
      }
      db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, before.id);
      writeEvent(db, {
        userId: req.user.user_id, action: 'change_role', entity: 'user', entityId: before.id,
        before, after: { ...before, role }
      });
      return { status: 200 };
    });
    const result = updateRole();
    if (result.status !== 200) return res.status(result.status).json({ error: result.error });
    res.json({ ok: true });
  });

  router.post('/crew/:id/reset-password', requireAuth(db), requireRole('admin'), async (req, res, next) => {
    try {
      const password = req.body && req.body.password;
      if (typeof password !== 'string' || password.length < PASSWORD_MIN) {
        return res.status(400).json({ error: `Temporary password must be at least ${PASSWORD_MIN} characters.` });
      }
      const { hash, salt } = await hashPassword(password);
      const before = db.prepare('SELECT id, username, role, must_change_pw FROM users WHERE id = ?').get(req.params.id);
      if (!before) return res.status(404).json({ error: 'Account not found.' });
      const reset = db.transaction(() => {
        db.prepare(`
          UPDATE users SET pass_hash = ?, salt = ?, must_change_pw = 1, failed_count = 0, locked_until = NULL
          WHERE id = ?
        `).run(hash, salt, before.id);
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(before.id);
        writeEvent(db, {
          userId: req.user.user_id, action: 'reset_password', entity: 'user', entityId: before.id,
          before, after: { ...before, must_change_pw: 1 }
        });
      });
      reset();
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });

  return router;
}

function reservePasswordAttempt(db, userId) {
  return db.transaction(() => {
    const current = db.prepare('SELECT failed_count, locked_until FROM users WHERE id = ?').get(userId);
    if (!current) return false;
    if (isLocked(current.locked_until)) return false;
    const failedCount = current.locked_until ? 0 : current.failed_count;
    const nextCount = failedCount + 1;
    const lockedUntil = nextCount >= 5 ? new Date(Date.now() + 60_000).toISOString() : null;
    db.prepare('UPDATE users SET failed_count = ?, locked_until = ? WHERE id = ?')
      .run(nextCount, lockedUntil, userId);
    return !lockedUntil;
  })();
}

function isLocked(lockedUntil) {
  return Boolean(lockedUntil && Date.parse(lockedUntil) > Date.now());
}

function incorrectCredentials(res) {
  return res.status(401).json({ error: 'Incorrect username or password.' });
}

function validateCredentials(username, password) {
  if (typeof username !== 'string' || !USERNAME_RE.test(username)) {
    return 'Username must be 3–32 characters using letters, numbers, dots, underscores, or hyphens.';
  }
  if (typeof password !== 'string' || password.length < PASSWORD_MIN) {
    return `Password must be at least ${PASSWORD_MIN} characters.`;
  }
  return null;
}

function createSession(db, user, res, route) {
  const token = crypto.randomBytes(32).toString('hex');
  const now = new Date().toISOString();
  db.prepare('INSERT INTO sessions (token, user_id, last_seen, last_route) VALUES (?, ?, ?, ?)')
    .run(token, user.id, now, sanitizeRoute(route));
  res.cookie('stock_session', token, { ...cookieOptions(), maxAge: 15 * 60 * 1000 });
  res.json({ user: publicUser(user), lastRoute: sanitizeRoute(route) });
}

function publicUser(user) {
  return {
    id: user.id || user.user_id,
    username: user.username,
    role: user.role,
    must_change_pw: Boolean(user.must_change_pw)
  };
}

module.exports = { createAuthRouter };
