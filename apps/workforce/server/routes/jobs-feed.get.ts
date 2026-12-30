// GET /jobs-feed — read-only vacancy feed served by the isolated jobs API.
// Ingestion lives exclusively in jobs-worker; this request path reads the
// Personal Site jobs PostgreSQL read model. Search requests intentionally use
// Elasticsearch over the persisted snapshot so fuzzy/transliterated matching
// remains active; PostgreSQL stays the fast path for structured/filter-only reads.

import {
  ALL_SOURCES,
  EMPLOYMENT_KINDS,
  type EmploymentKind,
  FREE_SOURCES,
  JOB_DIRECTIONS,
  type JobDirection,
  type JobQuery,
  type JobSource,
  type Relocation,
  type SortKey,
  type WorkMode,
} from '~~/shared/contracts/jobs'
import { filterAndPaginate } from '../vacancies/domain/aggregate'
import { classifyJobDirections } from '../vacancies/domain/jobDirections'
import { getStoredJobsSnapshot } from '../vacancies/infrastructure/jobsSnapshot'
import { getRates, loadRates } from '../utils/support/currency'
import { jobSearchKey, searchJobMatches } from '../vacancies/infrastructure/jobsElastic'
import { keepUsaForeignerCandidate } from '../vacancies/domain/jobVisaSponsorship'
import { isJobSourceAvailable } from '../utils/sources/jobSourceConfig'
import { publicEntityId } from '../../shared/publicEntityId'
import { jobsReadFromDatabase, queryJobsDb } from '../jobs/infrastructure/database'

const SORT_KEYS: SortKey[] = ['date', 'oldest', 'title', 'company', 'salary']
const WORK_MODES: WorkMode[] = ['remote', 'hybrid', 'office', 'unknown']
const RELOCATIONS: Relocation[] = ['offered', 'none', 'unknown']

function clampInt(value: unknown, def: number, min: number, max: number): number {
  const n = parseInt(String(value ?? ''), 10)
  return Number.isNaN(n) ? def : Math.min(max, Math.max(min, n))
}

async function getStoredSnapshot(): Promise<Awaited<ReturnType<typeof getStoredJobsSnapshot>>> {
  // The snapshot is a local persistent-volume read, not an upstream crawl. Returning
  // [] after an arbitrary timeout makes the first filtered request look genuinely
  // empty while the same read keeps warming in the background. Await it once; the
  // snapshot module keeps a 60-second in-memory cache for subsequent requests.
  return getStoredJobsSnapshot()
}

export default defineEventHandler(async (event) => {
  const q = getQuery(event)
  const search = String(q.q ?? '').trim()

  const requested = String(q.source ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean) as JobSource[]
  const chosen = requested.length
    ? requested.filter((s) => ALL_SOURCES.includes(s))
    : [
        ...FREE_SOURCES,
        'adzuna' as JobSource,
        'jooble' as JobSource,
        'rss' as JobSource,
        'companies' as JobSource,
        'ishgo' as JobSource,
        'itjobsuz' as JobSource,
        'olx' as JobSource,
      ]
  const activeSources = chosen.filter((source) => isJobSourceAvailable(source, 'feed'))
  const finalSources = activeSources.length
    ? activeSources
    : requested.length
      ? []
      : FREE_SOURCES.filter((source) => isJobSourceAvailable(source, 'feed'))

  let remote: boolean | undefined
  if (q.remote === 'true') remote = true
  else if (q.remote === 'false') remote = false

  const sort = (SORT_KEYS.includes(q.sort as SortKey) ? q.sort : 'date') as SortKey
  const salaryMin = q.salaryMin ? clampInt(q.salaryMin, 0, 0, 100_000_000) : undefined

  const countries = String(q.country ?? '')
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean)
  const cities = String(q.cities ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  const includeRu = q.includeRu === 'true'
  const includeBy = q.includeBy === 'true'
  const workMode = WORK_MODES.includes(q.workMode as WorkMode) ? (q.workMode as WorkMode) : undefined
  const relocation = RELOCATIONS.includes(q.relocation as Relocation)
    ? (q.relocation as Relocation)
    : undefined
  const employmentKind = EMPLOYMENT_KINDS.includes(q.employmentKind as EmploymentKind)
    ? (q.employmentKind as EmploymentKind)
    : undefined
  const hasSalary = q.hasSalary === 'true'
  const maxExperienceYears = q.maxExperienceYears ? clampInt(q.maxExperienceYears, 0, 0, 40) : undefined
  let foreignerFriendly: boolean | undefined
  if (q.foreignerFriendly === 'true') foreignerFriendly = true
  else if (q.foreignerFriendly === 'false') foreignerFriendly = false
  const usaBroadForeignerFilter = foreignerFriendly === true && countries.includes('US')
  const hideRiskyIndustries = q.hideRiskyIndustries !== 'false'
  const noExperience = q.noExperience === 'true'
  const language = String(q.language ?? '').trim() || undefined
  const languageLevel = String(q.languageLevel ?? '').trim() || undefined
  const excludeLanguages = String(q.excludeLanguage ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  const skills = String(q.skills ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  // Multi-select direction filter (сферы): `directions=frontend,mobile` matches
  // vacancies in either direction. Unknown ids are dropped, not rejected.
  const directions = String(q.directions ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s): s is JobDirection => (JOB_DIRECTIONS as string[]).includes(s))

  // Rate refresh is independent of ingestion and never awaited by the feed.
  loadRates().catch(() => {})

  const jobQuery: JobQuery = {
    q: search,
    location: String(q.location ?? '').trim(),
    remote,
    sources: finalSources,
    sort,
    maxAgeDays: clampInt(q.maxAgeDays, 14, 1, 14),
    salaryMin,
    countries,
    cities,
    includeRu,
    includeBy,
    workMode,
    relocation,
    employmentKind,
    hasSalary,
    maxExperienceYears,
    foreignerFriendly,
    hideRiskyIndustries,
    noExperience,
    language,
    languageLevel,
    excludeLanguages,
    skills,
    directions,
    page: clampInt(q.page, 1, 1, 10000),
    pageSize: clampInt(q.pageSize, 20, 1, 100),
  }

  // PostgreSQL is excellent for structured filtering, but its plainto_tsquery
  // fallback must not shadow the fuzzy/transliterated Elasticsearch index. A
  // textual q therefore goes through the existing ES + snapshot path below.
  // The database answers a direction filter only where it is the store; otherwise
  // directions are derived from the snapshot below.
  if (!search && (!directions.length || jobsReadFromDatabase())) {
    const databaseResult = await queryJobsDb(jobQuery)
    if (databaseResult) {
      const { partial, ...feed } = databaseResult
      setResponseHeader(event, 'Cache-Control', partial ? 'no-store' : 'private, max-age=30')
      return {
        ...feed,
        jobs: databaseResult.jobs.map((job) => ({
          ...job,
          publicId: publicEntityId('job', job.source, job.id),
          directions: classifyJobDirections(job),
        })),
        rates: getRates(),
        warming: partial,
        loadedSources: databaseResult.loadedSources,
        pendingSources: [],
        failedSources: [],
        engine: 'postgresql',
      }
    }
  }

  // A text query with the database as the store: Elasticsearch finds the vacancies (fuzzy, transliterated), the
  // database filters, orders, pages and counts them like every other query. No file is read, nothing is held whole.
  // Without Elasticsearch the database's own text search answers instead.
  if (search && jobsReadFromDatabase()) {
    let found: Awaited<ReturnType<typeof searchJobMatches>> = null
    try {
      found = await searchJobMatches(search)
    } catch (err) {
      console.warn('[jobs:elasticsearch] search fallback:', (err as Error).message)
    }
    const databaseResult = await queryJobsDb(found ? { ...jobQuery, q: '', searchKeys: [...found.rank.keys()] } : jobQuery)
    if (databaseResult) {
      const { partial, ...feed } = databaseResult
      setResponseHeader(event, 'Cache-Control', partial ? 'no-store' : 'private, max-age=30')
      return {
        ...feed,
        jobs: databaseResult.jobs.map((job) => ({
          ...job,
          publicId: publicEntityId('job', job.source, job.id),
          directions: classifyJobDirections(job),
        })),
        rates: getRates(),
        warming: partial,
        loadedSources: databaseResult.loadedSources,
        pendingSources: [],
        failedSources: [],
        engine: found ? 'elasticsearch' : 'postgresql',
      }
    }
  }

  const pool = await getStoredSnapshot()
  let searchMatches: Awaited<ReturnType<typeof searchJobMatches>> = null

  if (search) {
    try {
      searchMatches = await searchJobMatches(search)
    } catch (err) {
      console.warn('[jobs:elasticsearch] search fallback:', (err as Error).message)
      searchMatches = null
    }
  }

  const matchedPool = searchMatches
    ? pool.filter((job) => searchMatches!.rank.has(jobSearchKey(job)))
    : pool

  // USA uses evidence-based sponsorship classification instead of the legacy
  // boolean. Keep explicit/verified/historical sponsor evidence and reject
  // unknown or explicitly negative sponsorship cases.
  const searchPool = usaBroadForeignerFilter
    ? matchedPool.filter(keepUsaForeignerCandidate)
    : matchedPool

  setResponseHeader(event, 'Cache-Control', 'private, max-age=30')

  const result = filterAndPaginate(searchPool, {
    ...jobQuery,
    q: searchMatches ? '' : search,
    foreignerFriendly: usaBroadForeignerFilter ? undefined : foreignerFriendly,
  })

  // The USA foreigner filter is applied before aggregate.ts because it uses a
  // richer sponsorship classifier than the legacy `job.foreignerFriendly` flag.
  // Therefore every vacancy remaining in `result` is foreigner/sponsor-friendly
  // by the exact predicate used for this request. Keep the statistics consistent
  // with the visible filtered set instead of counting only the legacy flag.
  if (usaBroadForeignerFilter) result.stats.foreignerFriendly = result.total

  return {
    ...result,
    jobs: result.jobs.map((job) => ({
      ...job,
      publicId: publicEntityId('job', job.source, job.id),
      directions: classifyJobDirections(job),
    })),
    rates: getRates(),
    warming: false,
    loadedSources: [...new Set(pool.map((job) => job.source))],
    pendingSources: [],
    failedSources: [],
    engine: searchMatches ? 'elasticsearch' : 'snapshot',
  }
})