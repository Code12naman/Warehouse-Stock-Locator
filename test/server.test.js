const { afterEach, beforeEach, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const request = require('supertest');
const { createDatabase } = require('../src/db');
const { createApp } = require('../src/server');
const { SESSION_TTL_MS } = require('../src/auth');

let db;
let app;

beforeEach(() => {
  db = createDatabase(':memory:');
  app = createApp({ db });
});

afterEach(() => db.close());

test('malformed cookies do not break static files or public setup', async () => {
  const page = await request(app).get('/index.html').set('Cookie', 'x=%E0%A4%A');
  assert.equal(page.status, 200);
  const setup = await request(app).get('/api/auth/setup').set('Cookie', 'x=%E0%A4%A');
  assert.equal(setup.status, 200);
});

test('server sets security headers and maps oversized JSON bodies to 413', async () => {
  const page = await request(app).get('/index.html');
  assert.equal(page.headers['content-security-policy'],
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-ancestors 'none'");
  assert.equal(page.headers['x-content-type-options'], 'nosniff');
  assert.equal(page.headers['referrer-policy'], 'no-referrer');

  const oversized = await request(app).post('/api/auth/login')
    .set('Content-Type', 'application/json')
    .send(`{"payload":"${'x'.repeat(110 * 1024)}"}`);
  assert.equal(oversized.status, 413);
  assert.equal(oversized.body.error, 'Request body is too large.');
});

test('startup removes expired sessions and schedules unrefed cleanup', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stock-locator-'));
  const filename = path.join(directory, 'sessions.sqlite');
  const originalEnvironment = process.env.NODE_ENV;
  const seeded = createDatabase(filename);
  seeded.prepare(`
    INSERT INTO users (username, pass_hash, salt, role, must_change_pw, created_at)
    VALUES ('cleanup.user', 'hash', 'salt', 'admin', 0, ?)
  `).run(new Date().toISOString());
  seeded.prepare('INSERT INTO sessions (token, user_id, last_seen, last_route) VALUES (?, 1, ?, ?)')
    .run('expired-session', new Date(Date.now() - SESSION_TTL_MS - 1).toISOString(), '#find');
  seeded.close();
  process.env.NODE_ENV = 'production';
  let intervalDelay;
  let unrefCalled = false;
  t.mock.method(global, 'setInterval', (callback, delay) => {
    intervalDelay = delay;
    return { unref() { unrefCalled = true; }, callback };
  });
  let persistentApp;
  try {
    persistentApp = createApp({ databasePath: filename });
    assert.equal(persistentApp.locals.db.prepare('SELECT COUNT(*) AS count FROM sessions').get().count, 0);
    assert.equal(intervalDelay, 10 * 60 * 1000);
    assert.equal(unrefCalled, true);
  } finally {
    if (persistentApp) persistentApp.locals.db.close();
    if (originalEnvironment === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalEnvironment;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('frontend static files are compatible with the restrictive script policy', () => {
  const publicDir = path.join(__dirname, '..', 'public');
  const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(publicDir, 'app.js'), 'utf8');
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i);
  assert.doesNotMatch(`${html}\n${appJs}`, /\son[a-z]+\s*=/i);
});
