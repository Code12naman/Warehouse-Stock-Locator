function locationForSlot(db, levelId, columnId) {
  return db.prepare(`
    SELECT b.code AS building_code, f.code AS floor_code, r.code AS rack_code,
      c.idx AS column_idx, l.idx AS level_idx, r.id AS rack_id
    FROM levels l
    JOIN racks r ON r.id = l.rack_id
    JOIN floors f ON f.id = r.floor_id
    JOIN buildings b ON b.id = f.building_id
    JOIN columns c ON c.id = ?
    WHERE l.id = ? AND c.rack_id = r.id
  `).get(columnId, levelId);
}

function formatLocation(slot) {
  return slot
    ? `${slot.building_code} · ${slot.floor_code} · ${slot.rack_code}-C${slot.column_idx}-${levelLetter(slot.level_idx)}`
    : null;
}

function levelLetter(index) {
  let value = index;
  let code = '';
  while (value > 0) {
    value -= 1;
    code = String.fromCharCode(65 + (value % 26)) + code;
    value = Math.floor(value / 26);
  }
  return code || 'A';
}

module.exports = { formatLocation, levelLetter, locationForSlot };
