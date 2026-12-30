import { BoundedTtlCache } from '../../utils/support/boundedTtlCache'

/**
 * Runs queued tasks one at a time. Aggregates over the vacancy table can take
 * longer than a request lives, so they share one slot (one pool connection)
 * instead of starving the list query.
 */
export function createSerialLane(maxQueued = 20) {
  let tail: Promise<unknown> = Promise.resolve()
  let queued = 0
  return function run<T>(task: () => Promise<T>): Promise<T> | null {
    if (queued >= maxQueued) return null
    queued += 1
    const result = tail.then(task).finally(() => { queued -= 1 })
    tail = result.catch(() => {})
    return result
  }
}

type Options = {
  freshMs: number
  staleMs: number
  maxEntries: number
  lane: ReturnType<typeof createSerialLane>
  onError: (error: Error) => void
}

/**
 * Stale-while-revalidate cache with a bounded wait. `get` returns the fresh
 * value, or the last known one while a single refresh runs behind it. With
 * nothing cached it waits at most `waitMs` and then returns undefined; the
 * computation carries on and serves the next request.
 */
export function createBackgroundCache<V>(options: Options) {
  const fresh = new BoundedTtlCache<string, V>({ maxEntries: options.maxEntries, defaultTtlMs: options.freshMs })
  const stale = new BoundedTtlCache<string, V>({ maxEntries: options.maxEntries, defaultTtlMs: options.staleMs })
  const running = new Map<string, Promise<V | undefined>>()
  let generation = 0

  function refresh(key: string, compute: () => Promise<V>): Promise<V | undefined> {
    const active = running.get(key)
    if (active) return active
    const startedIn = generation
    const queued = options.lane(compute)
    if (!queued) return Promise.resolve(undefined)
    const task = queued
      .then((value) => {
        if (startedIn === generation) {
          fresh.set(key, value)
          stale.set(key, value)
        }
        return value
      })
      .catch((error) => {
        options.onError(error as Error)
        return undefined
      })
      .finally(() => running.delete(key))
    running.set(key, task)
    return task
  }

  return {
    /** Data changed: recompute on the next read, but keep answering with the last value meanwhile. */
    expire() {
      fresh.clear()
    },
    /** Data was erased: nothing computed before may be served again. */
    clear() {
      fresh.clear()
      stale.clear()
      generation += 1
    },
    async get(key: string, compute: () => Promise<V>, waitMs: number): Promise<V | undefined> {
      const current = fresh.get(key)
      if (current !== undefined) return current
      const task = refresh(key, compute)
      const previous = stale.get(key)
      if (previous !== undefined) return previous
      let timer: ReturnType<typeof setTimeout> | undefined
      const deadline = new Promise<undefined>((resolve) => { timer = setTimeout(resolve, waitMs, undefined) })
      try {
        return await Promise.race([task, deadline])
      } finally {
        clearTimeout(timer)
      }
    },
  }
}
