import test from 'node:test';
import assert from 'node:assert/strict';
import {pool} from '../src/infrastructure/database/pool.js';
import {installListingItemRoutes} from '../src/routes/listing-item-routes.js';

function response() {
  return {code: 200, set() { return this; }, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; }};
}

function installRoutes(t) {
  t.mock.method(pool, 'query', async () => ({rows: []}));
  const routes = new Map();
  const register = (path, ...handlers) => routes.set(path, handlers.at(-1));
  installListingItemRoutes({get: register, post: register});
  return async (section) => {
    const res = response();
    await routes.get(`/api/listing/by-public-id/:publicId/${section}`)({ip: '203.0.113.7', params: {publicId: '1'}, query: {}}, res);
    return res.code;
  };
}

test('history and duplicates requested together by one client both reach the database', async (t) => {
  const call = installRoutes(t);
  // 404 is this stub's "no such listing"; a throttled request would be 429.
  assert.deepEqual(await Promise.all([call('history'), call('duplicates'), call('history')]), [404, 404, 404]);
});

test('opening the contact tab twice in a row is not throttled', async (t) => {
  const call = installRoutes(t);
  assert.deepEqual(await Promise.all([call('contact-listings'), call('contact-listings')]), [200, 200]);
});
