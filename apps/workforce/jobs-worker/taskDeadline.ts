/**
 * The worker runs queue tasks one at a time and renews the lease for as long as a task runs, so a task that never
 * settles (a request or query that hangs, a crawl that never reaches its end) stops all ingestion while the process
 * still looks healthy. This deadline is a failure condition, not a crawl boundary: the task is failed and retried.
 */
export class TaskDeadlineError extends Error {
  constructor(deadlineMs: number) {
    super(`task exceeded the ${Math.round(deadlineMs / 1000)}s execution deadline`)
    this.name = 'TaskDeadlineError'
  }
}

/** Rejects when `work` has not settled in time. `deadlineMs <= 0` means no deadline. */
export async function withTaskDeadline<T>(work: Promise<T>, deadlineMs: number): Promise<T> {
  if (deadlineMs <= 0) return work
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TaskDeadlineError(deadlineMs)), deadlineMs)
  })
  try {
    return await Promise.race([work, deadline])
  } finally {
    clearTimeout(timer)
  }
}
