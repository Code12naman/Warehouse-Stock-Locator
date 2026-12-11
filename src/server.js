const express = require('express');
const path = require('node:path');
const { createDatabase } = require('./db');
const { createAuthRouter } = require('./routes/auth');
const { requireAuth, requireRole } = require('./auth');
const { createLayoutRouter } = require('./routes/layout');
const { createBoxesRouter } = require('./routes/boxes');
const { createSearchRouter } = require('./routes/search');
const { createHistoryRouter } = require('./routes/history');

function createApp(options = {}) {
  const db = options.db || createDatabase(options.databasePath);
  const app = express();
  app.use(express.json({ limit: '100kb' }));
  app.use((req, res, next) => {
    req.cookies = Object.fromEntries((req.headers.cookie || '').split(';').filter(Boolean).map((part) => {
      const separator = part.indexOf('=');
      return separator < 0
        ? [part.trim(), '']
        : [part.slice(0, separator).trim(), decodeURIComponent(part.slice(separator + 1).trim())];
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
    res.status(status).json({ error: status === 400 ? 'The request could not be parsed.' : 'An unexpected server error occurred.' });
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
