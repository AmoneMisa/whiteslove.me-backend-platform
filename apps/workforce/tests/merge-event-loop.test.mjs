import assert from 'node:assert/strict'
import test from 'node:test'

const { prepareFetchedJobs } = await import('../server/vacancies/application/jobsSourceRefresh.ts')
const { eventLoopYielder } = await import('../server/utils/support/eventLoopYield.ts')

test('a short loop never waits on the event loop', () => {
  const yieldNow = eventLoopYielder(1_000)
  assert.equal(yieldNow(), undefined)
})

test('preparing a large fetch lets timers (lease heartbeat, task deadline) run', async () => {
  const now = Date.now()
  const jobs = Array.from({ length: 80 }, (_, index) => ({
    id: `companies-community-test-${index}`,
    title: `Senior Backend Engineer ${index}`,
    company: 'Example Ltd',
    location: 'Remote',
    url: `https://example.test/remote-job/senior-backend-engineer-${index}`,
    source: 'companies',
    remote: true,
    tags: ['Example'],
    postedAt: new Date(now - 3_600_000).toISOString(),
    description: 'Full time remote role. Node.js, TypeScript, PostgreSQL, Kubernetes. Flexible schedule, project work.',
  }))

  let ticks = 0
  const timer = setInterval(() => { ticks += 1 }, 5)
  const started = performance.now()
  const { incoming, closed } = await prepareFetchedJobs(jobs, now)
  const elapsed = performance.now() - started
  clearInterval(timer)

  assert.equal(incoming.size, 80)
  assert.equal(closed.length, 0)
  // Without yielding the interval cannot fire at all until the loop ends.
  if (elapsed > 200) assert.ok(ticks >= Math.floor(elapsed / 200), `ticks=${ticks} in ${Math.round(elapsed)}ms`)
})
