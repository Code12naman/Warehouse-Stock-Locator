const express = require('express');
const { writeEvent } = require('../audit');
const { formatLocation, locationForSlot } = require('../location');

function createBoxesRouter(db, auth, role) {
  const router = express.Router();

  router.get('/', auth, role('admin', 'manager', 'viewer'), (req, res) => {
    const boxes = db.prepare(`
      SELECT bx.*, l.rack_id, c.idx AS column_idx, l.idx AS level_idx,
        b.code AS building_code, f.code AS floor_code, r.code AS rack_code,
        c.rack_id AS column_rack_id
      FROM boxes bx JOIN levels l ON l.id = bx.slot_level_id
      JOIN racks r ON r.id = l.rack_id JOIN floors f ON f.id = r.floor_id
      JOIN buildings b ON b.id = f.building_id
      JOIN columns c ON c.id = bx.slot_column_id
      ORDER BY bx.item_name, bx.id
    `).all().map(({ building_code, floor_code, rack_code, column_rack_id, ...box }) => ({
      ...box,
      location_code: column_rack_id === box.rack_id
        ? formatLocation({ building_code, floor_code, rack_code, column_idx: box.column_idx, level_idx: box.level_idx })
        : null
    }));
    res.json({ boxes });
  });

  router.post('/', auth, role('admin', 'manager'), (req, res) => {
    const invalid = validateBox(req.body);
    if (invalid) return res.status(400).json({ error: invalid });
    const { slotLevelId, slotColumnId, itemName, size, color, quantity } = normalizeBox(req.body);
    const slot = locationForSlot(db, slotLevelId, slotColumnId);
    if (!slot) return res.status(400).json({ error: 'Choose a level and column in the same rack.' });
    if (db.prepare('SELECT 1 FROM boxes WHERE slot_level_id = ? AND slot_column_id = ?').get(slotLevelId, slotColumnId)) {
      return res.status(409).json({ error: 'That slot already contains a box.' });
    }
    const create = db.transaction(() => {
      const boxCode = req.body.box_code ? String(req.body.box_code).trim() : `BX-${String(db.prepare('SELECT COALESCE(MAX(id), 0) + 1 AS next FROM boxes').get().next).padStart(4, '0')}`;
      const now = new Date().toISOString();
      const result = db.prepare(`
        INSERT INTO boxes (box_code, slot_level_id, slot_column_id, item_name, size, color, quantity, updated_by, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(boxCode, slotLevelId, slotColumnId, itemName, size, color, quantity, req.user.user_id, now);
      const box = db.prepare('SELECT * FROM boxes WHERE id = ?').get(result.lastInsertRowid);
      writeEvent(db, { userId: req.user.user_id, action: 'create', entity: 'box', entityId: box.id, locationCode: formatLocation(slot), after: box, at: now });
      return box;
    });
    return writeResponse(res, create, (box) => ({ box, warnings: duplicateWarnings(db, box) }), 201);
  });

  router.patch('/:id', auth, role('admin', 'manager'), (req, res) => {
    const before = db.prepare('SELECT * FROM boxes WHERE id = ?').get(req.params.id);
    if (!before) return res.status(404).json({ error: 'Box not found.' });
    const input = {
      slot_level_id: req.body?.slot_level_id ?? before.slot_level_id,
      slot_column_id: req.body?.slot_column_id ?? before.slot_column_id,
      item_name: req.body?.item_name ?? before.item_name,
      size: req.body?.size ?? before.size,
      color: req.body?.color ?? before.color,
      quantity: req.body?.quantity ?? before.quantity,
      box_code: String(req.body?.box_code ?? before.box_code).trim()
    };
    const invalid = validateBox(input);
    if (invalid) return res.status(400).json({ error: invalid });
    const values = normalizeBox(input);
    const slot = locationForSlot(db, values.slotLevelId, values.slotColumnId);
    if (!slot) return res.status(400).json({ error: 'Choose a level and column in the same rack.' });
    const occupied = db.prepare(`
      SELECT id FROM boxes WHERE slot_level_id = ? AND slot_column_id = ? AND id != ?
    `).get(values.slotLevelId, values.slotColumnId, before.id);
    if (occupied) return res.status(409).json({ error: 'That slot already contains a box.' });
    const oldSlot = locationForSlot(db, before.slot_level_id, before.slot_column_id);
    const update = db.transaction(() => {
      const now = new Date().toISOString();
      db.prepare(`
        UPDATE boxes SET box_code = ?, slot_level_id = ?, slot_column_id = ?, item_name = ?,
          size = ?, color = ?, quantity = ?, updated_by = ?, updated_at = ? WHERE id = ?
      `).run(input.box_code, values.slotLevelId, values.slotColumnId, values.itemName, values.size, values.color, values.quantity, req.user.user_id, now, before.id);
      const after = db.prepare('SELECT * FROM boxes WHERE id = ?').get(before.id);
      writeEvent(db, {
        userId: req.user.user_id, action: 'update', entity: 'box', entityId: before.id,
        locationCode: formatLocation(slot), before: { ...before, location_code: formatLocation(oldSlot) },
        after: { ...after, location_code: formatLocation(slot) }, at: now
      });
      return after;
    });
    return writeResponse(res, update, (box) => ({ box, warnings: duplicateWarnings(db, box) }));
  });

  router.delete('/:id', auth, role('admin', 'manager'), (req, res) => {
    const before = db.prepare('SELECT * FROM boxes WHERE id = ?').get(req.params.id);
    if (!before) return res.status(404).json({ error: 'Box not found.' });
    const slot = locationForSlot(db, before.slot_level_id, before.slot_column_id);
    const remove = db.transaction(() => {
      db.prepare('DELETE FROM boxes WHERE id = ?').run(before.id);
      writeEvent(db, { userId: req.user.user_id, action: 'clear', entity: 'box', entityId: before.id, locationCode: formatLocation(slot), before });
      return { ok: true };
    });
    return writeResponse(res, remove);
  });

  return router;
}

function validateBox(body) {
  if (!body || !Number.isInteger(Number(body.slot_level_id ?? body.slotLevelId)) || Number(body.slot_level_id ?? body.slotLevelId) < 1 ||
    !Number.isInteger(Number(body.slot_column_id ?? body.slotColumnId)) || Number(body.slot_column_id ?? body.slotColumnId) < 1) {
    return 'Choose a valid level and column.';
  }
  if (typeof (body.item_name ?? body.itemName) !== 'string' || !(body.item_name ?? body.itemName).trim()) return 'Item name is required.';
  if ((typeof body.quantity !== 'number' && (typeof body.quantity !== 'string' || !body.quantity.trim())) ||
    !Number.isInteger(Number(body.quantity)) || Number(body.quantity) < 0) return 'Quantity must be a non-negative whole number.';
  if (body.box_code !== undefined && (typeof body.box_code !== 'string' || !body.box_code.trim())) return 'Box code cannot be empty.';
  if (String(body.item_name ?? body.itemName).trim().length > 120 || String(body.size || '').trim().length > 50 ||
    String(body.color || '').trim().length > 50 || (body.box_code !== undefined && body.box_code.trim().length > 32)) {
    return 'Item name, size, color, or box code exceeds its allowed length.';
  }
  return null;
}

function normalizeBox(body) {
  return {
    slotLevelId: Number(body.slot_level_id ?? body.slotLevelId),
    slotColumnId: Number(body.slot_column_id ?? body.slotColumnId),
    itemName: String(body.item_name ?? body.itemName).trim(),
    size: String(body.size || '').trim(),
    color: String(body.color || '').trim(),
    quantity: Number(body.quantity)
  };
}

function duplicateWarnings(db, box) {
  return db.prepare(`
    SELECT bx.id, bx.box_code, bx.quantity, b.code AS building_code, f.code AS floor_code,
      r.code AS rack_code, c.idx AS column_idx, l.idx AS level_idx
    FROM boxes bx JOIN levels l ON l.id = bx.slot_level_id
    JOIN columns c ON c.id = bx.slot_column_id JOIN racks r ON r.id = l.rack_id
    JOIN floors f ON f.id = r.floor_id JOIN buildings b ON b.id = f.building_id
    WHERE lower(bx.item_name) = lower(?) AND lower(bx.size) = lower(?) AND lower(bx.color) = lower(?)
      AND bx.id != ? ORDER BY bx.id
  `).all(box.item_name, box.size, box.color, box.id)
    .map((row) => ({ ...row, location_code: formatLocation(row) }));
}

function writeResponse(res, operation, map = (value) => value, status = 200) {
  try {
    return res.status(status).json(map(operation()));
  } catch (error) {
    if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') return res.status(409).json({ error: 'That box code is already in use.' });
    if (error.code === 'SQLITE_CONSTRAINT_CHECK') return res.status(400).json({ error: 'Quantity must be a non-negative whole number.' });
    throw error;
  }
}

module.exports = { createBoxesRouter, duplicateWarnings, validateBox };
