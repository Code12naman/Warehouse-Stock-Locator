const express = require('express');
const { writeEvent } = require('../audit');
const { formatLocation, locationForSlot } = require('../location');

function createLayoutRouter(db, auth, role) {
  const router = express.Router();
  const manage = [auth, role('admin', 'manager')];

  router.get('/', auth, role('admin', 'manager', 'viewer'), (req, res) => {
    const buildings = db.prepare(`
      SELECT b.id, b.name, b.code,
        (SELECT json_group_array(json_object(
          'id', f.id, 'name', f.name, 'code', f.code,
          'racks', (SELECT json_group_array(json_object(
            'id', r.id, 'code', r.code, 'position', r.position,
            'levels', (SELECT json_group_array(json_object('id', l.id, 'idx', l.idx)) FROM levels l WHERE l.rack_id = r.id ORDER BY l.idx),
            'columns', (SELECT json_group_array(json_object('id', c.id, 'idx', c.idx)) FROM columns c WHERE c.rack_id = r.id ORDER BY c.idx),
            'boxes', (SELECT json_group_array(json_object(
              'id', bx.id, 'box_code', bx.box_code, 'level_id', bx.slot_level_id,
              'column_id', bx.slot_column_id, 'item_name', bx.item_name, 'size', bx.size,
              'color', bx.color, 'quantity', bx.quantity, 'updated_at', bx.updated_at,
              'updated_by', (SELECT u.username FROM users u WHERE u.id = bx.updated_by)
            )) FROM boxes bx JOIN levels bl ON bl.id = bx.slot_level_id
              WHERE bl.rack_id = r.id)
          )) FROM racks r WHERE r.floor_id = f.id)
        )) FROM floors f WHERE f.building_id = b.id)
      AS floors FROM buildings b ORDER BY b.id
    `).all();
    res.json({ buildings: buildings.map((building) => ({ ...building, floors: JSON.parse(building.floors || '[]') })) });
  });

  router.post('/buildings', ...manage, (req, res) => {
    const values = named(req.body);
    if (!validNamed(values) || !values.name || !values.code) return res.status(400).json({ error: 'Building name and code must be valid.' });
    const create = db.transaction(() => {
      const result = db.prepare('INSERT INTO buildings (name, code) VALUES (?, ?)').run(values.name, values.code);
      const building = { id: Number(result.lastInsertRowid), ...values };
      writeEvent(db, { userId: req.user.user_id, action: 'create', entity: 'building', entityId: building.id, after: building });
      return building;
    });
    return runWrite(res, create, 201);
  });

  router.patch('/buildings/:id', ...manage, (req, res) => updateNamed(db, req, res, 'buildings', 'building'));
  router.delete('/buildings/:id', ...manage, (req, res) => {
    const building = db.prepare('SELECT * FROM buildings WHERE id = ?').get(req.params.id);
    if (!building) return res.status(404).json({ error: 'Building not found.' });
    const occupied = db.prepare(`
      SELECT 1 FROM boxes bx JOIN levels l ON l.id = bx.slot_level_id
      JOIN racks r ON r.id = l.rack_id JOIN floors f ON f.id = r.floor_id
      WHERE f.building_id = ? LIMIT 1
    `).get(building.id);
    if (occupied) return conflict(res, 'Cannot delete a building while it contains boxes.');
    return deleteLocationTree(db, req, res, 'building', building);
  });

  router.post('/buildings/:buildingId/floors', ...manage, (req, res) => {
    const values = named(req.body);
    if (!validNamed(values) || !values.name || !values.code) return res.status(400).json({ error: 'Floor name and code must be valid.' });
    if (!db.prepare('SELECT 1 FROM buildings WHERE id = ?').get(req.params.buildingId)) return res.status(404).json({ error: 'Building not found.' });
    const create = db.transaction(() => {
      const result = db.prepare('INSERT INTO floors (building_id, name, code) VALUES (?, ?, ?)')
        .run(req.params.buildingId, values.name, values.code);
      const floor = { id: Number(result.lastInsertRowid), building_id: Number(req.params.buildingId), ...values };
      writeEvent(db, { userId: req.user.user_id, action: 'create', entity: 'floor', entityId: floor.id, after: floor });
      return floor;
    });
    return runWrite(res, create, 201);
  });

  router.patch('/floors/:id', ...manage, (req, res) => updateNamed(db, req, res, 'floors', 'floor'));
  router.delete('/floors/:id', ...manage, (req, res) => {
    const floor = db.prepare('SELECT * FROM floors WHERE id = ?').get(req.params.id);
    if (!floor) return res.status(404).json({ error: 'Floor not found.' });
    if (db.prepare(`
      SELECT 1 FROM boxes bx JOIN levels l ON l.id = bx.slot_level_id
      JOIN racks r ON r.id = l.rack_id WHERE r.floor_id = ? LIMIT 1
    `).get(floor.id)) return conflict(res, 'Cannot delete a floor while it contains boxes.');
    return deleteLocationTree(db, req, res, 'floor', floor);
  });

  router.post('/floors/:floorId/racks', ...manage, (req, res) => {
    const { code, position } = req.body || {};
    const normalizedCode = normalizeCode(code);
    if (!validCode(normalizedCode)) return res.status(400).json({ error: 'Rack code is invalid.' });
    if (!db.prepare('SELECT 1 FROM floors WHERE id = ?').get(req.params.floorId)) return res.status(404).json({ error: 'Floor not found.' });
    const rackPosition = Number.isInteger(position) && position > 0
      ? position
      : (db.prepare('SELECT COALESCE(MAX(position), 0) + 1 AS next FROM racks WHERE floor_id = ?').get(req.params.floorId).next);
    const create = db.transaction(() => {
      const result = db.prepare('INSERT INTO racks (floor_id, code, position) VALUES (?, ?, ?)')
        .run(req.params.floorId, normalizedCode, rackPosition);
      const rack = { id: Number(result.lastInsertRowid), floor_id: Number(req.params.floorId), code: normalizedCode, position: rackPosition };
      writeEvent(db, { userId: req.user.user_id, action: 'create', entity: 'rack', entityId: rack.id, after: rack });
      return rack;
    });
    return runWrite(res, create, 201);
  });

  router.patch('/racks/:id', ...manage, (req, res) => {
    const rack = db.prepare('SELECT * FROM racks WHERE id = ?').get(req.params.id);
    if (!rack) return res.status(404).json({ error: 'Rack not found.' });
    const code = req.body && req.body.code;
    const normalizedCode = normalizeCode(code);
    if (!validCode(normalizedCode)) return res.status(400).json({ error: 'Rack code is invalid.' });
    const update = db.transaction(() => {
      db.prepare('UPDATE racks SET code = ? WHERE id = ?').run(normalizedCode, rack.id);
      writeEvent(db, { userId: req.user.user_id, action: 'rename', entity: 'rack', entityId: rack.id, before: rack, after: { ...rack, code: normalizedCode } });
      return { ...rack, code: normalizedCode };
    });
    return runWrite(res, update);
  });

  router.delete('/racks/:id', ...manage, (req, res) => {
    const rack = db.prepare('SELECT * FROM racks WHERE id = ?').get(req.params.id);
    if (!rack) return res.status(404).json({ error: 'Rack not found.' });
    if (db.prepare(`
      SELECT 1 FROM boxes bx JOIN levels l ON l.id = bx.slot_level_id WHERE l.rack_id = ? LIMIT 1
    `).get(rack.id)) return conflict(res, 'Cannot delete a rack while it contains boxes.');
    return deleteLocationTree(db, req, res, 'rack', rack);
  });

  router.post('/racks/:rackId/levels', ...manage, (req, res) => addIndex(db, req, res, 'levels', 'level'));
  router.post('/racks/:rackId/columns', ...manage, (req, res) => addIndex(db, req, res, 'columns', 'column'));

  router.delete('/levels/:id', ...manage, (req, res) => {
    const level = db.prepare('SELECT * FROM levels WHERE id = ?').get(req.params.id);
    if (!level) return res.status(404).json({ error: 'Level not found.' });
    if (db.prepare('SELECT 1 FROM boxes WHERE slot_level_id = ? LIMIT 1').get(level.id)) {
      return conflict(res, 'Cannot delete a level while it contains a box.');
    }
    return deleteAndCompact(db, req, res, 'levels', level, 'level');
  });

  router.delete('/columns/:id', ...manage, (req, res) => {
    const column = db.prepare('SELECT * FROM columns WHERE id = ?').get(req.params.id);
    if (!column) return res.status(404).json({ error: 'Column not found.' });
    if (db.prepare('SELECT 1 FROM boxes WHERE slot_column_id = ? LIMIT 1').get(column.id)) {
      return conflict(res, 'Cannot delete a column while it contains a box.');
    }
    return deleteAndCompact(db, req, res, 'columns', column, 'column');
  });

  return router;
}

function addIndex(db, req, res, table, entity) {
  const rackId = Number(req.params.rackId);
  const rack = db.prepare('SELECT id FROM racks WHERE id = ?').get(rackId);
  if (!rack) return res.status(404).json({ error: 'Rack not found.' });
  const create = db.transaction(() => {
    const index = db.prepare(`SELECT COALESCE(MAX(idx), 0) + 1 AS next FROM ${table} WHERE rack_id = ?`).get(rackId).next;
    const result = db.prepare(`INSERT INTO ${table} (rack_id, idx) VALUES (?, ?)`).run(rackId, index);
    const record = { id: Number(result.lastInsertRowid), rack_id: rackId, idx: index };
    writeEvent(db, { userId: req.user.user_id, action: 'create', entity, entityId: record.id, after: record });
    return record;
  });
  return runWrite(res, create, 201);
}

function updateNamed(db, req, res, table, entity) {
  const before = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(req.params.id);
  if (!before) return res.status(404).json({ error: `${capitalize(entity)} not found.` });
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const values = named(body, true);
  if (!Object.keys(values).length || !validNamed(values)) return res.status(400).json({ error: 'Provide a valid name or code.' });
  const update = db.transaction(() => {
    const assignments = Object.keys(values).map((key) => `${key} = ?`).join(', ');
    db.prepare(`UPDATE ${table} SET ${assignments} WHERE id = ?`).run(...Object.values(values), before.id);
    const after = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(before.id);
    writeEvent(db, { userId: req.user.user_id, action: 'rename', entity, entityId: before.id, before, after });
    return after;
  });
  return runWrite(res, update);
}

function deleteAndCompact(db, req, res, table, target, entity) {
  const remove = db.transaction(() => {
    const at = new Date().toISOString();
    db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(target.id);
    writeEvent(db, { userId: req.user.user_id, action: 'delete', entity, entityId: target.id, before: target, at });
    const following = db.prepare(`SELECT * FROM ${table} WHERE rack_id = ? AND idx > ? ORDER BY idx`)
      .all(target.rack_id, target.idx);
    for (const current of following) {
      const boxColumn = entity === 'level' ? 'slot_level_id' : 'slot_column_id';
      const boxes = db.prepare(`SELECT * FROM boxes WHERE ${boxColumn} = ?`).all(current.id);
      const beforeCodes = new Map(boxes.map((box) => [
        box.id,
        formatLocation(locationForSlot(db, box.slot_level_id, box.slot_column_id))
      ]));
      const after = { ...current, idx: current.idx - 1 };
      db.prepare(`UPDATE ${table} SET idx = ? WHERE id = ?`).run(after.idx, current.id);
      writeEvent(db, { userId: req.user.user_id, action: 'renumber', entity, entityId: current.id, before: current, after, at });
      for (const box of boxes) {
        const afterCode = formatLocation(locationForSlot(db, box.slot_level_id, box.slot_column_id));
        writeEvent(db, {
          userId: req.user.user_id, action: 'relocate_label', entity: 'box', entityId: box.id,
          locationCode: afterCode,
          before: { ...box, location_code: beforeCodes.get(box.id) },
          after: { ...box, location_code: afterCode },
          at
        });
      }
    }
    return { ok: true };
  });
  return runWrite(res, remove);
}

function deleteLocationTree(db, req, res, kind, target) {
  const tree = { buildings: [], floors: [], racks: [], levels: [], columns: [] };
  if (kind === 'building') {
    tree.buildings = [target];
    tree.floors = db.prepare('SELECT * FROM floors WHERE building_id = ?').all(target.id);
  } else if (kind === 'floor') {
    tree.floors = [target];
  } else {
    tree.racks = [target];
  }
  if (kind !== 'rack') {
    const floorIds = tree.floors.map((floor) => floor.id);
    if (floorIds.length) {
      const placeholders = floorIds.map(() => '?').join(',');
      tree.racks = db.prepare(`SELECT * FROM racks WHERE floor_id IN (${placeholders})`).all(...floorIds);
    }
  }
  const rackIds = tree.racks.map((rack) => rack.id);
  if (rackIds.length) {
    const placeholders = rackIds.map(() => '?').join(',');
    tree.levels = db.prepare(`SELECT * FROM levels WHERE rack_id IN (${placeholders})`).all(...rackIds);
    tree.columns = db.prepare(`SELECT * FROM columns WHERE rack_id IN (${placeholders})`).all(...rackIds);
  }
  const remove = db.transaction(() => {
    const occupied = kind === 'rack'
      ? db.prepare('SELECT 1 FROM boxes bx JOIN levels l ON l.id = bx.slot_level_id WHERE l.rack_id = ? LIMIT 1').get(target.id)
      : kind === 'floor'
        ? db.prepare('SELECT 1 FROM boxes bx JOIN levels l ON l.id = bx.slot_level_id JOIN racks r ON r.id = l.rack_id WHERE r.floor_id = ? LIMIT 1').get(target.id)
        : db.prepare('SELECT 1 FROM boxes bx JOIN levels l ON l.id = bx.slot_level_id JOIN racks r ON r.id = l.rack_id JOIN floors f ON f.id = r.floor_id WHERE f.building_id = ? LIMIT 1').get(target.id);
    if (occupied) {
      const error = new Error(`Cannot delete a ${kind} while it contains boxes.`);
      error.status = 409;
      throw error;
    }
    for (const [table, records, entity] of [
      ['levels', tree.levels, 'level'], ['columns', tree.columns, 'column'],
      ['racks', tree.racks, 'rack'], ['floors', tree.floors, 'floor'],
      ['buildings', tree.buildings, 'building']
    ]) {
      for (const record of records) {
        db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(record.id);
        writeEvent(db, { userId: req.user.user_id, action: 'delete', entity, entityId: record.id, before: record });
      }
    }
    return { ok: true };
  });
  return runWrite(res, remove);
}

function runWrite(res, operation, status = 200) {
  try {
    return res.status(status).json(operation());
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') return res.status(409).json({ error: 'That code is already in use.' });
    if (error.code === 'SQLITE_CONSTRAINT_FOREIGNKEY') return res.status(409).json({ error: 'This location still contains dependent records.' });
    throw error;
  }
}

function named(body, partial = false) {
  const source = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const values = {};
  for (const key of ['name', 'code']) {
    if (partial && !Object.prototype.hasOwnProperty.call(source, key)) continue;
    values[key] = typeof source[key] === 'string'
      ? key === 'code' ? normalizeCode(source[key]) : source[key].trim()
      : null;
  }
  return values;
}
function normalizeCode(value) { return typeof value === 'string' ? value.trim().toUpperCase() : ''; }
function validCode(value) { return typeof value === 'string' && /^[A-Z0-9-]{1,12}$/.test(value); }
function validNamed(values) {
  return Object.entries(values).every(([key, value]) => {
    if (typeof value !== 'string') return false;
    return key === 'name'
      ? value.length >= 1 && value.length <= 60
      : validCode(value);
  });
}
function conflict(res, message) { return res.status(409).json({ error: message }); }
function capitalize(value) { return value[0].toUpperCase() + value.slice(1); }

module.exports = { createLayoutRouter };
