import { saveShared, type CharacterBank } from './character-bank.ts'
import { toJson, type JsonValue } from '@eden/api'
import type { RuntimeModel } from '@eden/runtime-pi'
import type { PermissionService } from '../permissions/index.ts'
import { extractionApproval } from './extraction-approval.ts'
import { extractMemoryCandidates } from './extraction.ts'
import type { MemoryExtractionRepository, MemoryExtractionJob } from './extraction-repository.ts'
import type { MemoryExtractionCommitRepository } from './extraction-commit-repository.ts'

interface ExtractionExecution {
  batch?: boolean
  bank?: CharacterBank
  resolve(job: MemoryExtractionJob, signal: AbortSignal): Promise<RuntimeModel>
  record(job: MemoryExtractionJob, snapshot: JsonValue): Promise<void>
}

/** A bounded executor. Scheduling policy decides when to start or resume saved candidates. */
export class MemoryExtractionRunner {
  private readonly active = new Map<string, { controller: AbortController; task: Promise<number[]> }>()
  private closed = false
  constructor(private readonly jobs: MemoryExtractionRepository, private readonly commits: MemoryExtractionCommitRepository,
    private readonly permissions: PermissionService, private readonly execution: ExtractionExecution, private readonly concurrency = 2) {
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) throw new Error('Invalid extraction concurrency')
  }

  private readonly batchMembers = new Set<string>()
  isRunning(id: string) { return this.batchMembers.has(id) }

  run(id: string, signal: AbortSignal): Promise<number[]> {
    if (this.closed) return Promise.reject(new Error('Memory extraction runner is closed'))
    const running = this.active.get(id)
    if (running) return running.task
    if (this.active.size >= this.concurrency) return Promise.reject(new Error('Memory extraction runner is busy'))
    const controller = new AbortController()
    const combined = AbortSignal.any([signal, controller.signal])
    const task = Promise.resolve().then(() => this.execute(id, combined))
    this.active.set(id, { controller, task })
    void task.then(() => this.active.delete(id), () => this.active.delete(id))
    return task
  }

  private async execute(id: string, signal: AbortSignal): Promise<number[]> {
    signal.throwIfAborted()
    const job = this.jobs.read(id)
    if (job.state === 'completed') return job.savedIds
    const batch = job.state === 'queued' ? await this.extract(job, signal) : [job]
    for (const entry of batch) this.batchMembers.add(entry.id)
    const ids: number[] = []
    const failures: unknown[] = []
    // Finish empty entries before any interactive approval can block the batch.
    for (const entry of batch.sort((a, b) => a.candidates.length - b.candidates.length)) {
      try {
        const saved = await this.approve(entry, signal)
        if (entry.id === id) ids.push(...saved)
      } catch (error) { failures.push(error) } finally { this.batchMembers.delete(entry.id) }
    }
    if (failures.length) throw failures[0]
    return ids
  }

  private async approve(job: MemoryExtractionJob, signal: AbortSignal) {
    if (job.state !== 'candidates') throw new Error(`Memory extraction cannot run from ${job.state}`)
    signal.throwIfAborted()
    const bank = this.execution.bank && this.jobs.singleApp(job) ? this.execution.bank : undefined
    const approval = extractionApproval(job, !!bank)
    const approvalId = approval.details.candidates.length ? await this.permissions.requestWithId({
      sessionId: job.sessionId, turnId: job.turnId, callId: `memory-extraction:${job.id}`, signal,
    }, approval.capability, approval.resource, toJson(approval.details)) : undefined
    signal.throwIfAborted()
    if (bank && approvalId) {
      const { candidates } = this.commits.verify(job.id, approvalId, true)
      const ids = await saveShared(bank, job.sessionId, job.actorId, job.scopeKey, candidates, signal, job.id)
      return this.commits.commit(job.id, approvalId, ids)
    }
    return this.commits.commit(job.id, approvalId)
  }

  private async extract(job: MemoryExtractionJob, signal: AbortSignal) {
    const model = await this.execution.resolve(job, signal)
    signal.throwIfAborted()
    const batch = this.execution.batch ? this.jobs.claimBatch(job) : [this.jobs.claim(job.id)].filter(entry => entry !== undefined)
    if (!batch.length && this.execution.batch) return []
    if (!batch.length) throw new Error('Memory extraction could not be claimed')
    try {
      const turns = batch.map(entry => ({ ...this.jobs.modelSource(entry), actionEvidence: this.jobs.actionEvidence(entry) }))
      const candidates = await extractMemoryCandidates({ model, ...turns[0]!, turns, signal,
        record: snapshot => this.execution.record(job, snapshot) })
      signal.throwIfAborted()
      return this.jobs.saveBatch(batch, batch.map((_, turn) =>
        candidates.filter(candidate => batch.length === 1 || candidate.turn === turn)))
    } catch (error) {
      for (const entry of batch) this.jobs.fail(entry.id, error instanceof Error ? error.message : String(error), signal.aborted)
      throw error
    }
  }

  async close(): Promise<void> {
    this.closed = true
    const pending = [...this.active.values()]
    for (const { controller } of pending) controller.abort(new Error('Memory extraction host is closing'))
    await Promise.allSettled(pending.map(item => item.task))
  }
}
