const express = require('express');
const path = require('node:path');
const { createDatabase } = require('./db');
const { createAuthRouter } = require('./routes/auth');
const { SESSION_TTL_MS, requireAuth, requireRole } = require('./auth');
const { createLayoutRouter } = require('./routes/layout');
const { createBoxesRouter } = require('./routes/boxes');
const { createSearchRouter } = require('./routes/search');
const { createHistoryRouter } = require('./routes/history');

function createApp(options = {}) {
  const db = options.db || createDatabase(options.databasePath);
  if (!options.db && process.env.NODE_ENV !== 'test') {
    const cleanupSessions = () => db.prepare('DELETE FROM sessions WHERE julianday(last_seen) < julianday(?)')
      .run(new Date(Date.now() - SESSION_TTL_MS).toISOString());
    cleanupSessions();
    const cleanupTimer = setInterval(cleanupSessions, 10 * 60 * 1000);
    cleanupTimer.unref();
  }
  const app = express();
  app.use((req, res, next) => {
    res.set('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-ancestors 'none'");
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'no-referrer');
    next();
  });
  app.use(express.json({ limit: '100kb' }));
  app.use((req, res, next) => {
    req.cookies = Object.fromEntries((req.headers.cookie || '').split(';').filter(Boolean).map((part) => {
      const separator = part.indexOf('=');
      if (separator < 0) return [part.trim(), ''];
      const key = part.slice(0, separator).trim();
      const value = part.slice(separator + 1).trim();
      try {
        return [key, decodeURIComponent(value)];
      } catch {
        return [key, value];
      }
    }));
    next();
  });
  app.use('/api/auth', createAuthRouter(db));
  app.use('/api/layout', createLayoutRouter(db, requireAuth(db), requireRole));
  app.use('/api/boxes', createBoxesRouter(db, requireAuth(db), requireRole));
  app.use('/api/search', createSearchRouter(db, requireAuth(db), requireRole));
  app.use('/api/history', createHistoryRouter(db, requireAuth(db), requireRole));
  app.use(express.static(path.join(__dirname, '..', 'public')));
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    console.error('Request failed:', error.name || 'Error');
    const status = Number.isInteger(error.status) && error.status >= 400 && error.status < 600 ? error.status : 500;
    const message = status === 413
      ? 'Request body is too large.'
      : status === 400
        ? 'The request could not be parsed.'
        : 'An unexpected server error occurred.';
    res.status(status).json({ error: message });
  });
  app.locals.db = db;
  return app;
}

if (require.main === module) {
  const app = createApp();
  const port = Number(process.env.PORT || 3000);
  app.listen(port, () => process.stdout.write(`Stock Locator listening on http://localhost:${port}\n`));
}

module.exports = { createApp };
