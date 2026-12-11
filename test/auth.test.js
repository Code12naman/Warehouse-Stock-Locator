const { afterEach, beforeEach, test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const request = require('supertest');
const { createDatabase } = require('../src/db');
const { createApp } = require('../src/server');

let db;
let app;
let agent;

beforeEach(() => {
  db = createDatabase(':memory:');
  app = createApp({ db });
  agent = request.agent(app);
});

afterEach(() => db.close());

async function setupAdmin() {
  return agent.post('/api/auth/setup').send({ username: 'warehouse.admin', password: 'secure-passphrase' });
}

test('first-run setup creates the only initial admin and requires no default credentials', async () => {
  const status = await request(app).get('/api/auth/setup');
  assert.equal(status.body.setupRequired, true);

  const created = await setupAdmin();
  assert.equal(created.status, 200);
  assert.equal(created.body.user.role, 'admin');
  assert.equal(created.body.user.must_change_pw, false);
  assert.equal(created.headers['set-cookie'][0].includes('HttpOnly'), true);

  const repeated = await agent.post('/api/auth/setup').send({ username: 'second.admin', password: 'secure-passphrase' });
  assert.equal(repeated.status, 409);
  assert.equal((await request(app).get('/api/auth/setup')).body.setupRequired, false);
});

test('every API endpoint except login and setup requires authentication', async () => {
  const endpoints = [
    ['GET', '/api/auth/crew'], ['POST', '/api/auth/logout'], ['GET', '/api/auth/me'],
    ['POST', '/api/auth/change-password'], ['POST', '/api/auth/route'], ['POST', '/api/auth/crew'],
    ['PATCH', '/api/auth/crew/1/role'], ['POST', '/api/auth/crew/1/reset-password'],
    ['GET', '/api/layout'], ['POST', '/api/layout/buildings'], ['PATCH', '/api/layout/buildings/1'],
    ['DELETE', '/api/layout/buildings/1'], ['POST', '/api/layout/buildings/1/floors'],
    ['PATCH', '/api/layout/floors/1'], ['DELETE', '/api/layout/floors/1'],
    ['POST', '/api/layout/floors/1/racks'], ['PATCH', '/api/layout/racks/1'],
    ['DELETE', '/api/layout/racks/1'], ['POST', '/api/layout/racks/1/levels'],
    ['POST', '/api/layout/racks/1/columns'], ['DELETE', '/api/layout/levels/1'],
    ['DELETE', '/api/layout/columns/1'], ['GET', '/api/boxes'], ['POST', '/api/boxes'],
    ['PATCH', '/api/boxes/1'], ['DELETE', '/api/boxes/1'], ['GET', '/api/search?q=br'],
    ['GET', '/api/history/floors/1?at=2026-01-01T00:00:00.000Z'],
    ['GET', '/api/history/timeline?level_id=1&column_id=1']
  ];

  for (const [method, path] of endpoints) {
    const response = await request(app)[method.toLowerCase()](path).send({});
    assert.equal(response.status, 401, `${method} ${path} should require authentication`);
  }
  assert.equal((await request(app).post('/api/auth/login').send({})).status, 400);
  assert.equal((await request(app).post('/api/auth/setup').send({})).status, 400);
});

test('session route preserves a rack and selected slot across refresh requests', async () => {
  await setupAdmin();
  const route = '#find/rack/14/slot/28/39';
  const saved = await agent.post('/api/auth/route').send({ route });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.lastRoute, route);
  assert.equal((await agent.get('/api/auth/me')).body.lastRoute, route);

  const invalid = await agent.post('/api/auth/route').send({ route: '#find/rack/not-a-number' });
  assert.equal(invalid.body.lastRoute, '#find');
});

test('five invalid attempts lock for exactly 60 seconds and reject the right password meanwhile', async (t) => {
  const originalNow = Date.now();
  let now = originalNow;
  t.mock.method(Date, 'now', () => now);
  await setupAdmin();
  await agent.post('/api/auth/logout');
  let response;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    response = await request(app).post('/api/auth/login')
      .send({ username: 'warehouse.admin', password: 'incorrect-password' });
  }
  assert.equal(response.status, 401);
  assert.equal(response.body.error, 'Incorrect username or password.');
  const lockedUntil = db.prepare('SELECT locked_until FROM users WHERE username = ?').get('warehouse.admin').locked_until;
  assert.equal(Date.parse(lockedUntil), now + 60_000);

  const locked = await request(app).post('/api/auth/login')
    .send({ username: 'warehouse.admin', password: 'secure-passphrase' });
  assert.equal(locked.status, 401);
  const unknown = await request(app).post('/api/auth/login')
    .send({ username: 'no.such.user', password: 'secure-passphrase' });
  assert.equal(unknown.status, locked.status);
  assert.deepEqual(unknown.body, locked.body);

  now += 60_001;
  const unlocked = await request(app).post('/api/auth/login')
    .send({ username: 'warehouse.admin', password: 'secure-passphrase' });
  assert.equal(unlocked.status, 200);
});

test('concurrent invalid login attempts cannot bypass the lockout threshold', async () => {
  await setupAdmin();
  await agent.post('/api/auth/logout');
  const responses = await Promise.all(Array.from({ length: 6 }, () =>
    request(app).post('/api/auth/login')
      .send({ username: 'warehouse.admin', password: 'incorrect-password' })
  ));

  assert.ok(responses.every((response) => response.status === 401));
  assert.ok(db.prepare('SELECT locked_until FROM users WHERE username = ?').get('warehouse.admin').locked_until);
});

test('parallel guesses cannot let a correct password bypass the reserved-attempt lockout', async (t) => {
  await setupAdmin();
  await agent.post('/api/auth/logout');
  let verifiedAttempts = 0;
  const timingSafeEqual = crypto.timingSafeEqual;
  t.mock.method(crypto, 'timingSafeEqual', (...args) => {
    verifiedAttempts += 1;
    return timingSafeEqual(...args);
  });
  const responses = await Promise.all([
    ...Array.from({ length: 30 }, () => request(app).post('/api/auth/login')
      .send({ username: 'warehouse.admin', password: 'incorrect-password' })),
    request(app).post('/api/auth/login')
      .send({ username: 'warehouse.admin', password: 'secure-passphrase' })
  ]);
  assert.ok(responses.some((response) => response.status === 429));
  assert.equal(responses.some((response) => response.status === 200), false);
  assert.ok(verifiedAttempts <= 5, `expected at most five password verifications, got ${verifiedAttempts}`);
  const user = db.prepare('SELECT failed_count, locked_until FROM users WHERE username = ?').get('warehouse.admin');
  assert.equal(user.failed_count, 5);
  assert.ok(Date.parse(user.locked_until) > Date.now());
});

test('login and setup are rate limited per IP', async () => {
  const responses = await Promise.all(Array.from({ length: 21 }, () =>
    request(app).post('/api/auth/login').send({ username: 'unknown.user', password: 'wrong-password' })
  ));
  assert.equal(responses.filter((response) => response.status === 429).length, 1);
  const limited = responses.find((response) => response.status === 429);
  assert.equal(limited.body.error, 'Too many attempts. Try again shortly.');
  const setup = await request(app).post('/api/auth/setup')
    .send({ username: 'warehouse.admin', password: 'secure-passphrase' });
  assert.equal(setup.status, 429);
});

test('sessions expire exactly after 15 minutes idle using a mocked clock', async (t) => {
  await setupAdmin();
  const lastSeen = Date.parse('2026-01-01T00:00:00.000Z');
  db.prepare('UPDATE sessions SET last_seen = ?').run(new Date(lastSeen).toISOString());
  t.mock.method(Date, 'now', () => lastSeen + 15 * 60 * 1000);
  const response = await agent.get('/api/auth/me');
  assert.equal(response.status, 401);
  assert.match(response.body.error, /expired/i);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM sessions').get().count, 0);
});

test('temporary accounts must change their password before accessing protected routes', async () => {
  await setupAdmin();
  const created = await agent.post('/api/auth/crew').send({
    username: 'floor.manager',
    password: 'temporary-password',
    role: 'manager'
  });
  assert.equal(created.status, 201);

  const manager = request.agent(app);
  const login = await manager.post('/api/auth/login').send({
    username: 'floor.manager',
    password: 'temporary-password'
  });
  assert.equal(login.status, 200);
  assert.equal(login.body.user.must_change_pw, true);
  const blocked = await manager.get('/api/auth/crew');
  assert.equal(blocked.status, 403);

  const changed = await manager.post('/api/auth/change-password').send({
    currentPassword: 'temporary-password',
    newPassword: 'a-new-secure-password'
  });
  assert.equal(changed.status, 200);
  const allowed = await manager.get('/api/auth/me');
  assert.equal(allowed.status, 200);
});

test('a forced password change blocks every API except the password change endpoint', async () => {
  await setupAdmin();
  const created = await agent.post('/api/auth/crew').send({
    username: 'floor.manager', password: 'temporary-password', role: 'manager'
  });
  const manager = request.agent(app);
  await manager.post('/api/auth/login').send({ username: 'floor.manager', password: 'temporary-password' });
  const blocked = await Promise.all([
    manager.get('/api/auth/me'),
    manager.post('/api/auth/route').send({ route: '#find' }),
    manager.post('/api/auth/logout'),
    manager.get('/api/layout'),
    manager.get('/api/boxes'),
    manager.get('/api/search').query({ q: 'br' }),
    manager.get('/api/history/timeline').query({ level_id: 1, column_id: 1 }),
    manager.get('/api/auth/crew')
  ]);
  assert.ok(blocked.every((response) => response.status === 403));
  assert.equal(created.status, 201);
});

test('wrong current passwords count toward lockout and password changes revoke other sessions', async () => {
  await setupAdmin();
  const wrong = await agent.post('/api/auth/change-password').send({
    currentPassword: 'incorrect-password', newPassword: 'a-new-secure-password'
  });
  assert.equal(wrong.status, 401);
  assert.equal(db.prepare('SELECT failed_count FROM users WHERE username = ?').get('warehouse.admin').failed_count, 1);

  const otherSession = request.agent(app);
  await otherSession.post('/api/auth/login').send({
    username: 'warehouse.admin', password: 'secure-passphrase'
  });
  const before = db.prepare('SELECT token FROM sessions ORDER BY rowid').all().map((session) => session.token);
  assert.equal(before.length, 2);

  const changed = await agent.post('/api/auth/change-password').send({
    currentPassword: 'secure-passphrase', newPassword: 'a-new-secure-password'
  });
  assert.equal(changed.status, 200);
  const sessions = db.prepare('SELECT token FROM sessions').all().map((session) => session.token);
  assert.deepEqual(sessions, [before[0]]);
  assert.equal((await agent.get('/api/auth/me')).status, 200);
  assert.equal((await otherSession.get('/api/auth/me')).status, 401);
});

test('the last administrator cannot be demoted, and another admin can be', async () => {
  await setupAdmin();
  const soleAdmin = await agent.patch('/api/auth/crew/1/role').send({ role: 'manager' });
  assert.equal(soleAdmin.status, 409);
  assert.equal(soleAdmin.body.error, 'At least one administrator is required.');
  assert.equal(db.prepare('SELECT role FROM users WHERE id = 1').get().role, 'admin');

  const invalidId = await agent.patch('/api/auth/crew/0/role').send({ role: 'manager' });
  assert.equal(invalidId.status, 400);
  const created = await agent.post('/api/auth/crew').send({
    username: 'second.admin', password: 'temporary-password', role: 'admin'
  });
  const demoted = await agent.patch(`/api/auth/crew/${created.body.user.id}/role`).send({ role: 'manager' });
  assert.equal(demoted.status, 200);
  assert.equal(db.prepare('SELECT role FROM users WHERE id = ?').get(created.body.user.id).role, 'manager');
});

test('API bodies and server logs do not disclose credentials, hashes, salts, or session tokens', async (t) => {
  const secretPassword = 'private-test-password';
  const setup = await request(app).post('/api/auth/setup').send({
    username: 'warehouse.admin', password: secretPassword
  });
  const token = setup.headers['set-cookie'][0].match(/stock_session=([^;]+)/)[1];
  const stored = db.prepare('SELECT pass_hash, salt FROM users WHERE username = ?').get('warehouse.admin');
  const login = await agent.post('/api/auth/login').send({
    username: 'warehouse.admin', password: secretPassword
  });
  const account = await agent.post('/api/auth/crew').send({
    username: 'floor.manager', password: 'temporary-password', role: 'manager'
  });
  const building = (await agent.post('/api/layout/buildings').send({ name: 'Main Warehouse', code: 'B1' })).body;
  const floor = (await agent.post(`/api/layout/buildings/${building.id}/floors`).send({ name: 'Ground', code: 'F1' })).body;
  const rack = (await agent.post(`/api/layout/floors/${floor.id}/racks`).send({ code: 'R1' })).body;
  const level = (await agent.post(`/api/layout/racks/${rack.id}/levels`).send({})).body;
  const column = (await agent.post(`/api/layout/racks/${rack.id}/columns`).send({})).body;
  await agent.post('/api/boxes').send({
    slot_level_id: level.id, slot_column_id: column.id, item_name: 'Brake lever', quantity: 3
  });
  const responses = [
    setup,
    login,
    await agent.get('/api/auth/me'),
    account,
    await agent.get('/api/auth/crew'),
    await agent.get('/api/layout'),
    await agent.get('/api/boxes'),
    await agent.get('/api/search').query({ q: 'br' }),
    await agent.get('/api/history/floors/1').query({ at: new Date().toISOString() }),
    await agent.get('/api/history/timeline').query({ level_id: level.id, column_id: column.id })
  ];

  for (const response of responses) {
    const body = response.text || '';
    assert.doesNotMatch(body, /private-test-password|temporary-password/);
    assert.doesNotMatch(body, new RegExp(`${stored.pass_hash}|${stored.salt}|${token}`));
    if (response.body && typeof response.body === 'object') {
      const keys = JSON.stringify(response.body);
      assert.doesNotMatch(keys, /"[^"]*(?:password|pass_hash|salt|token)[^"]*"\s*:/i);
    }
  }

  const messages = [];
  t.mock.method(console, 'error', (...args) => messages.push(args.join(' ')));
  const malformed = await request(app).post('/api/auth/login')
    .set('Content-Type', 'application/json')
    .send('{"username":"unknown","password":"log-secret"} trailing');
  assert.equal(malformed.status, 400);
  assert.doesNotMatch(messages.join('\n'), /log-secret|private-test-password|temporary-password/);
});

test('crew create, role change, password reset, and forced password change each append one safe event', async () => {
  await setupAdmin();
  async function oneEvent(action, run, verify) {
    const before = db.prepare("SELECT COUNT(*) AS count FROM events WHERE entity = 'user'").get().count;
    const response = await run();
    assert.ok(response.status >= 200 && response.status < 300);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM events WHERE entity = 'user'").get().count, before + 1);
    const event = db.prepare("SELECT * FROM events WHERE entity = 'user' ORDER BY id DESC LIMIT 1").get();
    assert.equal(event.action, action);
    verify(event, response);
    assert.doesNotMatch(`${event.before_json || ''}${event.after_json || ''}`, /pass_hash|salt|password|temporary-password/i);
    return response;
  }

  const created = await oneEvent('create', () => agent.post('/api/auth/crew').send({
    username: 'change.me', password: 'temporary-password', role: 'manager'
  }), (event, response) => {
    assert.equal(event.before_json, null);
    assert.equal(JSON.parse(event.after_json).username, response.body.user.username);
  });
  await oneEvent('change_role', () => agent.patch(`/api/auth/crew/${created.body.user.id}/role`).send({ role: 'viewer' }),
    (event) => {
      assert.equal(JSON.parse(event.before_json).role, 'manager');
      assert.equal(JSON.parse(event.after_json).role, 'viewer');
    });
  await oneEvent('reset_password', () => agent.post(`/api/auth/crew/${created.body.user.id}/reset-password`)
    .send({ password: 'reset-password-123' }), (event) => {
    assert.equal(JSON.parse(event.before_json).must_change_pw, 1);
    assert.equal(JSON.parse(event.after_json).must_change_pw, 1);
  });

  const staff = request.agent(app);
  await staff.post('/api/auth/login').send({ username: 'change.me', password: 'reset-password-123' });
  await oneEvent('change_password', () => staff.post('/api/auth/change-password').send({
    currentPassword: 'reset-password-123', newPassword: 'permanent-password-123'
  }), (event) => {
    assert.equal(JSON.parse(event.after_json).must_change_pw, false);
  });
});
