import assert from 'node:assert/strict'
import test from 'node:test'
import { postedAt } from '../server/utils/sources/communityJobBoardSources.ts'

test('Unix-second pubDate (Himalayas) is read as that moment, not guessed from the text', () => {
  const seconds = Math.floor(Date.now() / 1000) - 3600
  const expected = new Date(seconds * 1000).toISOString()
  assert.equal(postedAt(seconds, 'Apply by Nov 12'), expected)
  assert.equal(postedAt(String(seconds), 'Apply by Nov 12'), expected)
})

test('Unix-millisecond values are accepted too', () => {
  const ms = Date.now() - 3_600_000
  assert.equal(postedAt(ms), new Date(ms).toISOString())
})

test('a posting date in the future is replaced by the current time', () => {
  const future = new Date(Date.now() + 200 * 86_400_000).toISOString()
  const result = Date.parse(postedAt(future))
  assert.ok(Math.abs(result - Date.now()) < 5_000)
})

test('ISO dates in the past are kept', () => {
  assert.equal(postedAt('2026-11-01T10:00:00.000Z'), '2026-11-01T10:00:00.000Z')
})

test('a relative date value is read before the free text', () => {
  const result = Date.parse(postedAt('23 Weeks Ago', 'Full Time 40 hours'))
  const expected = Date.now() - 23 * 7 * 86_400_000
  assert.ok(Math.abs(result - expected) < 5_000)
})

test('DailyRemote cards keep their date in data-posted and it reaches postedAt', async () => {
  const { COMMUNITY_JOB_BOARDS, parseBoardPage } = await import('../server/utils/sources/communityJobBoardSources.ts')
  const board = COMMUNITY_JOB_BOARDS.find((item) => item.key === 'dailyremote')
  const card = (id, title, posted) => `
    <article class="lst-card js-card" data-id="${id}">
      <h2 class="lst-card__title"><a href="/remote-job/${title.toLowerCase().replace(/\s+/g, '-')}-${id}" target="_blank">${title}</a></h2>
      <div class="lst-card__byline"><span>Full Time</span> <span class="lst-card__dot">&middot;</span>
        <span class="lst-card__posted" data-posted="${posted}"></span></div>
    </article>`
  const nav = '<a href="/job-titles">Search jobs by job title</a><a href="/tools/job-application-tracker">Job application tracker</a>'
  const html = nav + card(1, 'Senior Backend Engineer', '1 Hour Ago') + card(2, 'Customer Support Representative', '23 Weeks Ago') + nav
  const jobs = parseBoardPage(html, board, 'https://dailyremote.com/?page=2')
  assert.equal(jobs.length, 2)
  const age = (job) => (Date.now() - Date.parse(job.postedAt)) / 86_400_000
  const backend = jobs.find((job) => job.title === 'Senior Backend Engineer')
  const support = jobs.find((job) => job.title === 'Customer Support Representative')
  assert.ok(age(backend) < 0.1, backend.postedAt)
  assert.ok(Math.abs(age(support) - 161) < 0.1, support.postedAt)
})
