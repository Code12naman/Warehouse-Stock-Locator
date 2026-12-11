const express = require('express');
const { formatLocation, locationForSlot } = require('../location');
const { searchBoxes } = require('../search');

function createSearchRouter(db, auth, role) {
  const router = express.Router();
  router.get('/', auth, role('admin', 'manager', 'viewer'), (req, res) => {
    const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (query.length < 2) return res.json({ query, results: [] });
    const parsedLimit = Number(req.query.limit);
    const limit = Number.isInteger(parsedLimit) ? Math.min(Math.max(parsedLimit, 1), 100) : 50;
    const boxes = db.prepare(`
      SELECT bx.*, l.rack_id, r.floor_id, f.building_id
      FROM boxes bx JOIN levels l ON l.id = bx.slot_level_id
      JOIN racks r ON r.id = l.rack_id JOIN floors f ON f.id = r.floor_id
      ORDER BY bx.id
    `).all().map((box) => ({
      ...box,
      location_code: formatLocation(locationForSlot(db, box.slot_level_id, box.slot_column_id))
    }));
    res.json({ query, results: searchBoxes(boxes, query, limit) });
  });
  return router;
}

module.exports = { createSearchRouter };
