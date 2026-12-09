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
