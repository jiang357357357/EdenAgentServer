import { logDiagnostic } from '../logging/index.ts'
import type { JobInfo } from '@eden/api'
import type { JobRepository } from './repository.ts'

export class DeferredJob extends Error {}
export type JobHandler = (job: JobInfo) => void

export class JobScheduler {
  private timer: ReturnType<typeof setTimeout> | undefined
  private closed = false
  private started = false
  private failure: string | undefined
  constructor(private readonly repository: JobRepository, private readonly handlers: Record<string, JobHandler>,
    private readonly admitted: () => boolean = () => true, private readonly refreshWakeDuty?: (now: number) => Promise<void>) {}
  get fault(): string | undefined { return this.failure }

  start(): void {
    if (this.started || this.closed) return
    this.repository.recover()
    this.started = true
    this.schedule(0)
  }

  close(): void { this.closed = true; clearTimeout(this.timer) }

  private schedule(delay: number): void {
    this.timer = setTimeout(() => this.pump(), delay)
    this.timer.unref()
  }

  private dispatch(job: JobInfo): void {
    try {
      const handler = Object.hasOwn(this.handlers, job.kind) ? this.handlers[job.kind] : undefined
      if (!handler) throw new Error(`No dispatcher registered for job kind: ${job.kind}`)
      handler(job)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (error instanceof DeferredJob) this.repository.defer(job.id, message)
      else this.repository.fail(job.id, message)
    }
  }

  private async pump(): Promise<void> {
    if (this.closed) return
    if (!this.admitted()) { this.schedule(1000); return }
    try {
      const claimTime = this.refreshWakeDuty ? Date.now() : undefined
      if (claimTime !== undefined) await this.refreshWakeDuty?.(claimTime)
      if (this.closed) return
      if (!this.admitted()) { this.schedule(1000); return }
      this.repository.settleInputs()
      for (let index = 0; index < 32 && !this.closed; index++) {
        const job = this.repository.claim(claimTime)
        if (!job) break
        this.dispatch(job)
      }
      this.schedule(1000)
    } catch (error) {
      this.failure = error instanceof Error ? error.message : String(error)
      this.closed = true
      logDiagnostic({ event: 'job.scheduler.stopped', message: '任务调度器已停止。', error }, 'error')
    }
  }
}
