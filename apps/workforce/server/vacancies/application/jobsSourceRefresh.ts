import { useStateStore } from '~~/server/utils/support/stateStore'
import { eventLoopYielder } from '~~/server/utils/support/eventLoopYield'
import {
  closeJobsByKeys,
  jobIdentityKey,
  jobsDbEnabled,
  listActiveJobsPage,
  listJobsNeedingAi,
  loadJobsAiState,
  pruneJobs,
  syncJobsDb,
  upsertJobsIncremental,
} from '../../jobs/infrastructure/database'
import {
  configuredAviationJobTargets,
  fetchAviationJobTarget,
  isAviationJobTarget,
} from '../../utils/sources/aviationExpansionJobs'
import {
  configuredCommunityJobBoardTargets,
  fetchCommunityJobBoardTarget,
  isCommunityJobBoardTarget,
} from '../../utils/sources/communityJobBoardSources'
import {
  configuredCoreCompanyTargets,
  fetchCoreCompanyTarget,
  isCoreCompanyTarget,
} from '../../utils/sources/coreCompanyJobTargets'
import {
  configuredCuratedRemoteJobBoardTargets,
  fetchCuratedRemoteJobBoardTarget,
  isCuratedRemoteJobBoardTarget,
} from '../../utils/sources/curatedRemoteJobBoardTargets'
import { enrichJob } from '../domain/enrich'
import {
  configuredExpandedRegionalRemoteTargets,
  fetchExpandedRegionalRemoteTarget,
  isExpandedRegionalRemoteTarget,
} from '../../utils/sources/expandedRegionalRemoteSources'
import {
  configuredHhJobTargets,
  fetchHhJobTarget,
  isHhJobTarget,
} from '../../utils/sources/hhJobSource'
import { fetchIntelliasJobs } from '../../utils/sources/intelliasJobs'
import { isJobSourceAvailable } from '../../utils/sources/jobSourceConfig'
import { fetchJobSource } from '../../utils/sources/jobSourceFetchers'
import { indexJobsIncremental, reconcileJobsSearchIndex, removeJobsFromIndex, syncJobsSearchIndex } from '../infrastructure/jobsElastic'
import type { Job, JobSource } from '~~/shared/contracts/jobs'
import { ALL_SOURCES } from '~~/shared/contracts/jobs'
import { fetchJobsUaJobs } from '../../utils/sources/jobsUaSource'
import {
  configuredLinkedInJobTargets,
  fetchLinkedInJobTarget,
  isLinkedInJobTarget,
} from '../../utils/sources/linkedinSource'
import {
  configuredPublicJobBoardTargets,
  fetchPublicJobBoardTarget,
  isPublicJobBoardTarget,
} from '../../utils/sources/publicJobBoardTargets'
import {
  configuredRegionalGeneralEmployerTargets,
  fetchRegionalGeneralEmployerTarget,
  isRegionalGeneralEmployerTarget,
} from '../../utils/sources/regionalGeneralEmployerSources'
import {
  configuredRegionalJobBoardTargets,
  fetchRegionalJobBoardTarget,
  isRegionalJobBoardTarget,
} from '../../utils/sources/regionalJobBoardSources'
import {
  configuredRegionalServiceJobTargets,
  fetchRegionalServiceJobTarget,
  isRegionalServiceJobTarget,
} from '../../utils/sources/regionalServiceJobSources'
import {
  configuredRegionalTechCompanyTargets,
  fetchRegionalTechCompanyTarget,
  isRegionalTechCompanyTarget,
} from '../../utils/sources/regionalTechCompanySources'
import {
  configuredSocialJobTargets,
  fetchSocialJobTarget,
  isSocialJobTarget,
  sourceForSocialJobTarget,
} from '../sources/socialJobSources'
import {
  configuredSourceExpansionTargets,
  fetchSourceExpansionTarget,
  isSourceExpansionTarget,
} from '../../utils/sources/sourceExpansionJobs'
import {
  configuredStandardJobSourceTargets,
  fetchStandardJobSourceTarget,
  isStandardJobSourceTarget,
  sourceForStandardJobSourceTarget,
} from '../../utils/sources/standardJobSourceTargets'
import {
  configuredTelegramJobTargets,
  fetchTelegramJobTarget,
  isTelegramJobTarget,
} from '../sources/telegramJobTargets'
import { isLikelyTelegramVacancy } from '../sources/telegramVacancyClassifier'
import {
  configuredUkraineJobTargets,
  fetchUkraineJobTarget,
  isUkraineJobTarget,
} from '../../utils/sources/ukraineJobSources'
import {
  configuredUsaTechCompanyTargets,
  fetchUsaTechCompanyTarget,
  isUsaTechCompanyTarget,
} from '../../utils/sources/usaTechCompanySources'
import {
  configuredUsaVisaSponsorTargets,
  fetchUsaVisaSponsorTarget,
  isUsaVisaSponsorTarget,
} from '../../utils/sources/usaVisaSponsorSource'
import { scheduleVacancyAi } from './vacancyAiEnricher'

const STORE_KEY = 'jobs:store:v4'
const STORE_TTL_SECONDS = 15 * 86_400
const MAX_AGE_DAYS = 14
const STALE_DAYS = 4
const COMPANY_SOURCE_TARGET_PREFIX = 'company-source:'
const COMPANY_SOURCE_TARGETS = ['intellias', 'jobs-ua'] as const
const TARGETIZED_SOURCES = new Set<JobSource>([
  'companies',
  'themuse',
  'hh',
  'adzuna',
  'jooble',
  'rss',
  'linkedin',
  'facebook',
  'threads',
  'ishgo',
  'itjobsuz',
  'telegram',
  'olx',
])

type StoredJob = Job & {
  lastSeen: string
  ai?: unknown
}

type CompanySourceTarget = typeof COMPANY_SOURCE_TARGETS[number]

function normalizedTagKey(value: string): string {
  return value.normalize('NFKC').replace(/[^\p{L}\p{N}+#.]+/gu, ' ').trim().toLocaleLowerCase('en')
}

function cleanJobTags(job: Job): Job {
  const company = normalizedTagKey(job.company || '')
  const seen = new Set<string>()
  const tags = (job.tags || []).filter((tag) => {
    const key = normalizedTagKey(String(tag || ''))
    if (!key || key === company || seen.has(key)) return false
    seen.add(key)
    return true
  })
  if (tags.length === (job.tags || []).length) return job
  return { ...job, tags }
}

export function sanitizeFetchedJob(input: Job): Job {
  const job = cleanJobTags(input)
  const raw = String(job.description || '').replace(/\s+/g, ' ').trim()
  if (!raw) return job

  const embeddedScript = raw.search(
    /(?:window\.yaContextCb\b|Ya\.Context\.AdvManager\b|yandex_rtb_R-A-\d+|googletag\.cmd\b|dataLayer\.push\s*\()/i,
  )
  let description = embeddedScript >= 0 ? raw.slice(0, embeddedScript).trim() : raw

  const isIshBor = (job.tags || []).some((tag) => /ish-bor\.uz/i.test(String(tag)))
    || /ish-bor\.uz/i.test(job.company || '')
    || /ish-bor\.uz/i.test(job.url || '')

  if (isIshBor) {
    description = description
      .replace(/^Регистрация\s+\d{1,2}[./-]\d{1,2}[./-]20\d{2}(?:\s+\d+){0,3}\s*/iu, '')
      .replace(/\s+\|?\s*Вакансии,\s*Вакансия,\s*работа(?:\s|,|$)[\s\S]*$/iu, '')
      .replace(/\s+ish-bor\.uz\s+(?:Фильтр|Если вам нужна работа|Меню|О нас)[\s\S]*$/iu, '')
      .trim()
    if (!description || /^Регистрация(?:\s|$)/iu.test(description)) description = job.title.trim()
  }

  return description === raw ? job : { ...job, description: description || undefined }
}

let mergeLock: Promise<unknown> = Promise.resolve()

// ---- JOBS_STORE=postgres ------------------------------------------------------------------------------------------
//
// The vacancy list used to live in one JSON file (STORE_KEY, hundreds of MB by now) that every source merge read,
// parsed, merged into, serialised and wrote again, and that the snapshot sync then parsed once more: several copies
// of it on the heap at once, until the worker ran out of memory on every start. With JOBS_STORE=postgres the table
// jobs.vacancies is the store. A source writes only its own vacancies, a closed one is deactivated by key, ageing out
// is a query, and Elasticsearch is told about what changed. The JSON file is still produced, in pieces and from the
// database, because readers that have not moved yet (text search in jobs-feed, jobs-vacancy, share previews) read it
// and because switching back to JOBS_STORE=snapshot must find it current. Default is the old behaviour.

export type JobsStoreMode = 'snapshot' | 'postgres'

export function jobsStoreMode(): JobsStoreMode {
  const wanted = String(process.env.JOBS_STORE || 'snapshot').trim().toLowerCase()
  if (wanted !== 'postgres') return 'snapshot'
  if (!jobsDbEnabled()) {
    console.warn('[jobs:store] JOBS_STORE=postgres but no jobs database is configured; staying on the snapshot')
    return 'snapshot'
  }
  return 'postgres'
}

const PRUNE_INTERVAL_MS = 10 * 60_000
const AI_CANDIDATE_WINDOW = 200
// Looking for the next vacancies to enrich costs a query over the live table (~0.3 s); once a minute is plenty,
// enrichment capacity is far below the intake anyway.
const AI_CANDIDATE_SCAN_INTERVAL_MS = 60_000
let lastAiScanAt = 0
const SNAPSHOT_PAGE = 1000
const SNAPSHOT_EXPORT_MIN_INTERVAL_MS = (Number(process.env.JOBS_SNAPSHOT_EXPORT_MIN_INTERVAL_SECONDS) || 300) * 1000
const SEARCH_RECONCILE_INTERVAL_MS = 6 * 60 * 60_000
let lastPruneAt = 0
let lastSnapshotExportAt = 0
let lastSearchReconcileAt = 0

async function pruneStoredJobs(now: number) {
  if (now - lastPruneAt < PRUNE_INTERVAL_MS) return []
  lastPruneAt = now
  return pruneJobs({ maxAgeDays: MAX_AGE_DAYS, staleDays: STALE_DAYS })
}

/** Search-index trouble must not fail a merge that the database already holds. */
async function tellSearchIndex(changed: Job[], removed: Array<Pick<Job, 'source' | 'id'>>) {
  try {
    if (changed.length) await indexJobsIncremental(changed)
    if (removed.length) await removeJobsFromIndex(removed)
  } catch (error) {
    console.error('[jobs:store] Elasticsearch update failed:', (error as Error).message)
  }
}

/**
 * Fetched vacancies as they will be stored: closed ones split off, the rest enriched and filtered by the same rules
 * prune() applies. Enrichment costs ~18 ms per vacancy, so a large source (DailyRemote, ~100k) would block the event
 * loop for half an hour, starving the lease heartbeat and the task deadline; the loop yields between slices.
 */
export async function prepareFetchedJobs(jobs: Job[], now: number) {
  const nowIso = new Date(now).toISOString()
  const oldestPosted = now - MAX_AGE_DAYS * 86_400_000
  const closed: string[] = []
  const incoming = new Map<string, StoredJob>()
  const yieldToEventLoop = eventLoopYielder()

  for (const fetched of jobs) {
    await yieldToEventLoop()
    if (fetched.vacancyStatus === 'closed' || fetched.hiringKind === 'closed_vacancy') {
      closed.push(jobIdentityKey(fetched))
      continue
    }
    const enriched = { ...enrichJob(sanitizeFetchedJob(fetched)), lastSeen: nowIso } as StoredJob
    // what prune() used to drop from the merged list: the same rules, applied to what comes in
    const posted = Date.parse(enriched.postedAt)
    if (!isVisible(enriched) || Number.isNaN(posted) || posted < oldestPosted) continue
    incoming.set(jobIdentityKey(enriched), enriched)
  }
  return { closed, incoming }
}

async function mergeFetchedSourceToPostgres(source: JobSource, jobs: Job[]) {
  const now = Date.now()
  const nowIso = new Date(now).toISOString()
  const { closed, incoming } = await prepareFetchedJobs(jobs, now)

  // A fresh fetch has no AI state; the stored one is carried over, as the snapshot merge did.
  const aiState = await loadJobsAiState([...incoming.keys()])
  const stored = [...incoming].map(([key, job]) => {
    const ai = aiState.get(key)
    return ai ? { ...job, ai } : job
  })
  await upsertJobsIncremental(stored, { seenAt: nowIso })
  const removed = [
    ...(closed.length ? await closeJobsByKeys(closed) : []),
    ...(await pruneStoredJobs(now)),
  ]
  await tellSearchIndex(stored, removed)
  scheduleSnapshotSync()

  // Enrichment looks at the newest vacancies without AI state, wherever they came from, plus this source's own.
  const scanForAi = now - lastAiScanAt >= AI_CANDIDATE_SCAN_INTERVAL_MS
  if (scanForAi) lastAiScanAt = now
  const waiting = scanForAi
    ? (await listJobsNeedingAi(AI_CANDIDATE_WINDOW)).map((job) => ({ ...job, lastSeen: job.lastSeen || nowIso }) as StoredJob)
    : []
  const queue = new Map<string, StoredJob>()
  for (const job of [...stored, ...waiting]) if (!queue.has(jobIdentityKey(job))) queue.set(jobIdentityKey(job), job)
  scheduleVacancyAi([...queue.values()], persistAiEnrichedJob)

  return { source, fetched: jobs.length, stored: stored.length }
}

async function storeAiEnrichedJobsToPostgres(jobs: StoredJob[]) {
  try {
    // A vacancy closed or aged out while the model was thinking stays closed.
    await upsertJobsIncremental(jobs, { onlyExisting: true })
    await tellSearchIndex(jobs, [])
    scheduleSnapshotSync()
  } catch (error) {
    console.error('[jobs:ai] enrichment persistence failed:', (error as Error).message)
  }
}

/** The live vacancies as the JSON array the snapshot has always held, one page of the table at a time. */
export async function* snapshotPieces(
  page: (after: string | null, limit: number) => Promise<{ jobs: unknown[]; lastKey: string | null }> = listActiveJobsPage,
): AsyncGenerator<string> {
  let after: string | null = null
  let count = 0
  yield '['
  for (;;) {
    const next = await page(after, SNAPSHOT_PAGE)
    if (!next.jobs.length) break
    yield (count ? ',' : '') + next.jobs.map((job) => JSON.stringify(job)).join(',')
    count += next.jobs.length
    after = next.lastKey
  }
  // An empty table is a problem to look at, not a snapshot to publish: the write is abandoned and the old file stays.
  if (!count) throw new Error('no live vacancies in the database; snapshot export skipped')
  yield ']'
}

async function* livePages(): AsyncGenerator<Job[]> {
  let after: string | null = null
  for (;;) {
    const next = await listActiveJobsPage(after, SNAPSHOT_PAGE)
    if (!next.jobs.length) return
    yield next.jobs
    after = next.lastKey
  }
}

async function runSnapshotExports() {
  while (snapshotSyncRequested) {
    const wait = SNAPSHOT_EXPORT_MIN_INTERVAL_MS - (Date.now() - lastSnapshotExportAt)
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
    snapshotSyncRequested = false
    lastSnapshotExportAt = Date.now()
    try {
      await useStateStore().setStream(STORE_KEY, snapshotPieces(), 'EX', STORE_TTL_SECONDS)
    } catch (error) {
      console.error('[jobs:snapshot] export from PostgreSQL failed:', (error as Error).message)
    }
    if (Date.now() - lastSearchReconcileAt >= SEARCH_RECONCILE_INTERVAL_MS) {
      try {
        await reconcileJobsSearchIndex(livePages())
        lastSearchReconcileAt = Date.now()
      } catch (error) {
        console.error('[jobs:store] Elasticsearch reconcile failed:', (error as Error).message)
      }
    }
  }
}

/**
 * Publishing the stored snapshot to Elasticsearch and PostgreSQL.
 *
 * Both are full-snapshot syncs (PostgreSQL deactivates every vacancy the
 * snapshot no longer holds), and over ~15k vacancies one takes minutes. They
 * used to run inside every source merge and again for every single
 * AI-enriched vacancy, under the merge lock, so a source whose fetch took two
 * seconds waited ~5 minutes per refresh behind them and the 1,300-target
 * queue took days per pass -- long enough for the 14-day window to prune
 * vacancies before their sources came round again.
 *
 * Now a merge only writes the store and asks for a sync. One sync runs at a
 * time, reads the latest snapshot when it starts, and runs once more if
 * anything changed meanwhile, at most once per SNAPSHOT_SYNC_MIN_INTERVAL_MS.
 * The store stays the source of truth; a sync lost to a restart is simply
 * redone by the next merge.
 */
const SNAPSHOT_SYNC_MIN_INTERVAL_MS = 60_000
let snapshotSyncRunning: Promise<void> | null = null
let snapshotSyncRequested = false

export function scheduleSnapshotSync(): Promise<void> {
  snapshotSyncRequested = true
  snapshotSyncRunning ??= runSnapshotSyncs().finally(() => {
    snapshotSyncRunning = null
  })
  return snapshotSyncRunning
}

async function runSnapshotSyncs() {
  if (jobsStoreMode() === 'postgres') return runSnapshotExports()
  while (snapshotSyncRequested) {
    snapshotSyncRequested = false
    const startedAt = Date.now()
    let snapshot: StoredJob[] = []
    try {
      const raw = await useStateStore().get(STORE_KEY)
      snapshot = raw ? JSON.parse(raw) as StoredJob[] : []
    } catch (error) {
      console.error('[jobs:snapshot] store read failed:', (error as Error).message)
      continue
    }
    try {
      await syncJobsSearchIndex(snapshot)
    } catch (error) {
      console.error('[jobs:snapshot] Elasticsearch sync failed:', (error as Error).message)
    }
    try {
      await syncJobsDb(snapshot)
    } catch (error) {
      console.error('[jobs:snapshot] PostgreSQL sync failed:', (error as Error).message)
    }
    const wait = SNAPSHOT_SYNC_MIN_INTERVAL_MS - (Date.now() - startedAt)
    if (snapshotSyncRequested && wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
  }
}

export function configuredJobSources(): JobSource[] {
  return ALL_SOURCES.filter((source) => isJobSourceAvailable(source, 'ingestion'))
}

function companySourceTarget(key: CompanySourceTarget): string {
  return `${COMPANY_SOURCE_TARGET_PREFIX}${key}`
}

function isCompanySourceTarget(target: string): target is `${typeof COMPANY_SOURCE_TARGET_PREFIX}${CompanySourceTarget}` {
  if (!target.startsWith(COMPANY_SOURCE_TARGET_PREFIX)) return false
  return COMPANY_SOURCE_TARGETS.includes(target.slice(COMPANY_SOURCE_TARGET_PREFIX.length) as CompanySourceTarget)
}

function configuredCompanyTargets(): string[] {
  if (!isJobSourceAvailable('companies', 'ingestion')) return []
  return [
    ...configuredCoreCompanyTargets(),
    ...configuredCommunityJobBoardTargets(),
    ...configuredPublicJobBoardTargets(),
    ...configuredCuratedRemoteJobBoardTargets(),
    ...configuredExpandedRegionalRemoteTargets(),
    ...configuredRegionalGeneralEmployerTargets(),
    ...configuredRegionalServiceJobTargets(),
    ...configuredUsaTechCompanyTargets(),
    ...configuredRegionalTechCompanyTargets(),
    ...configuredRegionalJobBoardTargets(),
    ...configuredAviationJobTargets(),
    ...configuredUsaVisaSponsorTargets(),
    ...configuredSourceExpansionTargets(),
    ...configuredUkraineJobTargets(),
    ...COMPANY_SOURCE_TARGETS.map(companySourceTarget),
  ]
}

export function configuredJobRefreshTargets(): string[] {
  const directSources = configuredJobSources().filter((source) => !TARGETIZED_SOURCES.has(source))
  const standardTargets = configuredStandardJobSourceTargets().filter((target) => {
    const source = sourceForStandardJobSourceTarget(target)
    return Boolean(source && isJobSourceAvailable(source, 'ingestion'))
  })
  const socialTargets = configuredSocialJobTargets().filter((target) => {
    const source = sourceForSocialJobTarget(target)
    return Boolean(source && isJobSourceAvailable(source, 'ingestion'))
  })

  return [
    ...directSources,
    ...configuredCompanyTargets(),
    ...(isJobSourceAvailable('hh', 'ingestion') ? configuredHhJobTargets() : []),
    ...standardTargets,
    ...(isJobSourceAvailable('linkedin', 'ingestion') ? configuredLinkedInJobTargets() : []),
    ...socialTargets,
    ...(isJobSourceAvailable('telegram', 'ingestion') ? configuredTelegramJobTargets() : []),
  ]
}

function dedupKey(job: Job): string {
  return job.url || job.id
}

function isVisible(job: StoredJob): boolean {
  return job.source !== 'telegram'
    || isLikelyTelegramVacancy(`${job.title}\n${job.description || ''}`)
}

function prune(list: StoredJob[], now: number): StoredJob[] {
  const oldestPosted = now - MAX_AGE_DAYS * 86_400_000
  const stalest = now - STALE_DAYS * 86_400_000
  return list.filter((job) => {
    if (!isVisible(job)) return false
    const posted = Date.parse(job.postedAt)
    const seen = Date.parse(job.lastSeen)
    if (Number.isNaN(posted) || posted < oldestPosted) return false
    if (Number.isNaN(seen) || seen < stalest) return false
    return true
  })
}

async function mergeFetchedSource(source: JobSource, jobs: Job[]) {
  if (jobsStoreMode() === 'postgres') return mergeFetchedSourceToPostgres(source, jobs)
  const now = Date.now()
  const nowIso = new Date(now).toISOString()
  const store = useStateStore()
  const raw = await store.get(STORE_KEY)
  const existing = raw ? JSON.parse(raw) as StoredJob[] : []
  const byKey = new Map<string, StoredJob>()

  for (const stored of existing) {
    const job = sanitizeFetchedJob(stored) as StoredJob
    byKey.set(dedupKey(job), job)
  }

  for (const job of jobs) {
    if (job.vacancyStatus === 'closed' || job.hiringKind === 'closed_vacancy') {
      byKey.delete(dedupKey(job))
      continue
    }
    const enriched = enrichJob(sanitizeFetchedJob(job))
    const key = dedupKey(enriched)
    const previous = byKey.get(key)
    byKey.set(key, {
      ...enriched,
      lastSeen: nowIso,
      ...(previous?.ai ? { ai: previous.ai } : {}),
    })
  }

  const kept = prune([...byKey.values()], now)
  await store.set(STORE_KEY, JSON.stringify(kept), 'EX', STORE_TTL_SECONDS)
  scheduleSnapshotSync()

  // The model answers asynchronously, well after this merge returns, so an
  // enriched job is written back through the same store instead of being
  // folded into `kept` here.
  scheduleVacancyAi(kept, persistAiEnrichedJob)

  return { source, fetched: jobs.length, stored: kept.length }
}

/**
 * AI-enriched vacancies go back into the store in batches. The store is one
 * ~100 MB JSON snapshot, so writing each result on its own meant a full
 * read-parse-serialise-write per vacancy -- about a dozen after every source,
 * each under the merge lock the next source waits on. Results now collect
 * for up to AI_PERSIST_BATCH_MS and land in one rewrite; each caller's
 * promise resolves once its batch is written.
 */
const AI_PERSIST_BATCH_MS = 15_000
const pendingAiJobs = new Map<string, StoredJob>()
let aiPersistBatch: Promise<void> | null = null

function persistAiEnrichedJob(job: StoredJob): Promise<void> {
  pendingAiJobs.set(dedupKey(job), job)
  aiPersistBatch ??= new Promise<void>((resolve) => setTimeout(resolve, AI_PERSIST_BATCH_MS)).then(() => {
    aiPersistBatch = null
    const batch = [...pendingAiJobs.values()]
    pendingAiJobs.clear()
    const operation = mergeLock.then(
      () => storeAiEnrichedJobs(batch),
      () => storeAiEnrichedJobs(batch),
    )
    mergeLock = operation.catch(() => {})
    return operation
  })
  return aiPersistBatch
}

async function storeAiEnrichedJobs(jobs: StoredJob[]) {
  if (!jobs.length) return
  if (jobsStoreMode() === 'postgres') return storeAiEnrichedJobsToPostgres(jobs)
  try {
    const store = useStateStore()
    const raw = await store.get(STORE_KEY)
    const stored = raw ? JSON.parse(raw) as StoredJob[] : []
    const indexByKey = new Map(stored.map((item, index) => [dedupKey(item), index]))
    let applied = 0
    for (const job of jobs) {
      const index = indexByKey.get(dedupKey(job))
      if (index === undefined) continue
      stored[index] = { ...job, lastSeen: stored[index]!.lastSeen }
      applied += 1
    }
    if (!applied) return
    await store.set(STORE_KEY, JSON.stringify(stored), 'EX', STORE_TTL_SECONDS)
    scheduleSnapshotSync()
  } catch (error) {
    console.error('[jobs:ai] enrichment persistence failed:', (error as Error).message)
  }
}

const inFlight = new Map<string, Promise<unknown>>()

function isKnownJobSource(value: string): value is JobSource {
  return ALL_SOURCES.includes(value as JobSource)
}

function isCompanyQueueTarget(target: string): boolean {
  return isCoreCompanyTarget(target)
    || isCommunityJobBoardTarget(target)
    || isPublicJobBoardTarget(target)
    || isCuratedRemoteJobBoardTarget(target)
    || isExpandedRegionalRemoteTarget(target)
    || isRegionalGeneralEmployerTarget(target)
    || isRegionalServiceJobTarget(target)
    || isUsaTechCompanyTarget(target)
    || isRegionalTechCompanyTarget(target)
    || isRegionalJobBoardTarget(target)
    || isAviationJobTarget(target)
    || isUsaVisaSponsorTarget(target)
    || isSourceExpansionTarget(target)
    || isUkraineJobTarget(target)
    || isCompanySourceTarget(target)
}

function isKnownRefreshTarget(target: string): boolean {
  return isKnownJobSource(target)
    || isCompanyQueueTarget(target)
    || isHhJobTarget(target)
    || isStandardJobSourceTarget(target)
    || isLinkedInJobTarget(target)
    || isSocialJobTarget(target)
    || isTelegramJobTarget(target)
}

async function mergeForTarget(target: string, source: JobSource, jobs: Job[]) {
  const operation = mergeLock.then(
    () => mergeFetchedSource(source, jobs),
    () => mergeFetchedSource(source, jobs),
  )
  mergeLock = operation.catch(() => {})
  const result = await operation
  return { target, ...result }
}

async function fetchCompanyQueueTarget(target: string): Promise<Job[]> {
  if (isCoreCompanyTarget(target)) return fetchCoreCompanyTarget(target)
  if (isCommunityJobBoardTarget(target)) return fetchCommunityJobBoardTarget(target)
  if (isPublicJobBoardTarget(target)) return fetchPublicJobBoardTarget(target)
  if (isCuratedRemoteJobBoardTarget(target)) return fetchCuratedRemoteJobBoardTarget(target)
  if (isExpandedRegionalRemoteTarget(target)) return fetchExpandedRegionalRemoteTarget(target)
  if (isRegionalGeneralEmployerTarget(target)) return fetchRegionalGeneralEmployerTarget(target)
  if (isRegionalServiceJobTarget(target)) return fetchRegionalServiceJobTarget(target)
  if (isUsaTechCompanyTarget(target)) return fetchUsaTechCompanyTarget(target)
  if (isRegionalTechCompanyTarget(target)) return fetchRegionalTechCompanyTarget(target)
  if (isRegionalJobBoardTarget(target)) return fetchRegionalJobBoardTarget(target)
  if (isAviationJobTarget(target)) return fetchAviationJobTarget(target)
  if (isUsaVisaSponsorTarget(target)) return fetchUsaVisaSponsorTarget(target)
  if (isSourceExpansionTarget(target)) return fetchSourceExpansionTarget(target)
  if (isUkraineJobTarget(target)) return fetchUkraineJobTarget(target)
  if (isCompanySourceTarget(target)) {
    const key = target.slice(COMPANY_SOURCE_TARGET_PREFIX.length) as CompanySourceTarget
    if (key === 'intellias') return fetchIntelliasJobs('')
    if (key === 'jobs-ua') return fetchJobsUaJobs('')
  }
  throw new Error(`Unknown company queue target ${target}`)
}

async function runJobTargetRefresh(target: string) {
  if (isCompanyQueueTarget(target)) {
    if (!isJobSourceAvailable('companies', 'ingestion')) {
      return { target, source: 'companies' as const, skipped: true, reason: 'not_configured', fetched: 0 }
    }
    return mergeForTarget(target, 'companies', await fetchCompanyQueueTarget(target))
  }

  if (isHhJobTarget(target)) {
    if (!isJobSourceAvailable('hh', 'ingestion')) {
      return { target, source: 'hh' as const, skipped: true, reason: 'not_configured', fetched: 0 }
    }
    return mergeForTarget(target, 'hh', await fetchHhJobTarget(target))
  }

  if (isStandardJobSourceTarget(target)) {
    const source = sourceForStandardJobSourceTarget(target)
    if (!source) throw new Error(`Unknown standard job source target ${target}`)
    if (!isJobSourceAvailable(source, 'ingestion')) {
      return { target, source, skipped: true, reason: 'not_configured', fetched: 0 }
    }
    const result = await fetchStandardJobSourceTarget(target)
    return mergeForTarget(target, source, result.jobs)
  }

  if (isLinkedInJobTarget(target)) {
    if (!isJobSourceAvailable('linkedin', 'ingestion')) {
      return { target, source: 'linkedin' as const, skipped: true, reason: 'not_configured', fetched: 0 }
    }
    return mergeForTarget(target, 'linkedin', await fetchLinkedInJobTarget(target))
  }

  if (isSocialJobTarget(target)) {
    const source = sourceForSocialJobTarget(target)
    if (!source) throw new Error(`Unknown social job target ${target}`)
    if (!isJobSourceAvailable(source, 'ingestion')) {
      return { target, source, skipped: true, reason: 'not_configured', fetched: 0 }
    }
    return mergeForTarget(target, source, await fetchSocialJobTarget(target))
  }

  if (isTelegramJobTarget(target)) {
    if (!isJobSourceAvailable('telegram', 'ingestion')) {
      return { target, source: 'telegram' as const, skipped: true, reason: 'not_configured', fetched: 0 }
    }
    return mergeForTarget(target, 'telegram', await fetchTelegramJobTarget(target))
  }

  if (!isKnownJobSource(target)) throw new Error(`Unknown job refresh target ${target}`)
  if (TARGETIZED_SOURCES.has(target)) {
    return { target, source: target, skipped: true, reason: 'use_queue_targets', fetched: 0 }
  }
  if (!isJobSourceAvailable(target, 'ingestion')) {
    return { target, source: target, skipped: true, reason: 'not_configured', fetched: 0 }
  }
  return mergeForTarget(target, target, await fetchJobSource(target))
}

export async function refreshJobTarget(target: string) {
  if (!isKnownRefreshTarget(target)) throw new Error(`Unknown job refresh target ${target}`)
  if (inFlight.has(target)) {
    console.log(`[jobs] ${target} refresh already running; skipping this request`)
    return { target, skipped: true, reason: 'already_running', fetched: 0 }
  }

  const started = runJobTargetRefresh(target)
  inFlight.set(target, started)
  try {
    return await started
  } finally {
    inFlight.delete(target)
  }
}

export async function refreshJobSource(source: JobSource) {
  return refreshJobTarget(source)
}
