const express = require('express');
const { reconstructFloor, timelineForSlot } = require('../history');

function createHistoryRouter(db, auth, role) {
  const router = express.Router();
  const allowRead = [auth, role('admin', 'manager', 'viewer')];

  router.get('/floors/:id', ...allowRead, (req, res) => {
    const at = normalizeDate(req.query.at);
    if (!at) return res.status(400).json({ error: 'Provide a valid history date and time.' });
    const dayStart = req.query.dayStart === undefined ? null : normalizeDate(req.query.dayStart);
    if (req.query.dayStart !== undefined && !dayStart) {
      return res.status(400).json({ error: 'Provide a valid local day start.' });
    }
    const result = reconstructFloor(db, Number(req.params.id), at, dayStart);
    if (!result.floor) return res.status(404).json({ error: 'No floor layout was recorded at that time.' });
    res.json(result);
  });

  router.get('/timeline', ...allowRead, (req, res) => {
    const levelId = Number(req.query.level_id);
    const columnId = Number(req.query.column_id);
    if (!Number.isInteger(levelId) || levelId < 1 || !Number.isInteger(columnId) || columnId < 1) {
      return res.status(400).json({ error: 'A valid level and column are required.' });
    }
    const at = normalizeDate(req.query.at || new Date().toISOString());
    if (!at) return res.status(400).json({ error: 'Provide a valid history date and time.' });
    if (req.query.dayStart !== undefined && !normalizeDate(req.query.dayStart)) {
      return res.status(400).json({ error: 'Provide a valid local day start.' });
    }
    res.json({ events: timelineForSlot(db, levelId, columnId, at) });
  });
  return router;
}

function normalizeDate(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  if (/[T ]\d{2}:\d{2}/.test(value) && !/(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) return null;
  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? null : new Date(timestamp).toISOString();
}

module.exports = { createHistoryRouter, normalizeDate };
