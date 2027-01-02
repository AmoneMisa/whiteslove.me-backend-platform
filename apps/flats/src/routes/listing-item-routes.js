import {COUNTRIES, COUNTRY_CODES} from '../geo/countries.js';
import {
  readFreshActiveListing,
  recordListingAvailability,
  verifyListingAvailability,
} from '../availability/availability.js';
import {fetchOlxOffer} from '../scrapers/olx.js';
import {validateCustomSource} from '../sources/custom-source-queue.js';
import {checkBudget, checkRate} from '../support/request-rate-limit.js';
import {pool} from '../infrastructure/database/pool.js';
import {readListingActivity, readListingDuplicates} from '../infrastructure/database/listingActivityRepository.js';
import {findContactListings, getOwner, isOwnerKey, listOwners, loadStoredListingLinesWithRegistry, parseOwnerCursor} from '../infrastructure/database/listingLineRepository.js';
import {attachContactActions, attachListingLines} from '../listing/listing-contact-actions.js';
import {
  mergeStoredFreshListing,
  preparePublicListing,
} from './listing-public.js';

async function readStoredListing({source, country, id}) {
  const result = await pool.query(`
    SELECT id, source, country, source_id, data
    FROM listings
    WHERE source = $1 AND country = $2 AND source_id = $3
    LIMIT 1
  `, [source, country, id]);
  const row = result.rows[0];
  if (!row) return null;
  return {
    ...(row.data || {}),
    id: String(row.source_id || row.data?.id || id),
    source: row.source,
    country: row.country,
    publicId: Number(row.id),
  };
}

export function installListingItemRoutes(app) {
  for (const [path, read] of [['history', readListingActivity], ['duplicates', readListingDuplicates]]) {
    app.get(`/api/listing/by-public-id/:publicId/${path}`, async (req, res) => {
      // The popup asks for both sections at once, so each has its own budget and
      // a burst is allowed: a minimum gap between requests always failed one.
      if (!checkBudget(req, res, `listingActivity:${path}`, 120, 60_000)) return;
      const publicId = Number(req.params.publicId);
      if (!Number.isSafeInteger(publicId) || publicId <= 0) return res.status(400).json({error: 'Invalid public id'});
      if (req.query.before != null && !/^\d{1,19}$/u.test(String(req.query.before))) return res.status(400).json({error: 'Invalid cursor'});
      try {
        const result = path === 'history' ? await read(publicId, {before: req.query.before}) : await read(publicId);
        if (!result) return res.status(404).json({error: 'Listing not found'});
        res.set('Cache-Control', 'public, max-age=30');
        return res.json(result);
      } catch (error) {
        console.warn(`[listing-${path}] failed: ${error?.code ?? 'error'}`);
        return res.status(502).json({error: 'Listing activity unavailable'});
      }
    });
  }
  // The listings.id BIGSERIAL is stamped onto every row's data->>'publicId' by
  // the listings_sync_public_id trigger (migration 018), so it is a stable,
  // source-independent way to look an advert back up from a short shared link
  // without needing its source/country/source_id triple.
  app.get('/api/listing/by-public-id/:publicId', async (req, res) => {
    const publicId = Number(req.params.publicId);
    if (!Number.isInteger(publicId) || publicId <= 0) {
      return res.status(400).json({error: 'Invalid public id'});
    }

    try {
      // The contact line rides along in the same round trip: every query here
      // waits for one of the API's pool connections, so a popup should not
      // pay for two where one does.
      const result = await pool.query(`
        SELECT l.id, l.source, l.country, l.source_id, l.data,
          ll.line AS listing_line, ll.other_properties AS listing_line_other_properties
        FROM listings l
        LEFT JOIN platform.listing_lines ll ON ll.listing_id = l.id
        WHERE l.id = $1 AND l.active = TRUE
        LIMIT 1
      `, [publicId]);

      const row = result.rows[0];
      if (!row) return res.status(404).json({error: 'Listing not found'});

      let listing = {
        ...(row.data || {}),
        id: String(row.source_id || row.data?.id || ''),
        source: row.source,
        country: row.country,
        publicId: Number(row.id),
      };
      listing = await preparePublicListing(listing, COUNTRIES[row.country], {
        storedLine: row.listing_line
          ? {line: row.listing_line, otherProperties: Number(row.listing_line_other_properties) || 0}
          : null,
      });

      return res.json({
        listing,
        source: row.source,
        country: row.country,
        sourceId: row.source_id,
      });
    } catch (err) {
      return res.status(502).json({error: err.message});
    }
  });

  // The same contact's other listings, one per property, for the popup's
  // "other listings from this contact" tab.
  app.get('/api/listing/by-public-id/:publicId/contact-listings', async (req, res) => {
    if (!checkBudget(req, res, 'contactListings', 120, 60_000)) return;
    const publicId = Number(req.params.publicId);
    if (!Number.isInteger(publicId) || publicId <= 0) {
      return res.status(400).json({error: 'Invalid public id'});
    }
    try {
      const listings = await findContactListings(publicId, {limit: req.query.limit});
      if (listings === null) return res.status(400).json({error: 'Invalid public id'});
      const withActions = listings.map(attachContactActions);
      return res.json({
        listings: await attachListingLines(withActions, {loadLines: loadStoredListingLinesWithRegistry}),
      });
    } catch (err) {
      console.warn(`[contact-listings] failed: ${err?.code ?? err?.name ?? 'error'}`);
      return res.status(502).json({error: 'Contact listings unavailable'});
    }
  });

  // Owner collections: advertisers with two or more distinct active
  // properties, per country, largest first.
  app.get('/api/owners', async (req, res) => {
    if (!checkRate(req, res, 'owners', 300)) return;
    const country = String(req.query.country || '').toUpperCase();
    if (!COUNTRY_CODES.includes(country)) return res.status(400).json({error: 'Unknown country'});
    try {
      const page = await listOwners({
        country,
        limit: req.query.limit,
        after: parseOwnerCursor(req.query.cursor),
      });
      res.set('Cache-Control', 'public, max-age=60');
      return res.json(page);
    } catch (err) {
      console.warn(`[owners] failed: ${err?.code ?? err?.name ?? 'error'}`);
      return res.status(502).json({error: 'Owners unavailable'});
    }
  });

  app.get('/api/owners/:ownerKey', async (req, res) => {
    if (!isOwnerKey(req.params.ownerKey)) return res.status(400).json({error: 'Invalid owner'});
    try {
      const owner = await getOwner(req.params.ownerKey);
      if (!owner) return res.status(404).json({error: 'Owner not found'});
      res.set('Cache-Control', 'public, max-age=60');
      return res.json({owner});
    } catch (err) {
      console.warn(`[owners] lookup failed: ${err?.code ?? err?.name ?? 'error'}`);
      return res.status(502).json({error: 'Owner unavailable'});
    }
  });

  app.get('/api/listing/:source/:id', async (req, res) => {
    if (!checkRate(req, res, 'reloadOne', 1500)) return;

    const source = String(req.params.source).toLowerCase();
    const id = String(req.params.id);
    const code = String(req.query.country || '').toUpperCase();
    const country = COUNTRIES[code];

    if (!country) return res.status(400).json({error: 'Unknown country'});
    if (source !== 'olx') {
      return res.status(400).json({
        error: 'Reload not supported for this source',
      });
    }

    try {
      // A successful source check suppresses every further source request for
      // one hour. Inactive adverts never reach this branch again through the
      // feed: they are persisted inactive and removed from search results.
      const cached = await readFreshActiveListing({source, country: code, id});
      if (cached) {
        const listing = await preparePublicListing(cached.listing, country);
        return res.json({
          listing,
          availability: {status: 'active', checkedAt: cached.checkedAt, cached: true},
        });
      }

      // fetchOlxOffer is already a live source request. The previous path first
      // called /olx/check and then fetched the offer again, doubling latency and
      // WAF exposure for every click. One source fetch now serves as both the
      // availability check and the fresh listing reload.
      let fresh;
      try {
        fresh = await fetchOlxOffer(country, id);
      } catch (fetchError) {
        // The portal API refuses direct server requests (403/429/timeouts). That says nothing about
        // the advert, so ask the fetcher sidecar and take the advert down if it reports it gone.
        const [checked] = await verifyListingAvailability([{source, country: code, id}], {force: true});
        if (checked?.status === 'inactive') {
          return res.status(404).json({error: 'Listing no longer available'});
        }
        throw fetchError;
      }
      if (!fresh) {
        await recordListingAvailability({
          source,
          country: code,
          id,
          status: 'inactive',
          reason: 'offer_not_found',
        });
        return res.status(404).json({error: 'Listing no longer available'});
      }

      // A live OLX response is intentionally source-focused. Merge it over the
      // normalized DB snapshot so package-derived/vision/provenance fields do
      // not disappear, then rerun geo enrichment before transport. In
      // particular, geocodeListings stamps valid source coordinates with
      // locationAccuracyM, which makes geo-catalog bus/tram lookup eligible.
      const stored = await readStoredListing({source, country: code, id});
      let listing = mergeStoredFreshListing(stored, fresh);
      listing = await preparePublicListing(listing, country, {refreshGeo: true});

      const availability = await recordListingAvailability({
        source,
        country: code,
        id,
        status: 'active',
        reason: 'offer_reload',
      });
      return res.json({
        listing: {
          ...listing,
          ...(availability.publicId ? {publicId: availability.publicId} : {}),
        },
        availability: {status: 'active', checkedAt: availability.checkedAt, cached: false},
      });
    } catch (err) {
      return res.status(502).json({error: err.message});
    }
  });

  app.post('/api/sources/validate', async (req, res) => {
    if (!checkRate(req, res, 'customSourceValidate', 3000)) return;

    const url = String(req.body?.url || '').trim();
    if (!url) return res.status(400).json({ok: false, error: 'Missing url'});

    const code = String(req.body?.country || 'RO').toUpperCase();
    const country = COUNTRIES[code] ?? COUNTRIES[COUNTRY_CODES[0]];
    const result = await validateCustomSource(url, country.code);
    return res.json(result);
  });
}
