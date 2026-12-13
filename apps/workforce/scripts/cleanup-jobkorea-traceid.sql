-- One-off cleanup: JobKorea vacancies stored with a per-request `traceId` in their URL.
--
-- Before commit 8c94e16 every fetch of the same JobKorea postings produced new identities (the link carried a fresh
-- traceId), so jobs.vacancies filled with millions of duplicates of a few dozen postings. The fix identifies a posting
-- by its numeric id only; these old rows are never refreshed again and would only age out after STALE_DAYS (4 days).
--
-- It deactivates them the way the application does (active = FALSE, nothing is deleted, so it is reversible) and
-- recounts the affected job_clusters. Run it AFTER the fix is deployed, otherwise the worker keeps creating new ones.
--
-- Run with psql in autocommit mode (not inside BEGIN): the DO block commits after each batch, which keeps locks and
-- WAL small on millions of rows and lets the API keep reading. Adjust the schema name if it is not `jobs`.
--
--   psql "$JOBS_DATABASE_URL" -f cleanup-jobkorea-traceid.sql

\set ON_ERROR_STOP on
SET lock_timeout = '5s';

-- 1. Look first. Expect millions of rows and a few dozen distinct postings.
SELECT COUNT(*)                                                   AS junk_rows,
       COUNT(DISTINCT substring(source_id from 'GI_Read/(\d+)')) AS distinct_postings
  FROM jobs.vacancies
 WHERE active = TRUE
   AND source = 'companies'
   AND source_id LIKE 'companies-service-kr-%'
   AND source_id LIKE '%traceId=%';

-- 2. Deactivate in batches.
CREATE TEMP TABLE IF NOT EXISTS _jobkorea_clusters (cluster_key char(64) PRIMARY KEY);

DO $$
DECLARE
  batch_size CONSTANT int := 20000;
  changed int;
  total bigint := 0;
BEGIN
  LOOP
    WITH picked AS (
      SELECT identity_key
        FROM jobs.vacancies
       WHERE active = TRUE
         AND source = 'companies'
         AND source_id LIKE 'companies-service-kr-%'
         AND source_id LIKE '%traceId=%'
       LIMIT batch_size
       FOR UPDATE SKIP LOCKED
    ), done AS (
      UPDATE jobs.vacancies v
         SET active = FALSE, updated_at = NOW()
        FROM picked
       WHERE v.identity_key = picked.identity_key
      RETURNING v.cluster_key
    ), remembered AS (
      INSERT INTO _jobkorea_clusters (cluster_key)
      SELECT DISTINCT cluster_key FROM done WHERE cluster_key IS NOT NULL
      ON CONFLICT DO NOTHING
    )
    SELECT COUNT(*) INTO changed FROM done;

    total := total + changed;
    RAISE NOTICE 'deactivated % rows so far', total;
    EXIT WHEN changed = 0;
    COMMIT;
  END LOOP;
END $$;

-- 3. Recount the clusters those rows belonged to (what the application does after a deactivation).
UPDATE jobs.job_clusters c
   SET posting_count = counted.n
  FROM (
    SELECT k.cluster_key,
           (SELECT COUNT(*)::int FROM jobs.vacancies v
             WHERE v.active = TRUE AND v.cluster_key = k.cluster_key) AS n
      FROM _jobkorea_clusters k
  ) counted
 WHERE c.cluster_key = counted.cluster_key
   AND c.posting_count IS DISTINCT FROM counted.n;

-- 4. Reclaim planner statistics; the table just lost millions of live rows.
ANALYZE jobs.vacancies;

-- 5. Check: junk should be 0, KR should show the real postings only.
SELECT COUNT(*) AS junk_left
  FROM jobs.vacancies
 WHERE active = TRUE AND source = 'companies' AND source_id LIKE '%traceId=%';

SELECT COUNT(*) AS active_total FROM jobs.vacancies WHERE active = TRUE;

-- Rollback, if ever needed (only rows this script touched are not distinguishable, so prefer a restore):
--   UPDATE jobs.vacancies SET active = TRUE
--    WHERE source = 'companies' AND source_id LIKE 'companies-service-kr-%traceId=%';
