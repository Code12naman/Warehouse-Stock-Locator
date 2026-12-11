function normalizeText(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function tokenize(value) {
  return normalizeText(value).match(/[a-z0-9]+/g) || [];
}

function damerauLevenshtein(left, right) {
  const rows = left.length + 1;
  const columns = right.length + 1;
  const distance = Array.from({ length: rows }, () => new Array(columns).fill(0));
  for (let i = 0; i < rows; i += 1) distance[i][0] = i;
  for (let j = 0; j < columns; j += 1) distance[0][j] = j;

  for (let i = 1; i < rows; i += 1) {
    for (let j = 1; j < columns; j += 1) {
      const substitution = distance[i - 1][j - 1] + (left[i - 1] === right[j - 1] ? 0 : 1);
      distance[i][j] = Math.min(
        distance[i - 1][j] + 1,
        distance[i][j - 1] + 1,
        substitution
      );
      if (i > 1 && j > 1 && left[i - 1] === right[j - 2] && left[i - 2] === right[j - 1]) {
        distance[i][j] = Math.min(distance[i][j], distance[i - 2][j - 2] + 1);
      }
    }
  }
  return distance[left.length][right.length];
}

function tokenScore(queryToken, candidateToken) {
  if (queryToken === candidateToken) return 0;
  if (candidateToken.startsWith(queryToken)) return 0.25 + (candidateToken.length - queryToken.length) / 100;
  const allowed = queryToken.length >= 6 ? 2 : queryToken.length >= 4 ? 1 : 0;
  const distance = damerauLevenshtein(queryToken, candidateToken);
  return distance <= allowed ? 1 + distance + Math.abs(queryToken.length - candidateToken.length) / 100 : Infinity;
}

function scoreQuery(query, fields) {
  const queryTokens = tokenize(query);
  if (!queryTokens.length) return null;
  const candidateTokens = fields.flatMap(tokenize);
  let score = 0;
  for (const token of queryTokens) {
    let best = Infinity;
    for (const candidate of candidateTokens) best = Math.min(best, tokenScore(token, candidate));
    if (!Number.isFinite(best)) return null;
    score += best;
  }
  return score;
}

function searchBoxes(boxes, query, limit = 100) {
  const grouped = new Map();
  for (const box of boxes) {
    const key = [normalizeText(box.item_name), normalizeText(box.size), normalizeText(box.color)].join('\u0000');
    let result = grouped.get(key);
    if (!result) {
      result = {
        item_name: box.item_name,
        size: box.size,
        color: box.color,
        quantity: 0,
        locations: [],
        score: Infinity
      };
      grouped.set(key, result);
    }
    const score = scoreQuery(query, [box.item_name, box.size, box.color, box.box_code]);
    if (score !== null) {
      result.score = Math.min(result.score, score);
      result.quantity += box.quantity;
      result.locations.push({
        box_id: box.id,
        box_code: box.box_code,
        quantity: box.quantity,
        location_code: box.location_code,
        building_id: box.building_id,
        floor_id: box.floor_id,
        rack_id: box.rack_id,
        level_id: box.slot_level_id,
        column_id: box.slot_column_id
      });
    }
  }
  return [...grouped.values()]
    .filter((result) => Number.isFinite(result.score))
    .sort((left, right) => left.score - right.score || left.item_name.localeCompare(right.item_name))
    .slice(0, limit)
    .map(({ score, ...result }, index) => ({ ...result, result_number: index + 1 }));
}

module.exports = { damerauLevenshtein, normalizeText, scoreQuery, searchBoxes, tokenize };
