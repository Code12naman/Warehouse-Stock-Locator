const Database = require('better-sqlite3');
const { writeEvent } = require('./audit');

const schema = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  pass_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'manager', 'viewer')),
  must_change_pw INTEGER NOT NULL DEFAULT 1 CHECK (must_change_pw IN (0, 1)),
  failed_count INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  last_seen TEXT NOT NULL,
  last_route TEXT NOT NULL DEFAULT '#find'
);

CREATE TABLE IF NOT EXISTS buildings (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  code TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS floors (
  id INTEGER PRIMARY KEY,
  building_id INTEGER NOT NULL REFERENCES buildings(id),
  name TEXT NOT NULL,
  code TEXT NOT NULL,
  UNIQUE (building_id, code)
);

CREATE TABLE IF NOT EXISTS racks (
  id INTEGER PRIMARY KEY,
  floor_id INTEGER NOT NULL REFERENCES floors(id),
  code TEXT NOT NULL,
  position INTEGER NOT NULL,
  UNIQUE (floor_id, code)
);

CREATE TABLE IF NOT EXISTS levels (
  id INTEGER PRIMARY KEY,
  rack_id INTEGER NOT NULL REFERENCES racks(id),
  idx INTEGER NOT NULL,
  UNIQUE (rack_id, idx)
);

CREATE TABLE IF NOT EXISTS columns (
  id INTEGER PRIMARY KEY,
  rack_id INTEGER NOT NULL REFERENCES racks(id),
  idx INTEGER NOT NULL,
  UNIQUE (rack_id, idx)
);

CREATE TABLE IF NOT EXISTS boxes (
  id INTEGER PRIMARY KEY,
  box_code TEXT NOT NULL UNIQUE,
  slot_level_id INTEGER NOT NULL REFERENCES levels(id),
  slot_column_id INTEGER NOT NULL REFERENCES columns(id),
  item_name TEXT NOT NULL,
  size TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT '',
  quantity INTEGER NOT NULL CHECK (quantity >= 0),
  updated_by INTEGER REFERENCES users(id),
  updated_at TEXT NOT NULL,
  UNIQUE (slot_level_id, slot_column_id)
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  user_id INTEGER REFERENCES users(id),
  action TEXT NOT NULL,
  entity TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  location_code TEXT,
  before_json TEXT,
  after_json TEXT,
  slot_level_id INTEGER,
  slot_column_id INTEGER,
  prev_slot_level_id INTEGER,
  prev_slot_column_id INTEGER
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_events_at ON events(at);
CREATE INDEX IF NOT EXISTS idx_events_location ON events(location_code);
CREATE INDEX IF NOT EXISTS idx_boxes_item ON boxes(item_name, size, color);
`;

function createDatabase(filename = process.env.DB_PATH || 'stock-locator.sqlite') {
  const db = new Database(filename);
  db.pragma('journal_mode = WAL');
  db.exec(schema);
  migrateEventSlots(db);
  migrateLayoutCodes(db);
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS events_no_delete
    BEFORE DELETE ON events BEGIN
      SELECT RAISE(ABORT, 'events are append-only');
    END;
  `);
  return db;
}

function migrateLayoutCodes(db) {
  const migrate = db.transaction(() => {
    const entities = [
      { table: 'buildings', entity: 'building' },
      { table: 'floors', entity: 'floor' },
      { table: 'racks', entity: 'rack' }
    ];
    const at = new Date().toISOString();
    for (const { table, entity } of entities) {
      const rows = db.prepare(`SELECT * FROM ${table} ORDER BY id`).all();
      const conflict = db.prepare(`SELECT 1 FROM ${table} WHERE code = ? AND id != ? LIMIT 1`);
      const update = db.prepare(`UPDATE ${table} SET code = ? WHERE id = ?`);
      for (const before of rows) {
        const code = String(before.code).trim().toUpperCase();
        if (code === before.code) continue;
        if (conflict.get(code, before.id)) {
          console.warn(`Skipping ${entity} ${before.id}: normalizing code "${before.code}" would create a duplicate.`);
          continue;
        }
        update.run(code, before.id);
        writeEvent(db, {
          at, action: 'rename', entity, entityId: before.id,
          before, after: { ...before, code }
        });
      }
    }
  });
  migrate();
}

function migrateEventSlots(db) {
  const migrate = db.transaction(() => {
    db.exec('DROP TRIGGER IF EXISTS events_no_update');
    const columns = new Set(db.prepare('PRAGMA table_info(events)').all().map((column) => column.name));
    for (const column of ['slot_level_id', 'slot_column_id', 'prev_slot_level_id', 'prev_slot_column_id']) {
      if (!columns.has(column)) db.exec(`ALTER TABLE events ADD COLUMN ${column} INTEGER`);
    }
    const events = db.prepare(`
      SELECT id, before_json, after_json FROM events
      WHERE entity = 'box'
        AND (slot_level_id IS NULL OR slot_column_id IS NULL
          OR prev_slot_level_id IS NULL OR prev_slot_column_id IS NULL)
    `).all();
    const update = db.prepare(`
      UPDATE events SET slot_level_id = ?, slot_column_id = ?,
        prev_slot_level_id = ?, prev_slot_column_id = ? WHERE id = ?
    `);
    for (const event of events) {
      const before = parseSnapshot(event.before_json);
      const after = parseSnapshot(event.after_json);
      update.run(
        after?.slot_level_id ?? null,
        after?.slot_column_id ?? null,
        before?.slot_level_id ?? null,
        before?.slot_column_id ?? null,
        event.id
      );
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_events_slot ON events(slot_level_id, slot_column_id, at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_events_prev_slot ON events(prev_slot_level_id, prev_slot_column_id, at DESC, id DESC);
    `);
    db.exec(`
      CREATE TRIGGER events_no_update
      BEFORE UPDATE ON events BEGIN
        SELECT RAISE(ABORT, 'events are append-only');
      END;
    `);
  });
  migrate();
}

function parseSnapshot(value) {
  return value == null ? null : JSON.parse(value);
}

module.exports = { createDatabase, migrateEventSlots, migrateLayoutCodes };
