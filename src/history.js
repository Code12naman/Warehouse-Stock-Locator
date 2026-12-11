const { formatLocation } = require('./location');

function reconstructFloor(db, floorId, at) {
  const state = {
    buildings: new Map(),
    floors: new Map(),
    racks: new Map(),
    levels: new Map(),
    columns: new Map(),
    boxes: new Map()
  };
  const changedSlots = new Set();
  const events = db.prepare('SELECT * FROM events WHERE at <= ? ORDER BY at, id').all(at);
  for (const event of events) {
    const before = parse(event.before_json);
    const after = parse(event.after_json);
    if (event.entity === 'box') {
      if (event.action === 'clear' || event.action === 'delete') state.boxes.delete(String(event.entity_id));
      else if (after) state.boxes.set(String(event.entity_id), after);
      if (event.at.slice(0, 10) === at.slice(0, 10)) {
        for (const box of [before, after]) {
          if (box && slotIsOnFloor(state, box, floorId)) {
            changedSlots.add(`${box.slot_level_id}-${box.slot_column_id}`);
          }
        }
      }
      continue;
    }
    const collection = `${event.entity}s`;
    if (!state[collection]) continue;
    const key = String(event.entity_id);
    if (event.action === 'delete') state[collection].delete(key);
    else if (after) state[collection].set(key, after);
  }

  const floor = state.floors.get(String(floorId));
  if (!floor) return { floor: null, changedSlots: [] };
  const building = state.buildings.get(String(floor.building_id));
  if (!building) return { floor: null, changedSlots: [] };
  const racks = [...state.racks.values()]
    .filter((rack) => Number(rack.floor_id) === Number(floorId))
    .sort((left, right) => left.position - right.position)
    .map((rack) => ({
      ...rack,
      levels: [...state.levels.values()].filter((level) => Number(level.rack_id) === Number(rack.id)).sort((a, b) => a.idx - b.idx),
      columns: [...state.columns.values()].filter((column) => Number(column.rack_id) === Number(rack.id)).sort((a, b) => a.idx - b.idx),
      boxes: [...state.boxes.values()].filter((box) => {
        const level = state.levels.get(String(box.slot_level_id));
        return level && Number(level.rack_id) === Number(rack.id);
      }).map((box) => ({
        ...box,
        level_id: box.slot_level_id,
        column_id: box.slot_column_id
      }))
    }));
  return {
    floor: { id: floor.id, name: floor.name, code: floor.code, building_id: floor.building_id, building_code: building.code, racks },
    changedSlots: [...changedSlots]
  };
}

function slotIsOnFloor(state, box, floorId) {
  const level = state.levels.get(String(box.slot_level_id));
  const rack = level && state.racks.get(String(level.rack_id));
  return rack && Number(rack.floor_id) === Number(floorId);
}

function timelineForSlot(db, levelId, columnId, at = new Date().toISOString()) {
  return db.prepare(`
    SELECT e.*, u.username
    FROM events e LEFT JOIN users u ON u.id = e.user_id
    WHERE e.entity = 'box' AND e.at <= ? ORDER BY e.at DESC, e.id DESC
  `).all(at)
    .filter((event) => {
      const before = parse(event.before_json);
      const after = parse(event.after_json);
      return [before, after].some((box) =>
        box && Number(box.slot_level_id) === Number(levelId) && Number(box.slot_column_id) === Number(columnId));
    })
    .map((event) => ({
      id: event.id,
      at: event.at,
      username: event.username,
      action: event.action,
      location_code: event.location_code,
      before: parse(event.before_json),
      after: parse(event.after_json)
    }));
}

function parse(value) {
  return value == null ? null : JSON.parse(value);
}

module.exports = { reconstructFloor, timelineForSlot };
