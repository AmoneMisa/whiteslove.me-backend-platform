import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

import { TaskDeadlineError, withTaskDeadline } from '../jobs-worker/taskDeadline.ts'

const worker = await readFile(new URL('../jobs-worker/worker.ts', import.meta.url), 'utf8')

test('a task that never settles is rejected at the deadline', async () => {
  await assert.rejects(withTaskDeadline(new Promise(() => {}), 20), TaskDeadlineError)
})

test('a task that settles in time keeps its result and its own error', async () => {
  assert.equal(await withTaskDeadline(Promise.resolve('ok'), 1_000), 'ok')
  await assert.rejects(withTaskDeadline(Promise.reject(new Error('upstream 500')), 1_000), /upstream 500/)
})

test('a zero deadline never rejects on its own', async () => {
  assert.equal(await withTaskDeadline(new Promise((resolve) => setTimeout(resolve, 30, 'late')), 0), 'late')
})

test('the worker fails the stuck task before restarting', () => {
  assert.match(worker, /withTaskDeadline\(executeTask\(task\), TASK_DEADLINE_MS\)/)
  assert.match(worker, /failJobsQueueTask\(\{[\s\S]*?error instanceof TaskDeadlineError[\s\S]*?process\.exit\(1\)/)
})
