// Direct source adapters only. Paginated, multi-board and multi-channel sources
// are exposed as durable queue targets in dedicated target modules.

import type { Job, Seniority } from '~~/shared/contracts/jobs'
import { crawlStandardJobBoard } from './cyclicJobBoardCrawler'

const UA = 'jobFinder/1.0 (job aggregator; contact: admin@whiteslove.me)'

function stripHtml(html: string | undefined | null): string {
  if (!html) return ''
  return html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#\d+;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

// Keep complete vacancy descriptions for enrichment. Presentation limits belong
// to the read/UI layer, not ingestion.
const DESC_MAX = Number.POSITIVE_INFINITY

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: { 'User-Agent': UA, Accept: 'application/json', ...(init?.headers || {}) },
  })
  if (!response.ok) {
    let host = 'upstream'
    try { host = new URL(url).host } catch { /* keep generic label */ }
    throw new Error(`${host} -> ${response.status}`)
  }
  return response.json() as Promise<T>
}

async function fetchText(url: string, headers: Record<string, string> = {}): Promise<string> {
  const response = await fetch(url, { headers: { 'User-Agent': UA, ...headers } })
  if (!response.ok) throw new Error(`${new URL(url).host} -> ${response.status}`)
  return response.text()
}

// Complete current-result API: no adapter-level pagination or fan-out.
export async function fetchRemotive(q: string): Promise<Job[]> {
  const url = `https://remotive.com/api/remote-jobs${q ? `?search=${encodeURIComponent(q)}` : ''}`
  const data = await fetchJson<{ jobs?: any[] }>(url)
  return (data.jobs || []).map((job) => ({
    id: `remotive-${job.id}`,
    title: job.title,
    company: job.company_name,
    location: job.candidate_required_location || 'Remote',
    url: job.url,
    source: 'remotive' as const,
    remote: true,
    tags: (job.tags || []).slice(0, 8),
    postedAt: new Date(job.publication_date).toISOString(),
    employmentType: job.job_type || undefined,
    description: stripHtml(job.description).slice(0, DESC_MAX),
  }))
}

// Complete current-result API: no adapter-level pagination or fan-out.
export async function fetchRemoteOk(_q: string): Promise<Job[]> {
  const data = await fetchJson<any[]>('https://remoteok.com/api')
  return (data || [])
    .filter((job) => job && job.id && job.position)
    .map((job) => ({
      id: `remoteok-${job.id}`,
      title: job.position,
      company: job.company || 'Unknown',
      location: job.location || 'Remote',
      url: job.url || `https://remoteok.com/remote-jobs/${job.slug || job.id}`,
      source: 'remoteok' as const,
      remote: true,
      tags: (job.tags || []).slice(0, 8),
      postedAt: job.date ? new Date(job.date).toISOString() : new Date().toISOString(),
      salaryMin: typeof job.salary_min === 'number' ? job.salary_min : undefined,
      salaryMax: typeof job.salary_max === 'number' ? job.salary_max : undefined,
      salaryCurrency: job.salary_min ? 'USD' : undefined,
      description: stripHtml(job.description).slice(0, DESC_MAX),
    }))
}

// The API is paged (`?page=N`, newest first, a few hundred postings a day);
// reading only its first page kept ~250 of the thousands inside the 14-day
// window. Traversal belongs to the shared crawler, which stops at the date
// boundary or when the API runs out.
export async function fetchArbeitnow(_q: string): Promise<Job[]> {
  const run = await crawlStandardJobBoard({
    key: 'source:arbeitnow',
    fetchPage: (page) => fetchText(`https://www.arbeitnow.com/api/job-board-api?page=${page}`),
    parsePage: (raw) => parseArbeitnowPage(raw),
  })
  return run.jobs
}

function parseArbeitnowPage(raw: string): Job[] {
  const data = JSON.parse(raw) as { data?: any[] }
  return (data.data || []).map((job) => {
    const tags = Array.isArray(job.tags) ? job.tags : job.tags ? [job.tags] : []
    const jobTypes = Array.isArray(job.job_types) ? job.job_types : job.job_types ? [job.job_types] : []
    return {
      id: `arbeitnow-${job.slug}`,
      title: job.title,
      company: job.company_name,
      location: job.location || (job.remote ? 'Remote' : 'Unknown'),
      url: job.url,
      source: 'arbeitnow' as const,
      remote: Boolean(job.remote),
      tags: [...tags, ...jobTypes].slice(0, 8),
      postedAt: new Date((job.created_at || 0) * 1000).toISOString(),
      employmentType: jobTypes[0],
      description: stripHtml(job.description).slice(0, DESC_MAX),
    }
  })
}

// Jobicy exposes its current remote feed as one request. Do not impose an
// adapter-local `count` cap; use the service's feed contract as-is.
export async function fetchJobicy(_q: string): Promise<Job[]> {
  const data = await fetchJson<{ jobs?: any[] }>('https://jobicy.com/api/v2/remote-jobs')
  return (data.jobs || []).map((job) => ({
    id: `jobicy-${job.id}`,
    title: job.jobTitle,
    company: job.companyName || 'Unknown',
    location: job.jobGeo || 'Remote',
    url: job.url,
    source: 'jobicy' as const,
    remote: true,
    tags: [job.jobIndustry, job.jobLevel].flat().filter(Boolean).slice(0, 8),
    postedAt: job.pubDate ? new Date(job.pubDate).toISOString() : new Date().toISOString(),
    employmentType: Array.isArray(job.jobType) ? job.jobType[0] : job.jobType,
    description: stripHtml(job.jobDescription || job.jobExcerpt).slice(0, DESC_MAX),
  }))
}

// DevKG dropped its RSS feed (/rss/jobs.xml answers 404 since the site
// redesign). Its own pages read the public JSON API: `/api/jobs?page=N`,
// 20 postings a page, newest `publishedAt` first, an empty page past the end.
// `X-Locale: ru` makes `path` the Russian page (/ru/vakansiya-...).
const DEVKG_API_URL = 'https://devkg.com/api/jobs'

const DEVKG_EMPLOYMENT: Record<string, string> = { FULLTIME: 'full-time', PARTTIME: 'part-time' }
const DEVKG_SENIORITY: Record<string, Seniority> = {
  INTERN: 'intern',
  JUNIOR: 'junior',
  MIDDLE: 'middle',
  SENIOR: 'senior',
}

const positiveAmount = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined

export function parseDevKgPage(raw: string): Job[] {
  const data = JSON.parse(raw) as { result?: { items?: any[] } }
  return (data.result?.items || [])
    .filter((item) => item && item.id && !item.archived)
    .map((item): Job => {
      const salaryMin = positiveAmount(item.priceFrom)
      const salaryMax = positiveAmount(item.priceTo)
      const hasSalary = salaryMin !== undefined || salaryMax !== undefined
      const city = String(item.city || '').trim()
      const country = item.country === 'KG' ? 'Kyrgyzstan' : ''
      const remote = item.type === 'REMOTE' || item.type === 'OFFICE_AND_REMOTE'
      return {
        id: `devkg-${item.id}`,
        title: String(item.position || '').trim() || 'Untitled vacancy',
        company: String(item.company?.name || '').trim() || 'DevKG employer',
        location: [city, country].filter(Boolean).join(', ') || (remote ? 'Remote' : 'Kyrgyzstan'),
        url: `https://devkg.com${item.path || `/ru/vakansiya-${item.slug}`}`,
        source: 'devkg',
        remote,
        tags: ['DevKG', 'Kyrgyzstan', ...(Array.isArray(item.tags) ? item.tags : [])].slice(0, 8),
        postedAt: new Date(item.publishedAt).toISOString(),
        employmentType: DEVKG_EMPLOYMENT[item.dayActivity] || undefined,
        seniority: DEVKG_SENIORITY[item.experience] || undefined,
        salaryMin,
        salaryMax,
        salaryCurrency: hasSalary ? item.currency || undefined : undefined,
        salaryPeriod: hasSalary && item.salary === 'MONTHLY' ? 'month' : undefined,
        description: String(item.description || '').slice(0, DESC_MAX),
      }
    })
}

export async function fetchDevKg(q: string): Promise<Job[]> {
  if (process.env.DEVKG_SOURCE === 'off') return []
  const run = await crawlStandardJobBoard({
    key: 'source:devkg',
    fetchPage: (page) => fetchText(`${DEVKG_API_URL}?page=${page}`, { 'X-Locale': 'ru', Accept: 'application/json' }),
    parsePage: (raw) => parseDevKgPage(raw),
  })
  const jobs = run.jobs

  if (!q.trim()) return jobs
  const needle = q.toLocaleLowerCase('ru')
  return jobs.filter((job) =>
    `${job.title} ${job.company} ${job.description || ''}`.toLocaleLowerCase('ru').includes(needle),
  )
}

export { isLikelyTelegramVacancy } from '../../vacancies/sources/telegramVacancyClassifier'
