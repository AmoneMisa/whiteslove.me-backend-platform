import assert from 'node:assert/strict'
import test from 'node:test'
import { createBackgroundCache, createSerialLane } from '../server/jobs/infrastructure/backgroundCache.ts'

const cache = (lane = createSerialLane(), errors = []) => createBackgroundCache({
  freshMs: 20,
  staleMs: 60_000,
  maxEntries: 5,
  lane,
  onError: (error) => errors.push(error.message),
})

const later = (value, ms) => () => new Promise((resolve) => setTimeout(resolve, ms, value))

test('a slow aggregate does not hold the request and serves the next one', async () => {
  const values = cache()
  assert.equal(await values.get('a', later(1, 30), 5), undefined)
  await later(null, 40)()
  assert.equal(await values.get('a', later(2, 200), 5), 1)
})

test('aggregates run one at a time and the queue is bounded', async () => {
  const lane = createSerialLane(2)
  let active = 0
  let peak = 0
  const task = async () => {
    peak = Math.max(peak, ++active)
    await later(null, 10)()
    active -= 1
  }
  const first = lane(task)
  const second = lane(task)
  assert.equal(lane(task), null)
  await Promise.all([first, second])
  assert.equal(peak, 1)
})

test('a failed refresh is reported and can be retried', async () => {
  const errors = []
  const values = cache(createSerialLane(), errors)
  assert.equal(await values.get('a', async () => { throw new Error('boom') }, 50), undefined)
  assert.deepEqual(errors, ['boom'])
  assert.equal(await values.get('a', async () => 3, 50), 3)
})
