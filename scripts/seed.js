const { createDatabase } = require('../src/db');
const { writeEvent } = require('../src/audit');
const { formatLocation, locationForSlot } = require('../src/location');

function seed(db = createDatabase()) {
  const buildingExists = db.prepare('SELECT 1 FROM buildings WHERE code = ?').get('B1');
  if (buildingExists) throw new Error('B1 already exists. Seed only an empty warehouse layout.');

  const actorId = process.env.SEED_USER_ID ? Number(process.env.SEED_USER_ID) : null;
  if (actorId && !db.prepare('SELECT 1 FROM users WHERE id = ?').get(actorId)) {
    throw new Error('SEED_USER_ID must reference an existing user account.');
  }

  const parts = [
    { rack: 1, level: 1, column: 1, box: 'Brake lever', size: 'standard', color: 'black', quantity: 18 },
    { rack: 1, level: 2, column: 1, box: 'Brake lever', size: 'standard', color: 'silver', quantity: 9 },
    { rack: 2, level: 1, column: 1, box: 'Drive chain', size: '428', color: 'steel', quantity: 12 },
    { rack: 2, level: 2, column: 2, box: 'Drive chain', size: '520', color: 'steel', quantity: 7 },
    { rack: 3, level: 1, column: 1, box: 'Tyre', size: '17 x 3.50', color: 'black', quantity: 6 },
    { rack: 3, level: 2, column: 1, box: 'Tyre', size: '18 x 2.75', color: 'black', quantity: 4 },
    { rack: 4, level: 1, column: 2, box: 'Seat post', size: '27.2 mm', color: 'steel', quantity: 11 },
    { rack: 4, level: 2, column: 2, box: 'Seat post', size: '30.9 mm', color: 'steel', quantity: 5 },
    { rack: 5, level: 1, column: 1, box: 'Spark plug', size: 'CPR8EA-9', color: 'standard', quantity: 24 },
    { rack: 5, level: 2, column: 3, box: 'Oil filter', size: '15410-KYJ-901', color: 'standard', quantity: 8 }
  ];

  const insertSeed = db.transaction(() => {
    const now = new Date().toISOString();
    const buildingResult = db.prepare('INSERT INTO buildings (name, code) VALUES (?, ?)').run('Main Warehouse', 'B1');
    const building = { id: Number(buildingResult.lastInsertRowid), name: 'Main Warehouse', code: 'B1' };
    writeEvent(db, { userId: actorId, action: 'create', entity: 'building', entityId: building.id, after: building, at: now });
    const floorResult = db.prepare('INSERT INTO floors (building_id, name, code) VALUES (?, ?, ?)')
      .run(building.id, 'Ground Floor', 'F1');
    const floor = { id: Number(floorResult.lastInsertRowid), building_id: building.id, name: 'Ground Floor', code: 'F1' };
    writeEvent(db, { userId: actorId, action: 'create', entity: 'floor', entityId: floor.id, after: floor, at: now });

    const rackRows = [];
    for (let rackIndex = 1; rackIndex <= 5; rackIndex += 1) {
      const code = `R${rackIndex}`;
      const result = db.prepare('INSERT INTO racks (floor_id, code, position) VALUES (?, ?, ?)')
        .run(floor.id, code, rackIndex);
      const rack = { id: Number(result.lastInsertRowid), floor_id: floor.id, code, position: rackIndex };
      rackRows.push(rack);
      writeEvent(db, { userId: actorId, action: 'create', entity: 'rack', entityId: rack.id, after: rack, at: now });
      for (let index = 1; index <= 3; index += 1) {
        const levelResult = db.prepare('INSERT INTO levels (rack_id, idx) VALUES (?, ?)').run(rack.id, index);
        const columnResult = db.prepare('INSERT INTO columns (rack_id, idx) VALUES (?, ?)').run(rack.id, index);
        const level = { id: Number(levelResult.lastInsertRowid), rack_id: rack.id, idx: index };
        const column = { id: Number(columnResult.lastInsertRowid), rack_id: rack.id, idx: index };
        writeEvent(db, { userId: actorId, action: 'create', entity: 'level', entityId: level.id, after: level, at: now });
        writeEvent(db, { userId: actorId, action: 'create', entity: 'column', entityId: column.id, after: column, at: now });
      }
      db.prepare('INSERT INTO columns (rack_id, idx) VALUES (?, ?)').run(rack.id, 4);
      const lastColumn = db.prepare('SELECT * FROM columns WHERE rack_id = ? AND idx = 4').get(rack.id);
      writeEvent(db, { userId: actorId, action: 'create', entity: 'column', entityId: lastColumn.id, after: lastColumn, at: now });
    }

    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index];
      const rack = rackRows[part.rack - 1];
      const level = db.prepare('SELECT * FROM levels WHERE rack_id = ? AND idx = ?').get(rack.id, part.level);
      const column = db.prepare('SELECT * FROM columns WHERE rack_id = ? AND idx = ?').get(rack.id, part.column);
      const updatedAt = now;
      const boxCode = `B1-R${part.rack}-${String(index + 1).padStart(2, '0')}`;
      const result = db.prepare(`
        INSERT INTO boxes (box_code, slot_level_id, slot_column_id, item_name, size, color, quantity, updated_by, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(boxCode, level.id, column.id, part.box, part.size, part.color, part.quantity, actorId, updatedAt);
      const box = db.prepare('SELECT * FROM boxes WHERE id = ?').get(result.lastInsertRowid);
      writeEvent(db, {
        userId: actorId, action: 'create', entity: 'box', entityId: box.id,
        locationCode: formatLocation(locationForSlot(db, level.id, column.id)), after: box, at: updatedAt
      });
    }
    return { building: building.code, floor: floor.code, racks: rackRows.length, boxes: parts.length };
  });
  return insertSeed();
}

if (require.main === module) {
  const db = createDatabase();
  try {
    const summary = seed(db);
    process.stdout.write(`Seeded ${summary.building} · ${summary.floor}: ${summary.racks} racks, ${summary.boxes} boxes.\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  } finally {
    db.close();
  }
}

module.exports = { seed };
