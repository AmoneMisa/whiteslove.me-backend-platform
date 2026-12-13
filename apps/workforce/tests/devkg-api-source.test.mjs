import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

import { parseDevKgPage } from '../server/utils/sources/sources.ts'

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8')

// Shape of https://devkg.com/api/jobs?page=1 with `X-Locale: ru` (Dec 2026).
const page = (items) => JSON.stringify({ success: true, result: { items, meta: { total: items.length, page: 1, limit: 20, pages: 1 } } })
const posting = {
  id: 22720,
  slug: 'sistemnyy-administrator-zao-ekoislamikbank-22961',
  position: 'Системный администратор',
  description: 'Чем предстоит заниматься:\n- Администрировать Linux и Windows Server.\n\nУсловия:\n- График работы 5/2',
  type: 'OFFICE',
  salary: 'MONTHLY',
  dayActivity: 'FULLTIME',
  experience: 'MIDDLE',
  priceFrom: 70000,
  priceTo: 0,
  currency: 'KGS',
  city: 'Бишкек',
  country: 'KG',
  tags: ['devops'],
  publishedAt: '2026-12-12T06:44:07.164Z',
  archived: false,
  company: { id: 2236, name: 'ЗАО ЭкоИсламикБанк' },
  path: '/ru/vakansiya-sistemniy-administrator-zao-ekoislamikbank-22720',
}

test('a DevKG API posting keeps its own date, salary, level and Russian page', () => {
  const [job] = parseDevKgPage(page([posting]))
  assert.equal(job.id, 'devkg-22720')
  assert.equal(job.title, 'Системный администратор')
  assert.equal(job.company, 'ЗАО ЭкоИсламикБанк')
  assert.equal(job.location, 'Бишкек, Kyrgyzstan')
  assert.equal(job.url, 'https://devkg.com/ru/vakansiya-sistemniy-administrator-zao-ekoislamikbank-22720')
  assert.equal(job.postedAt, '2026-12-12T06:44:07.164Z')
  assert.equal(job.remote, false)
  assert.equal(job.employmentType, 'full-time')
  assert.equal(job.seniority, 'middle')
  // `priceTo: 0` means "from 70 000", not a range ending at zero.
  assert.equal(job.salaryMin, 70000)
  assert.equal(job.salaryMax, undefined)
  assert.equal(job.salaryCurrency, 'KGS')
  assert.equal(job.salaryPeriod, 'month')
  assert.deepEqual(job.tags, ['DevKG', 'Kyrgyzstan', 'devops'])
})

test('remote, unpriced and unlevelled DevKG postings stay unknown where the API says nothing', () => {
  const [job] = parseDevKgPage(page([{
    ...posting,
    id: 32030,
    type: 'OFFICE_AND_REMOTE',
    salary: null,
    dayActivity: null,
    experience: null,
    priceFrom: null,
    priceTo: null,
    currency: 'USD',
    city: null,
    country: null,
  }]))
  assert.equal(job.remote, true)
  assert.equal(job.location, 'Remote')
  assert.equal(job.employmentType, undefined)
  assert.equal(job.seniority, undefined)
  assert.equal(job.salaryMin, undefined)
  assert.equal(job.salaryCurrency, undefined)
  assert.equal(job.salaryPeriod, undefined)
})

test('an empty DevKG page past the end parses to no jobs, and archived postings are skipped', () => {
  assert.deepEqual(parseDevKgPage(page([])), [])
  assert.deepEqual(parseDevKgPage(page([{ ...posting, archived: true }])), [])
})

test('DevKG pages its JSON API through the shared crawler, not the removed RSS feed', async () => {
  const source = await read('server/utils/sources/sources.ts')
  assert.doesNotMatch(source, /devkg\.com\/rss/)
  assert.match(source, /key: 'source:devkg',\s+fetchPage: \(page\) => fetchText\(`\$\{DEVKG_API_URL\}\?page=\$\{page\}`/)
})

test('enrichment keeps the level DevKG states instead of guessing from the text', async () => {
  const { enrichJob } = await import('../server/vacancies/domain/enrich.ts')
  const [job] = parseDevKgPage(page([posting]))
  assert.equal(enrichJob(job).seniority, 'middle')
  const [unlevelled] = parseDevKgPage(page([{ ...posting, experience: null }]))
  assert.equal(enrichJob(unlevelled).seniority, null)
})
