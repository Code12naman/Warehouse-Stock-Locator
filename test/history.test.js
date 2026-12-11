const { afterEach, beforeEach, test } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { createDatabase } = require('../src/db');
const { createApp } = require('../src/server');

let db;
let app;
let agent;
let slot;

beforeEach(async () => {
  db = createDatabase(':memory:');
  app = createApp({ db });
  agent = request.agent(app);
  await agent.post('/api/auth/setup').send({ username: 'warehouse.admin', password: 'secure-passphrase' });
  const building = (await agent.post('/api/layout/buildings').send({ name: 'Main Warehouse', code: 'B1' })).body;
  const floor = (await agent.post(`/api/layout/buildings/${building.id}/floors`).send({ name: 'Ground', code: 'F1' })).body;
  const rack = (await agent.post(`/api/layout/floors/${floor.id}/racks`).send({ code: 'R1' })).body;
  const level = (await agent.post(`/api/layout/racks/${rack.id}/levels`).send({})).body;
  const column = (await agent.post(`/api/layout/racks/${rack.id}/columns`).send({})).body;
  slot = { building, floor, rack, level, column };
});

afterEach(() => db.close());

test('history reconstructs stock at the selected event timestamp', async () => {
  const created = await agent.post('/api/boxes').send({
    slot_level_id: slot.level.id,
    slot_column_id: slot.column.id,
    item_name: 'Brake lever',
    size: 'standard',
    color: 'black',
    quantity: 6
  });
  assert.equal(created.status, 201);
  const createdAt = db.prepare("SELECT at FROM events WHERE entity = 'box' AND action = 'create'").get().at;
  await new Promise((resolve) => setTimeout(resolve, 15));
  await agent.patch(`/api/boxes/${created.body.box.id}`).send({ quantity: 2 });
  const updatedAt = db.prepare("SELECT at FROM events WHERE entity = 'box' AND action = 'update'").get().at;

  const earlier = await agent.get(`/api/history/floors/${slot.floor.id}`).query({ at: createdAt });
  assert.equal(earlier.status, 200);
  assert.equal(earlier.body.floor.racks[0].boxes[0].quantity, 6);

  const later = await agent.get(`/api/history/floors/${slot.floor.id}`).query({ at: updatedAt });
  assert.equal(later.status, 200);
  assert.equal(later.body.floor.racks[0].boxes[0].quantity, 2);
  assert.deepEqual(later.body.changedSlots, [`${slot.level.id}-${slot.column.id}`]);
});

test('history marks a slot after its box has been cleared', async () => {
  const created = await agent.post('/api/boxes').send({
    slot_level_id: slot.level.id,
    slot_column_id: slot.column.id,
    item_name: 'Brake lever',
    quantity: 6
  });
  assert.equal(created.status, 201);

  const cleared = await agent.delete(`/api/boxes/${created.body.box.id}`);
  assert.equal(cleared.status, 200);
  const clearedAt = db.prepare("SELECT at FROM events WHERE entity = 'box' AND action = 'clear'").get().at;
  const history = await agent.get(`/api/history/floors/${slot.floor.id}`).query({ at: clearedAt });

  assert.equal(history.status, 200);
  assert.equal(history.body.floor.racks[0].boxes.length, 0);
  assert.deepEqual(history.body.changedSlots, [`${slot.level.id}-${slot.column.id}`]);
});

test('historical snapshots retain stock before it is cleared later', async () => {
  const created = await agent.post('/api/boxes').send({
    slot_level_id: slot.level.id, slot_column_id: slot.column.id,
    item_name: 'Drive chain', size: '428', color: 'steel', quantity: 12
  });
  const createdAt = db.prepare("SELECT at FROM events WHERE entity = 'box' AND action = 'create'").get().at;
  await new Promise((resolve) => setTimeout(resolve, 5));
  const cleared = await agent.delete(`/api/boxes/${created.body.box.id}`);
  assert.equal(cleared.status, 200);
  const clearAt = db.prepare("SELECT at FROM events WHERE entity = 'box' AND action = 'clear'").get().at;

  const beforeClear = await agent.get(`/api/history/floors/${slot.floor.id}`).query({ at: createdAt });
  const afterClear = await agent.get(`/api/history/floors/${slot.floor.id}`).query({ at: clearAt });
  assert.equal(beforeClear.body.floor.racks[0].boxes[0].quantity, 12);
  assert.equal(afterClear.body.floor.racks[0].boxes.length, 0);
});

test('history includes deleted locations before removal and omits them after', async () => {
  const before = new Date(Date.now() - 1).toISOString();
  await new Promise((resolve) => setTimeout(resolve, 5));
  const removed = await agent.delete(`/api/layout/racks/${slot.rack.id}`);
  assert.equal(removed.status, 200);
  const deleteAt = db.prepare("SELECT at FROM events WHERE entity = 'rack' AND action = 'delete'").get().at;

  const historical = await agent.get(`/api/history/floors/${slot.floor.id}`).query({ at: before });
  assert.equal(historical.status, 200);
  assert.equal(historical.body.floor.racks.length, 1);
  const current = await agent.get(`/api/history/floors/${slot.floor.id}`).query({ at: deleteAt });
  assert.equal(current.status, 200);
  assert.equal(current.body.floor.racks.length, 0);
});

test('slot timeline is ordered newest first and includes actor and snapshots', async () => {
  const created = await agent.post('/api/boxes').send({
    slot_level_id: slot.level.id, slot_column_id: slot.column.id,
    item_name: 'Drive chain', quantity: 3
  });
  await new Promise((resolve) => setTimeout(resolve, 5));
  await agent.patch(`/api/boxes/${created.body.box.id}`).send({ quantity: 4 });
  const timeline = await agent.get('/api/history/timeline')
    .query({ level_id: slot.level.id, column_id: slot.column.id });
  assert.equal(timeline.status, 200);
  assert.equal(timeline.body.events.length, 2);
  assert.equal(timeline.body.events[0].action, 'update');
  assert.equal(timeline.body.events[0].username, 'warehouse.admin');
  assert.equal(timeline.body.events[0].before.quantity, 3);
  assert.equal(timeline.body.events[0].after.quantity, 4);
});

test('empty parent deletion cascades through layout and appends deletion events', async () => {
  const deleted = await agent.delete(`/api/layout/buildings/${slot.building.id}`);
  assert.equal(deleted.status, 200);
  for (const table of ['buildings', 'floors', 'racks', 'levels', 'columns']) {
    assert.equal(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count, 0);
  }
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM events WHERE action = 'delete'").get().count, 5);
});

test('event log rejects edits and deletions', () => {
  const event = db.prepare('SELECT id FROM events LIMIT 1').get();
  assert.throws(() => db.prepare('UPDATE events SET action = ? WHERE id = ?').run('changed', event.id), /append-only/);
  assert.throws(() => db.prepare('DELETE FROM events WHERE id = ?').run(event.id), /append-only/);
});
