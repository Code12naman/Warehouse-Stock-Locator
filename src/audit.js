function writeEvent(db, { userId, action, entity, entityId, locationCode = null, before = null, after = null, at = new Date().toISOString() }) {
  db.prepare(`
    INSERT INTO events (
      at, user_id, action, entity, entity_id, location_code, before_json, after_json,
      slot_level_id, slot_column_id, prev_slot_level_id, prev_slot_column_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    at, userId || null, action, entity, String(entityId), locationCode, json(before), json(after),
    entity === 'box' ? after?.slot_level_id ?? null : null,
    entity === 'box' ? after?.slot_column_id ?? null : null,
    entity === 'box' ? before?.slot_level_id ?? null : null,
    entity === 'box' ? before?.slot_column_id ?? null : null
  );
}

function json(value) {
  return value == null ? null : JSON.stringify(value);
}

module.exports = { writeEvent };
