const Database = require('better-sqlite3');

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
  after_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_events_at ON events(at);
CREATE INDEX IF NOT EXISTS idx_events_location ON events(location_code);
CREATE INDEX IF NOT EXISTS idx_boxes_item ON boxes(item_name, size, color);

CREATE TRIGGER IF NOT EXISTS events_no_update
BEFORE UPDATE ON events BEGIN
  SELECT RAISE(ABORT, 'events are append-only');
END;
CREATE TRIGGER IF NOT EXISTS events_no_delete
BEFORE DELETE ON events BEGIN
  SELECT RAISE(ABORT, 'events are append-only');
END;
`;

function createDatabase(filename = process.env.DB_PATH || 'stock-locator.sqlite') {
  const db = new Database(filename);
  db.pragma('journal_mode = WAL');
  db.exec(schema);
  return db;
}

module.exports = { createDatabase };
