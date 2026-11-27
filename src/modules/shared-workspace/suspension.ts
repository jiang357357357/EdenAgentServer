import { createDeadline, waitForSignal } from '../../foundation/deadline.ts'

/** Separate the time callers wait from the lifetime of the client being drained. */
export class SharedSuspension {
  private task: Promise<void> | undefined
  private readiness: Promise<void> | undefined
  private retry: (() => Promise<void>) | undefined

  start(suspend: () => Promise<void>): Promise<void> {
    if (this.task) return this.task
    this.retry = suspend
    const deadline = createDeadline(15_000, '共享资料库仍在停止上一轮同步，请稍后重试')
    const task = Promise.resolve().then(suspend)
      .then(() => { this.retry = undefined; this.readiness = undefined })
      .finally(() => { deadline.clear(); this.task = undefined })
    this.task = task
    this.readiness = waitForSignal(task, deadline.signal)
    void this.readiness.catch(() => {})
    return task
  }

  wait(): Promise<void> {
    // A failed drain can be retried, while a timed-out drain still in flight retains ownership.
    if (!this.task && this.retry) this.start(this.retry)
    return this.readiness ?? Promise.resolve()
  }
  complete(): Promise<void> { return this.task ?? Promise.resolve() }
}
