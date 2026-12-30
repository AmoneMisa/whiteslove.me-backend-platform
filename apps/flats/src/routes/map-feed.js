import {pool} from '../infrastructure/database/pool.js';
import {copyResolvedSearchGeometry} from '../geo/search-filter-geometry.js';
import { buildSearchContext } from '../support/postgres-search.js';

function finiteCoordinate(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function mapPointFromRow(row) {
  const lat = finiteCoordinate(row?.lat_value);
  const lng = finiteCoordinate(row?.lng_value);
  if (lat == null || lng == null || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;

  return {
    id: String(row.source_id ?? ''),
    source: String(row.source || ''),
    country: String(row.country || '').toUpperCase(),
    lat,
    lng,
    title: String(row.title || ''),
    price: row.price != null && Number.isFinite(Number(row.price)) ? Number(row.price) : null,
    currency: String(row.currency || ''),
    publicId: Number.isInteger(Number(row.db_id)) ? Number(row.db_id) : null,
    city: String(row.city || ''),
    district: row.district ? String(row.district) : null,
    residenceComplex: row.residence_complex ? String(row.residence_complex) : null,
    dealType: row.deal_type ? String(row.deal_type) : null,
    roomOnly: row.room_only === true,
    byAgency: row.by_agency === true,
    propertyType: String(row.property_type || 'flat'),
    rooms: row.rooms == null ? null : Number(row.rooms),
    areaSqm: row.area_sqm == null ? null : Number(row.area_sqm),
    photo: row.photo ? String(row.photo) : null,
    createdAt: row.created_at || null,
  };
}

/** What placing, colouring and grouping a marker needs; the rest comes from searchPostgresMapCards. */
function compactMapPointFromRow(row) {
  const point = mapPointFromRow(row);
  if (!point) return null;
  const {id, source, country, lat, lng, price, currency, publicId, district, residenceComplex} = point;
  return {id, source, country, lat, lng, price, currency, publicId, district, residenceComplex};
}

// `payload` is the listings row. Its JSONB document stays out of the
// materialized filtered result and is read only for the rows that are returned.
const LISTING_PHOTO_SQL = `COALESCE(
        NULLIF(BTRIM(payload.data->>'photo'), ''),
        CASE
          WHEN jsonb_typeof(payload.data->'photos'->0) = 'string'
            THEN NULLIF(BTRIM(payload.data->'photos'->>0), '')
          WHEN jsonb_typeof(payload.data->'photos'->0) = 'object'
            THEN COALESCE(
              NULLIF(BTRIM(payload.data->'photos'->0->>'link'), ''),
              NULLIF(BTRIM(payload.data->'photos'->0->>'url'), ''),
              NULLIF(BTRIM(payload.data->'photos'->0->>'src'), '')
            )
          ELSE NULL
        END
      )`;

export const MAP_CARDS_MAX = 60;

/** Titles and photos of the listings in an opened map cluster. */
export async function searchPostgresMapCards(publicIds) {
  if (!publicIds.length) return [];
  const {rows} = await pool.query(`
    SELECT payload.id, payload.title, ${LISTING_PHOTO_SQL} AS photo
    FROM listings AS payload
    WHERE payload.id = ANY($1::bigint[])
      AND payload.active = TRUE
      AND (payload.source <> 'custom' OR EXISTS (
        SELECT 1 FROM listing_public_feed_members AS member WHERE member.listing_id = payload.id
      ))
  `, [publicIds]);
  return rows.map((row) => ({
    publicId: Number(row.id),
    title: String(row.title || ''),
    photo: row.photo ? String(row.photo) : null,
  }));
}

/**
 * Map reads share the authoritative filter builder with the normal listing
 * search, but use one narrow SQL query rather than consuming 60-row listing
 * pages. The query preserves the same latest-publication winner per dedupe_key,
 * counts the complete filtered result once, and transfers only marker/card
 * fields instead of the full listing JSONB payload. Every matching located
 * listing is returned; card pagination and result caps do not apply to maps.
 */
export async function searchPostgresMapPoints({ filters, countries, rates = null, searchMatches = null }) {
  const startedAt = performance.now();
  const mapFilters = copyResolvedSearchGeometry(filters, {
    ...filters,
    includeStats: false,
    statsOnly: false,
    cursor: '',
    offset: 0,
    sort: 'newest',
  });
  const context = buildSearchContext({
    filters: mapFilters,
    countries,
    rates,
    searchMatches,
  });
  const params = [...context.params];
  const dedupeKey = mapFilters.listingId
    ? `CONCAT_WS(':', LOWER(l.source), UPPER(l.country), l.source_id)`
    : 'l.dedupe_key';
  // Unpacking a photo out of the listing document takes ten times longer than the
  // rest of the query, and a map shows photos only for the cluster that is open.
  const compact = filters.mapCompact === true;
  const where = context.where.join('\n      AND ');

  const sql = `
    WITH filtered AS (
      SELECT
        l.id AS db_id,
        l.source,
        l.country,
        l.source_id,
        l.created_at,
        l.price,
        l.currency,
        l.title,
        l.deal_type,
        l.by_agency,
        l.city,
        l.district,
        l.residence_complex,
        l.property_type,
        l.rooms,
        l.area_sqm,
        l.lat AS lat_value,
        l.lng AS lng_value,
        l.room_only,
        ${dedupeKey} AS dedupe_key
      ${context.from}
      WHERE ${where}
    ),
    visible AS MATERIALIZED (
      SELECT DISTINCT ON (dedupe_key) filtered.*
      FROM filtered
      ORDER BY dedupe_key, created_at DESC NULLS LAST, db_id DESC
    ),
    totals AS (
      SELECT
        COUNT(*)::int AS total_count,
        COUNT(*) FILTER (
          WHERE lat_value BETWEEN -90 AND 90
            AND lng_value BETWEEN -180 AND 180
        )::int AS point_count
      FROM visible
    )
    SELECT
      points.*,
      totals.total_count,
      totals.point_count,
      ${compact ? 'NULL' : LISTING_PHOTO_SQL} AS photo
    FROM totals
    LEFT JOIN LATERAL (
      SELECT visible.*
      FROM visible
      WHERE visible.lat_value BETWEEN -90 AND 90
        AND visible.lng_value BETWEEN -180 AND 180
      ORDER BY visible.created_at DESC NULLS LAST, visible.db_id DESC
    ) AS points ON TRUE
    ${compact ? '' : 'LEFT JOIN listings AS payload ON payload.id = points.db_id'}
  `;

  const { rows } = await pool.query(sql, params);
  const points = rows
    .filter((row) => row.db_id != null)
    .map(compact ? compactMapPointFromRow : mapPointFromRow)
    .filter(Boolean);
  const count = Number(rows[0]?.total_count) || 0;
  const pointCount = Number(rows[0]?.point_count) || 0;

  return {
    count,
    points,
    truncated: pointCount > points.length,
    pages: 1,
    maxPoints: null,
    queryMs: Math.round((performance.now() - startedAt) * 10) / 10,
  };
}
