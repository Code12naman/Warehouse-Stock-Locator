const { test } = require('node:test');
const assert = require('node:assert/strict');
const { damerauLevenshtein, scoreQuery, searchBoxes } = require('../src/search');

const stock = [
  {
    id: 1, box_code: 'BX-0010', item_name: 'Brake lever', size: 'standard',
    color: 'black', quantity: 3, location_code: 'B1 · F1 · R1-C1-A'
  },
  {
    id: 2, box_code: 'BX-0011', item_name: 'Brake lever', size: 'standard',
    color: 'black', quantity: 2, location_code: 'B1 · F1 · R2-C1-A'
  },
  {
    id: 3, box_code: 'BX-0012', item_name: 'Tyre', size: '17 x 3.50',
    color: 'black', quantity: 4, location_code: 'B1 · F1 · R3-C1-A'
  }
];

test('Damerau-Levenshtein distance recognizes adjacent transpositions', () => {
  assert.equal(damerauLevenshtein('tyer', 'tyre'), 1);
});

test('fuzzy search accepts the requested typo and phrase examples', () => {
  assert.equal(searchBoxes(stock, 'tyer')[0].item_name, 'Tyre');
  assert.equal(searchBoxes(stock, 'brak lever')[0].item_name, 'Brake lever');
  assert.ok(scoreQuery('brak lever', ['Brake lever']) < 1);
});

test('grouped results combine quantities and locations for the same part variant', () => {
  const [result] = searchBoxes(stock, 'brake lever');
  assert.equal(result.quantity, 5);
  assert.equal(result.locations.length, 2);
  assert.equal(result.result_number, 1);
});

test('unrelated words do not produce a fuzzy match', () => {
  assert.deepEqual(searchBoxes(stock, 'sprocket'), []);
});
