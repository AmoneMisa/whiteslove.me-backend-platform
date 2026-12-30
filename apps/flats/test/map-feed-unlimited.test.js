import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import test from 'node:test';

import {pool} from '../src/infrastructure/database/pool.js';

// Isolate map transport from the encrypted geographic catalog and shared
// filter builder, which have their own integration tests. Exercise the real
// map query and mapper without requiring production catalog credentials.
const stubs = new Map([
  [new URL('../src/geo/search-filter-geometry.js', import.meta.url).href,
    'export function copyResolvedSearchGeometry(original, filters) { return filters; }'],
  [new URL('../src/support/postgres-search.js', import.meta.url).href, `
    export function buildSearchContext({filters, countries}) {
      if (filters.offset !== 0 || filters.cursor !== '' || filters.sort !== 'newest') {
        throw new Error('Map search must ignore card pagination');
      }
      return {params: [countries], from: 'FROM listings l', where: ['l.country = ANY($1)']};
    }
  `],
]);
const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (stubs.has(url)) return {format: 'module', source: stubs.get(url), shortCircuit: true};
    return nextLoad(url, context);
  },
});
let searchPostgresMapPoints;
let searchPostgresMapCards;
try {
  ({searchPostgresMapPoints, searchPostgresMapCards} = await import('../src/routes/map-feed.js'));
} finally {
  hooks.deregister();
}

test('map returns every located result beyond both former caps, ignoring card pagination', async (t) => {
  const pointCount = 10001;
  const rows = Array.from({length: pointCount}, (_, index) => ({
    db_id: index + 1,
    source_id: String(index),
    source: 'olx',
    country: 'UZ',
    lat_value: 41.3,
    lng_value: 69.2,
    residence_complex: index === 0 ? 'NRG Oybek' : null,
    total_count: pointCount + 5,
    point_count: pointCount,
  }));
  const query = t.mock.method(pool, 'query', async (sql, params) => {
    // Check the actual query sent to PostgreSQL as well as output mapping:
    // a row-mapping-only test would miss a database-side result cap.
    assert.doesNotMatch(sql, /\b(?:LIMIT|OFFSET|FETCH\s+FIRST)\b/iu);
    assert.match(sql, /visible\.lat_value BETWEEN -90 AND 90/u);
    assert.match(sql, /visible\.lng_value BETWEEN -180 AND 180/u);
    assert.match(sql, /SELECT DISTINCT ON \(dedupe_key\)/u);
    assert.deepEqual(params, [['UZ']]);
    return {rows};
  });

  const result = await searchPostgresMapPoints({
    filters: {limit: 60, offset: 120, sort: 'newest'},
    countries: ['UZ'],
  });

  assert.equal(query.mock.callCount(), 1);
  assert.equal(result.count, pointCount + 5);
  assert.equal(result.points.length, pointCount);
  assert.equal(new Set(result.points.map((point) => point.id)).size, pointCount);
  assert.equal(result.points.at(-1).id, '10000');
  assert.equal(result.points[0].residenceComplex, 'NRG Oybek');
  assert.equal(result.truncated, false);
  assert.equal(result.maxPoints, null);
});

test('a map with no located matches preserves the total without inventing pins', async (t) => {
  t.mock.method(pool, 'query', async () => ({
    rows: [{db_id: null, total_count: 5, point_count: 0}],
  }));
  const result = await searchPostgresMapPoints({filters: {}, countries: ['UZ']});
  assert.equal(result.count, 5);
  assert.deepEqual(result.points, []);
  assert.equal(result.truncated, false);
  assert.equal(result.maxPoints, null);
});

test('a compact map never opens the listing documents and sends marker fields only', async (t) => {
  t.mock.method(pool, 'query', async (sql) => {
    assert.doesNotMatch(sql, /payload|->/u);
    return {rows: [{
      db_id: 7, source_id: 'a', source: 'olx', country: 'uz', lat_value: 41.3, lng_value: 69.2, title: 'Flat',
      price: 300, currency: 'USD', district: 'Chilanzar', residence_complex: null, total_count: 1, point_count: 1,
    }]};
  });

  const {points, count} = await searchPostgresMapPoints({filters: {mapCompact: true}, countries: ['UZ']});
  assert.equal(count, 1);
  assert.deepEqual(points, [{
    id: 'a', source: 'olx', country: 'UZ', lat: 41.3, lng: 69.2, price: 300, currency: 'USD',
    publicId: 7, district: 'Chilanzar', residenceComplex: null,
  }]);
});

test('map cards read only the requested public listings', async (t) => {
  const query = t.mock.method(pool, 'query', async (sql, params) => {
    assert.match(sql, /payload\.active = TRUE/u);
    assert.match(sql, /payload\.source <> 'custom' OR EXISTS/u);
    assert.deepEqual(params, [[7, 9]]);
    return {rows: [{id: '7', title: 'Flat', photo: 'https://img/7.jpg'}, {id: '9', title: null, photo: null}]};
  });

  assert.deepEqual(await searchPostgresMapCards([7, 9]), [
    {publicId: 7, title: 'Flat', photo: 'https://img/7.jpg'},
    {publicId: 9, title: '', photo: null},
  ]);
  await searchPostgresMapCards([]);
  assert.equal(query.mock.callCount(), 1);
});
