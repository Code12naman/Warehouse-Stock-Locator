function writeEvent(db, { userId, action, entity, entityId, locationCode = null, before = null, after = null, at = new Date().toISOString() }) {
  db.prepare(`
    INSERT INTO events (at, user_id, action, entity, entity_id, location_code, before_json, after_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(at, userId || null, action, entity, String(entityId), locationCode, json(before), json(after));
}

function json(value) {
  return value == null ? null : JSON.stringify(value);
}

module.exports = { writeEvent };
