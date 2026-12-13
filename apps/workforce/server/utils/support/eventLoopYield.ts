/**
 * A long synchronous loop (enriching ~100k fetched vacancies takes tens of minutes) starves every timer in the
 * worker: the queue lease heartbeat stops and the task deadline cannot fire. Call the returned function inside the
 * loop; it gives the event loop a turn once `budgetMs` of uninterrupted work has passed, so a short loop pays nothing.
 */
export function eventLoopYielder(budgetMs = 50): () => Promise<void> | undefined {
  let sliceStart = performance.now()
  return () => {
    if (performance.now() - sliceStart < budgetMs) return undefined
    return new Promise<void>((resolve) => {
      setImmediate(() => {
        sliceStart = performance.now()
        resolve()
      })
    })
  }
}
