const { afterEach, beforeEach, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const request = require('supertest');
const { createDatabase } = require('../src/db');
const { createApp } = require('../src/server');

let db;
let app;
let admin;

beforeEach(async () => {
  db = createDatabase(':memory:');
  app = createApp({ db });
  admin = request.agent(app);
  await admin.post('/api/auth/setup').send({ username: 'warehouse.admin', password: 'secure-passphrase' });
});

afterEach(() => db.close());

async function createRack(agent = admin) {
  const building = await agent.post('/api/layout/buildings').send({ name: 'Main Warehouse', code: 'B1' });
  const floor = await agent.post(`/api/layout/buildings/${building.body.id}/floors`).send({ name: 'Ground', code: 'F1' });
  const rack = await agent.post(`/api/layout/floors/${floor.body.id}/racks`).send({ code: 'R1' });
  const level = await agent.post(`/api/layout/racks/${rack.body.id}/levels`).send({});
  const column = await agent.post(`/api/layout/racks/${rack.body.id}/columns`).send({});
  return { building: building.body, floor: floor.body, rack: rack.body, level: level.body, column: column.body };
}

async function signInAs(role, username) {
  await admin.post('/api/auth/crew').send({ username, password: 'temporary-password', role });
  const user = request.agent(app);
  await user.post('/api/auth/login').send({ username, password: 'temporary-password' });
  await user.post('/api/auth/change-password').send({
    currentPassword: 'temporary-password',
    newPassword: 'permanent-password'
  });
  return user;
}

test('viewer cannot write stock or layout changes', async () => {
  const { rack, level, column } = await createRack();
  const viewer = await signInAs('viewer', 'stock.viewer');
  const box = await viewer.post('/api/boxes').send({
    slot_level_id: level.id, slot_column_id: column.id, item_name: 'Brake lever', quantity: 3
  });
  assert.equal(box.status, 403);
  const layout = await viewer.post(`/api/layout/racks/${rack.id}/columns`).send({});
  assert.equal(layout.status, 403);
});

test('viewer receives 403 from every stock, layout, and crew write endpoint', async () => {
  const { building, floor, rack, level, column } = await createRack();
  const viewer = await signInAs('viewer', 'all.routes.viewer');
  const endpoints = [
    ['POST', '/api/auth/crew', { username: 'other.viewer', password: 'temporary-password', role: 'viewer' }],
    ['PATCH', '/api/auth/crew/1/role', { role: 'manager' }],
    ['POST', '/api/auth/crew/1/reset-password', { password: 'temporary-password' }],
    ['POST', '/api/layout/buildings', { name: 'Another', code: 'B2' }],
    ['PATCH', `/api/layout/buildings/${building.id}`, { name: 'Changed' }],
    ['DELETE', `/api/layout/buildings/${building.id}`, {}],
    ['POST', `/api/layout/buildings/${building.id}/floors`, { name: 'Upper', code: 'F2' }],
    ['PATCH', `/api/layout/floors/${floor.id}`, { name: 'Changed' }],
    ['DELETE', `/api/layout/floors/${floor.id}`, {}],
    ['POST', `/api/layout/floors/${floor.id}/racks`, { code: 'R2' }],
    ['PATCH', `/api/layout/racks/${rack.id}`, { code: 'R2' }],
    ['DELETE', `/api/layout/racks/${rack.id}`, {}],
    ['POST', `/api/layout/racks/${rack.id}/levels`, {}],
    ['POST', `/api/layout/racks/${rack.id}/columns`, {}],
    ['DELETE', `/api/layout/levels/${level.id}`, {}],
    ['DELETE', `/api/layout/columns/${column.id}`, {}],
    ['POST', '/api/boxes', {
      slot_level_id: level.id, slot_column_id: column.id, item_name: 'Brake lever', quantity: 3
    }],
    ['PATCH', '/api/boxes/1', { quantity: 4 }],
    ['DELETE', '/api/boxes/1', {}]
  ];

  for (const [method, path, body] of endpoints) {
    const response = await viewer[method.toLowerCase()](path).send(body);
    assert.equal(response.status, 403, `${method} ${path} should be forbidden for viewers`);
  }
});

test('non-empty levels, columns, racks, floors, and buildings all return 409 on deletion', async () => {
  const { building, floor, rack, level, column } = await createRack();
  const created = await admin.post('/api/boxes').send({
    slot_level_id: level.id, slot_column_id: column.id, item_name: 'Brake lever', quantity: 2
  });
  assert.equal(created.status, 201);

  const endpoints = [
    `/api/layout/levels/${level.id}`,
    `/api/layout/columns/${column.id}`,
    `/api/layout/racks/${rack.id}`,
    `/api/layout/floors/${floor.id}`,
    `/api/layout/buildings/${building.id}`
  ];
  for (const path of endpoints) {
    const response = await admin.delete(path);
    assert.equal(response.status, 409, `${path} should reject deletion while occupied`);
    assert.match(response.body.error, /contains a box|contains boxes/i);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM boxes').get().count, 1);
});

test('cannot delete a column containing a box and preserves its data', async () => {
  const { column, level } = await createRack();
  const created = await admin.post('/api/boxes').send({
    slot_level_id: level.id, slot_column_id: column.id,
    item_name: 'Brake lever', size: 'standard', color: 'black', quantity: 5
  });
  assert.equal(created.status, 201);

  const removed = await admin.delete(`/api/layout/columns/${column.id}`);
  assert.equal(removed.status, 409);
  assert.match(removed.body.error, /contains a box/);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM boxes').get().count, 1);
});

test('rejects negative quantity without changing boxes or audit history', async () => {
  const { column, level } = await createRack();
  const before = db.prepare('SELECT COUNT(*) AS count FROM events').get().count;
  const response = await admin.post('/api/boxes').send({
    slot_level_id: level.id, slot_column_id: column.id, item_name: 'Drive chain', quantity: -1
  });
  assert.equal(response.status, 400);
  assert.match(response.body.error, /non-negative/);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM boxes').get().count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM events').get().count, before);
});

test('rejects negative quantity when editing an existing box', async () => {
  const { column, level } = await createRack();
  const created = await admin.post('/api/boxes').send({
    slot_level_id: level.id, slot_column_id: column.id, item_name: 'Drive chain', quantity: 8
  });
  const eventCount = db.prepare("SELECT COUNT(*) AS count FROM events WHERE entity = 'box'").get().count;

  const rejected = await admin.patch(`/api/boxes/${created.body.box.id}`).send({ quantity: -1 });
  assert.equal(rejected.status, 400);
  assert.match(rejected.body.error, /non-negative/);
  assert.equal(db.prepare('SELECT quantity FROM boxes WHERE id = ?').get(created.body.box.id).quantity, 8);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM events WHERE entity = 'box'").get().count, eventCount);
});

test('box writes return duplicate-location warnings and canonical location codes', async () => {
  const { rack, level, column } = await createRack();
  await admin.post(`/api/layout/racks/${rack.id}/columns`).send({});
  const secondColumn = db.prepare('SELECT id FROM columns WHERE rack_id = ? AND idx = 2').get(rack.id);
  const first = await admin.post('/api/boxes').send({
    slot_level_id: level.id, slot_column_id: column.id, item_name: 'Tyre', size: '17 x 3.50', color: 'black', quantity: 2
  });
  const second = await admin.post('/api/boxes').send({
    slot_level_id: level.id, slot_column_id: secondColumn.id, item_name: 'Tyre', size: '17 x 3.50', color: 'black', quantity: 1
  });
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.equal(first.body.box.box_code, 'BX-0001');
  assert.equal(second.body.warnings.length, 1);
  assert.equal(second.body.warnings[0].location_code, 'B1 · F1 · R1-C1-A');
  const layout = await admin.get('/api/layout');
  assert.equal(layout.body.buildings[0].floors[0].racks[0].boxes[0].updated_by, 'warehouse.admin');
});

test('column removal compacts later column indexes', async () => {
  const { rack } = await createRack();
  const second = await admin.post(`/api/layout/racks/${rack.id}/columns`).send({});
  const third = await admin.post(`/api/layout/racks/${rack.id}/columns`).send({});
  await admin.delete(`/api/layout/columns/${second.body.id}`);
  const remaining = db.prepare('SELECT id, idx FROM columns WHERE rack_id = ? ORDER BY idx').all(rack.id);
  assert.deepEqual(remaining, [{ id: 1, idx: 1 }, { id: third.body.id, idx: 2 }]);
});

test('column removal updates current location codes for boxes to its right', async () => {
  const { rack, level } = await createRack();
  await admin.post(`/api/layout/racks/${rack.id}/columns`).send({});
  const third = await admin.post(`/api/layout/racks/${rack.id}/columns`).send({});
  await admin.post('/api/boxes').send({
    slot_level_id: level.id, slot_column_id: third.body.id, item_name: 'Tyre', quantity: 1
  });

  const removed = await admin.delete(`/api/layout/columns/${db.prepare('SELECT id FROM columns WHERE rack_id = ? AND idx = 2').get(rack.id).id}`);
  assert.equal(removed.status, 200);
  const boxes = await admin.get('/api/boxes');
  assert.equal(boxes.body.boxes[0].location_code, 'B1 · F1 · R1-C2-A');
});

test('building, floor, and rack codes are validated, trimmed, and uppercased', async () => {
  const { building } = await createRack();
  const invalid = await admin.patch(`/api/layout/buildings/${building.id}`)
    .send({ code: 'lowercase <b>x</b>' });
  assert.equal(invalid.status, 400);
  const nonString = await admin.patch(`/api/layout/buildings/${building.id}`)
    .send({ name: { value: 'Not a string' } });
  assert.equal(nonString.status, 400);

  const updated = await admin.patch(`/api/layout/buildings/${building.id}`).send({ code: 'b3' });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.code, 'B3');

  const floor = await admin.post(`/api/layout/buildings/${building.id}/floors`)
    .send({ name: 'Upper', code: 'F2' });
  const rack = await admin.post(`/api/layout/floors/${floor.body.id}/racks`).send({ code: '  r1 ' });
  assert.equal(rack.status, 201);
  assert.equal(rack.body.code, 'R1');
  const duplicate = await admin.post(`/api/layout/floors/${floor.body.id}/racks`).send({ code: 'r1' });
  assert.equal(duplicate.status, 409);

  const invalidFloor = await admin.patch(`/api/layout/floors/${floor.body.id}`).send({ name: 7 });
  assert.equal(invalidFloor.status, 400);
});

test('startup migration uppercases legacy codes, records renames, and skips duplicates', () => {
  const filename = path.join(os.tmpdir(), `stock-locator-codes-${process.pid}-${crypto.randomBytes(6).toString('hex')}.sqlite`);
  const warnings = [];
  const originalWarn = console.warn;
  let migrationDb = createDatabase(filename);
  try {
    const insertBuilding = migrationDb.prepare('INSERT INTO buildings (name, code) VALUES (?, ?)');
    const legacyBuildingId = Number(insertBuilding.run('Keep Case', 'b1').lastInsertRowid);
    insertBuilding.run('Canonical', 'B1');
    const cleanBuildingId = Number(insertBuilding.run('Upper Warehouse', ' b2 ').lastInsertRowid);

    const insertFloor = migrationDb.prepare('INSERT INTO floors (building_id, name, code) VALUES (?, ?, ?)');
    const legacyFloorId = Number(insertFloor.run(legacyBuildingId, 'Keep Floor Case', 'f1').lastInsertRowid);
    insertFloor.run(legacyBuildingId, 'Canonical Floor', 'F1');
    const cleanFloorId = Number(insertFloor.run(legacyBuildingId, 'Upper Floor', ' f2 ').lastInsertRowid);

    const insertRack = migrationDb.prepare('INSERT INTO racks (floor_id, code, position) VALUES (?, ?, ?)');
    const legacyRackId = Number(insertRack.run(cleanFloorId, 'r1', 1).lastInsertRowid);
    insertRack.run(cleanFloorId, 'R1', 2);
    const cleanRackId = Number(insertRack.run(cleanFloorId, ' r2 ', 3).lastInsertRowid);
    migrationDb.close();
    migrationDb = null;

    console.warn = (...args) => warnings.push(args.join(' '));
    migrationDb = createDatabase(filename);

    assert.equal(migrationDb.prepare('SELECT code FROM buildings WHERE id = ?').get(legacyBuildingId).code, 'b1');
    assert.equal(migrationDb.prepare('SELECT code FROM buildings WHERE id = ?').get(cleanBuildingId).code, 'B2');
    assert.equal(migrationDb.prepare('SELECT name FROM buildings WHERE id = ?').get(cleanBuildingId).name, 'Upper Warehouse');
    assert.equal(migrationDb.prepare('SELECT code FROM floors WHERE id = ?').get(legacyFloorId).code, 'f1');
    assert.equal(migrationDb.prepare('SELECT code FROM floors WHERE id = ?').get(cleanFloorId).code, 'F2');
    assert.equal(migrationDb.prepare('SELECT code FROM racks WHERE id = ?').get(legacyRackId).code, 'r1');
    assert.equal(migrationDb.prepare('SELECT code FROM racks WHERE id = ?').get(cleanRackId).code, 'R2');
    assert.equal(warnings.length, 3);

    const renames = migrationDb.prepare("SELECT entity, entity_id, before_json, after_json FROM events WHERE action = 'rename' ORDER BY id").all();
    assert.deepEqual(renames.map((event) => [event.entity, event.entity_id]), [
      ['building', String(cleanBuildingId)], ['floor', String(cleanFloorId)], ['rack', String(cleanRackId)]
    ]);
    assert.equal(JSON.parse(renames[0].before_json).name, 'Upper Warehouse');
    assert.equal(JSON.parse(renames[0].after_json).code, 'B2');
  } finally {
    console.warn = originalWarn;
    if (migrationDb) migrationDb.close();
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${filename}${suffix}`, { force: true });
  }
});

test('level and column deletion compact indexes and audit box label relocations', async () => {
  const { rack, level, column } = await createRack();
  const secondLevel = await admin.post(`/api/layout/racks/${rack.id}/levels`).send({});
  const thirdLevel = await admin.post(`/api/layout/racks/${rack.id}/levels`).send({});
  const secondColumn = await admin.post(`/api/layout/racks/${rack.id}/columns`).send({});
  const thirdColumn = await admin.post(`/api/layout/racks/${rack.id}/columns`).send({});
  const levelBox = await admin.post('/api/boxes').send({
    slot_level_id: thirdLevel.body.id, slot_column_id: column.id, item_name: 'Upper part', quantity: 1
  });
  const columnBox = await admin.post('/api/boxes').send({
    slot_level_id: level.id, slot_column_id: thirdColumn.body.id, item_name: 'Side part', quantity: 1
  });

  const removedLevel = await admin.delete(`/api/layout/levels/${secondLevel.body.id}`);
  assert.equal(removedLevel.status, 200);
  const levelDeleteAt = db.prepare("SELECT at FROM events WHERE entity = 'level' AND action = 'delete' ORDER BY id DESC").get().at;
  const historical = await admin.get(`/api/history/floors/1`).query({ at: levelDeleteAt });
  assert.equal(historical.status, 200);
  assert.deepEqual(historical.body.floor.racks[0].levels.map((entry) => entry.idx), [1, 2]);
  const levelRelocation = db.prepare("SELECT before_json, after_json FROM events WHERE entity = 'box' AND action = 'relocate_label' AND entity_id = ?")
    .get(String(levelBox.body.box.id));
  assert.equal(JSON.parse(levelRelocation.before_json).location_code, 'B1 · F1 · R1-C1-C');
  assert.equal(JSON.parse(levelRelocation.after_json).location_code, 'B1 · F1 · R1-C1-B');
  assert.deepEqual(db.prepare('SELECT idx FROM levels WHERE rack_id = ? ORDER BY idx').all(rack.id), [{ idx: 1 }, { idx: 2 }]);

  const removedColumn = await admin.delete(`/api/layout/columns/${secondColumn.body.id}`);
  assert.equal(removedColumn.status, 200);
  const columnRelocation = db.prepare("SELECT before_json, after_json FROM events WHERE entity = 'box' AND action = 'relocate_label' AND entity_id = ? ORDER BY id DESC")
    .get(String(columnBox.body.box.id));
  assert.equal(JSON.parse(columnRelocation.before_json).location_code, 'B1 · F1 · R1-C3-A');
  assert.equal(JSON.parse(columnRelocation.after_json).location_code, 'B1 · F1 · R1-C2-A');
  assert.equal(db.prepare('SELECT idx FROM columns WHERE rack_id = ? AND id = ?').get(rack.id, thirdColumn.body.id).idx, 2);
});

test('box listing and search build location codes from joined layout data', async () => {
  const building = await admin.post('/api/layout/buildings').send({ name: 'Auxiliary Warehouse', code: 'B2' });
  const floor = await admin.post(`/api/layout/buildings/${building.body.id}/floors`).send({ name: 'Upper', code: 'F3' });
  const rack = await admin.post(`/api/layout/floors/${floor.body.id}/racks`).send({ code: 'R7' });
  await admin.post(`/api/layout/racks/${rack.body.id}/levels`).send({});
  const level = await admin.post(`/api/layout/racks/${rack.body.id}/levels`).send({});
  await admin.post(`/api/layout/racks/${rack.body.id}/columns`).send({});
  const column = await admin.post(`/api/layout/racks/${rack.body.id}/columns`).send({});
  const created = await admin.post('/api/boxes').send({
    slot_level_id: level.body.id, slot_column_id: column.body.id,
    item_name: 'Drive chain', size: 'standard', color: 'black', quantity: 4
  });
  assert.equal(created.status, 201);

  const locationLookups = [];
  const originalPrepare = db.prepare;
  db.prepare = function (sql) {
    if (/FROM levels l\s+JOIN racks r/.test(sql)) locationLookups.push(sql);
    return originalPrepare.call(db, sql);
  };
  let boxes;
  let search;
  try {
    boxes = await admin.get('/api/boxes');
    search = await admin.get('/api/search').query({ q: 'Drive chain' });
  } finally {
    delete db.prepare;
  }
  assert.equal(locationLookups.length, 0, 'listing and search should not issue per-box location lookups');
  assert.equal(boxes.status, 200);
  const listedBox = boxes.body.boxes.find((box) => box.id === created.body.box.id);
  assert.equal(listedBox.location_code, 'B2 · F3 · R7-C2-B');
  assert.deepEqual(Object.keys(listedBox).sort(), [
    'box_code', 'color', 'column_idx', 'id', 'item_name', 'level_idx', 'location_code',
    'quantity', 'rack_id', 'size', 'slot_column_id', 'slot_level_id', 'updated_at', 'updated_by'
  ].sort());

  assert.equal(search.status, 200);
  assert.deepEqual(search.body.results[0], {
    item_name: 'Drive chain',
    size: 'standard',
    color: 'black',
    quantity: 4,
    locations: [{
      box_id: created.body.box.id,
      box_code: created.body.box.box_code,
      quantity: 4,
      location_code: 'B2 · F3 · R7-C2-B',
      building_id: building.body.id,
      floor_id: floor.body.id,
      rack_id: rack.body.id,
      level_id: level.body.id,
      column_id: column.body.id
    }],
    result_number: 1
  });
});

test('each box create, edit, and clear write appends one event with the matching snapshots', async () => {
  const { column, level } = await createRack();
  const beforeCreate = db.prepare("SELECT COUNT(*) AS count FROM events WHERE entity = 'box'").get().count;
  const created = await admin.post('/api/boxes').send({
    slot_level_id: level.id, slot_column_id: column.id, item_name: 'Brake lever',
    size: 'standard', color: 'black', quantity: 6
  });
  assert.equal(created.status, 201);
  const createEvents = db.prepare("SELECT * FROM events WHERE entity = 'box' AND action = 'create' AND entity_id = ?")
    .all(String(created.body.box.id));
  assert.equal(createEvents.length, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM events WHERE entity = 'box'").get().count, beforeCreate + 1);
  assert.deepEqual(JSON.parse(createEvents[0].after_json), created.body.box);
  assert.equal(createEvents[0].before_json, null);

  const updated = await admin.patch(`/api/boxes/${created.body.box.id}`).send({ quantity: 2 });
  assert.equal(updated.status, 200);
  const updateEvent = db.prepare("SELECT * FROM events WHERE entity = 'box' AND action = 'update' AND entity_id = ?")
    .get(String(created.body.box.id));
  assert.equal(JSON.parse(updateEvent.before_json).quantity, 6);
  assert.equal(JSON.parse(updateEvent.after_json).quantity, 2);

  const cleared = await admin.delete(`/api/boxes/${created.body.box.id}`);
  assert.equal(cleared.status, 200);
  const clearEvent = db.prepare("SELECT * FROM events WHERE entity = 'box' AND action = 'clear' AND entity_id = ?")
    .get(String(created.body.box.id));
  assert.equal(JSON.parse(clearEvent.before_json).quantity, 2);
  assert.equal(clearEvent.after_json, null);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM events WHERE entity = 'box'").get().count, beforeCreate + 3);
});

test('single-entity layout writes each append one event with correct snapshots', async () => {
  async function oneEvent(action, entity, run, verify) {
    const before = db.prepare('SELECT COUNT(*) AS count FROM events').get().count;
    const response = await run();
    assert.ok(response.status >= 200 && response.status < 300);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM events').get().count, before + 1);
    const event = db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT 1').get();
    assert.equal(event.action, action);
    assert.equal(event.entity, entity);
    verify(event, response);
    return response;
  }

  const building = await oneEvent('create', 'building',
    () => admin.post('/api/layout/buildings').send({ name: 'Auxiliary', code: 'B2' }),
    (event, response) => {
      assert.equal(event.before_json, null);
      assert.deepEqual(JSON.parse(event.after_json), response.body);
    });
  await oneEvent('rename', 'building',
    () => admin.patch(`/api/layout/buildings/${building.body.id}`).send({ name: 'Parts Annex' }),
    (event) => {
      assert.equal(JSON.parse(event.before_json).name, 'Auxiliary');
      assert.equal(JSON.parse(event.after_json).name, 'Parts Annex');
    });
  const floor = await oneEvent('create', 'floor',
    () => admin.post(`/api/layout/buildings/${building.body.id}/floors`).send({ name: 'Upper', code: 'F2' }),
    (event, response) => assert.deepEqual(JSON.parse(event.after_json), response.body));
  await oneEvent('rename', 'floor',
    () => admin.patch(`/api/layout/floors/${floor.body.id}`).send({ name: 'Top Floor' }),
    (event) => {
      assert.equal(JSON.parse(event.before_json).name, 'Upper');
      assert.equal(JSON.parse(event.after_json).name, 'Top Floor');
    });
  const rack = await oneEvent('create', 'rack',
    () => admin.post(`/api/layout/floors/${floor.body.id}/racks`).send({ code: 'R8' }),
    (event, response) => assert.deepEqual(JSON.parse(event.after_json), response.body));
  await oneEvent('rename', 'rack',
    () => admin.patch(`/api/layout/racks/${rack.body.id}`).send({ code: 'R9' }),
    (event) => {
      assert.equal(JSON.parse(event.before_json).code, 'R8');
      assert.equal(JSON.parse(event.after_json).code, 'R9');
    });
  const level = await oneEvent('create', 'level',
    () => admin.post(`/api/layout/racks/${rack.body.id}/levels`).send({}),
    (event, response) => assert.deepEqual(JSON.parse(event.after_json), response.body));
  const column = await oneEvent('create', 'column',
    () => admin.post(`/api/layout/racks/${rack.body.id}/columns`).send({}),
    (event, response) => assert.deepEqual(JSON.parse(event.after_json), response.body));
  await oneEvent('delete', 'level', () => admin.delete(`/api/layout/levels/${level.body.id}`),
    (event) => assert.equal(JSON.parse(event.before_json).id, level.body.id));
  await oneEvent('delete', 'column', () => admin.delete(`/api/layout/columns/${column.body.id}`),
    (event) => assert.equal(JSON.parse(event.before_json).id, column.body.id));
  await oneEvent('delete', 'rack', () => admin.delete(`/api/layout/racks/${rack.body.id}`),
    (event) => assert.equal(JSON.parse(event.before_json).code, 'R9'));
  await oneEvent('delete', 'floor', () => admin.delete(`/api/layout/floors/${floor.body.id}`),
    (event) => assert.equal(JSON.parse(event.before_json).code, 'F2'));
  await oneEvent('delete', 'building', () => admin.delete(`/api/layout/buildings/${building.body.id}`),
    (event) => assert.equal(JSON.parse(event.before_json).code, 'B2'));
});
