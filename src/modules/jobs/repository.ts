import { accountFilter, SessionOwnership } from '../accounts/index.ts'
import { replacePendingWake, recoverWakes } from './self-awake-queue.ts'
import { randomUUID } from 'node:crypto'
import { resolveJobOutcome } from './outcome-review.ts'
import { jobScheduleSchema, jobInfoSchema, jobListSchema, jobIdSchema, jobPageSchema } from '@eden/api'
import type { JobSchedule, JobInfo } from '@eden/api'
import type { EdenDatabase } from '@eden/store'
import type { SQLOutputValue } from 'node:sqlite'
import { normalizeWakeOwnership } from './wake-ownership.ts'

/** Jobs dispatch durable inputs/notifications; external effects require a separate durable receipt ledger. */
export class JobRepository {
  constructor(private readonly database: EdenDatabase, private readonly externalSelfAwake = false,
    private readonly selfAwakeEnabled: () => boolean = () => true, private readonly dutyRole?: () => string | null) {}

  canSelfAwake(): boolean { return this.selfAwakeEnabled() }
  runningCount(): number { return Number(this.database.connection.prepare("SELECT count(*) AS count FROM jobs WHERE state='running'").get()?.count ?? 0) }
  usesExternalSelfAwake(): boolean { return this.externalSelfAwake }

  schedule(value: JobSchedule): JobInfo { return this.database.transaction(() => this.scheduleInTransaction(value)) }
  byKey(key: string): JobInfo | undefined {
    const row = this.database.connection.prepare('SELECT id FROM jobs WHERE operation_key=?').get(key)
    return row ? this.read(String(row.id)) : undefined
  }
  latestWakePlan(sessionId: string, parentJobId: string) {
    const row = this.database.connection.prepare(`SELECT * FROM jobs WHERE kind='self_awake' AND session_id=? AND causation_id=?
      ORDER BY created_at DESC,id DESC LIMIT 1`).get(sessionId, parentJobId)
    if (!row) return null
    const job = fromRow(row)
    const payload = job.payload && typeof job.payload === 'object' && !Array.isArray(job.payload) ? job.payload : {}
    return { id: job.id, dueAt: job.dueAt, createdAt: job.createdAt, state: job.state,
      reason: typeof payload.prompt === 'string' ? payload.prompt : '' }
  }

  resolveOutcome(id: string, expectedUpdatedAt: number, decision: 'completed' | 'cancelled', note: string): JobInfo {
    return this.database.transaction(() => this.resolveOutcomeInTransaction(id, expectedUpdatedAt, decision, note))
  }

  resolveOutcomeInTransaction(id: string, expectedUpdatedAt: number, decision: 'completed' | 'cancelled', note: string): JobInfo {
    this.owningTransaction()
    this.read(id)
    resolveJobOutcome(this.database, id, expectedUpdatedAt, decision, note)
    return this.read(id)
  }

  scheduleInTransaction(value: JobSchedule): JobInfo {
    this.owningTransaction()
    const input = jobScheduleSchema.parse(value)
    if (['self_awake', 'connector.event'].includes(input.kind) && !input.sessionId) throw new Error('Self-awake requires a target session')
    if (['self_awake', 'connector.event'].includes(input.kind)) input.payload = wakePayload(input.payload)
    if (input.sessionId) new SessionOwnership(this.database).assert(input.sessionId)
    normalizeWakeOwnership(this.database, input)
    const existing = this.database.connection.prepare('SELECT * FROM jobs WHERE operation_key=?').get(input.key)
    if (existing) {
      const job = fromRow(existing)
      if (job.kind !== input.kind || job.sessionId !== input.sessionId || JSON.stringify(job.payload) !== JSON.stringify(input.payload)) throw new Error('Job key belongs to a different operation')
      return job
    }
    const id = randomUUID()
    const previousTime = input.kind === 'self_awake' ? Number(this.database.connection.prepare("SELECT COALESCE(MAX(created_at),0) AS stamp FROM jobs WHERE kind='self_awake' AND session_id=?").get(input.sessionId)?.stamp) : 0
    const now = Math.max(Date.now(), previousTime + 1)
    if (input.kind === 'self_awake') {
      const payload = input.payload && typeof input.payload === 'object' && !Array.isArray(input.payload) ? input.payload : {}
      replacePendingWake(this.database.connection, input.sessionId!, now, typeof payload.roleScope === 'string' ? payload.roleScope : undefined)
    }
    this.database.connection.prepare(`INSERT INTO jobs(id,kind,session_id,due_at,payload_json,operation_key,causation_id,depth,state,attempts,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,'queued',0,?,?)`).run(id, input.kind, input.sessionId, input.dueAt, JSON.stringify(input.payload), input.key, input.causationId, input.depth, now, now)
    return this.read(id)
  }

  read(id: string): JobInfo {
    jobIdSchema.parse({ id })
    const row = this.database.connection.prepare('SELECT * FROM jobs WHERE id=?').get(id)
    if (!row) throw new Error('Job not found in this world')
    if (row.session_id) new SessionOwnership(this.database).assert(String(row.session_id))
    return fromRow(row)
  }

  list(value: unknown = {}): JobInfo[] {
    const input = jobListSchema.parse(value)
    return this.database.connection.prepare(`SELECT * FROM jobs WHERE ${accountFilter(this.database, 'session_id')} AND (? IS NULL OR session_id=?) AND (? IS NULL OR state=?) ORDER BY created_at DESC,id DESC LIMIT ?`)
      .all(input.sessionId ?? null, input.sessionId ?? null, input.state ?? null, input.state ?? null, input.limit).map(fromRow)
  }
  page(value: unknown = {}) {
    const input = jobPageSchema.parse(value), states = input.states ? JSON.stringify(input.states) : null
    const beforeTime = input.before?.createdAt ?? null, beforeId = input.before?.id ?? null
    const rows = this.database.connection.prepare(`SELECT * FROM jobs WHERE ${accountFilter(this.database, 'session_id')} AND (? IS NULL OR session_id=?)
      AND (? IS NULL OR kind=?) AND (? IS NULL OR state IN (SELECT value FROM json_each(?)))
      AND (? IS NULL OR created_at<? OR (created_at=? AND id<?)) ORDER BY created_at DESC,id DESC LIMIT ?`)
      .all(input.sessionId ?? null, input.sessionId ?? null, input.kind ?? null, input.kind ?? null, states, states,
        beforeTime, beforeTime, beforeTime, beforeId, input.limit + 1)
    const items = rows.slice(0, input.limit).map(fromRow), last = items.at(-1)
    return { items, nextCursor: rows.length > input.limit && last ? { createdAt: last.createdAt, id: last.id } : null }
  }

  recover(): void {
    this.database.transaction(() => {
      recoverWakes(this.database.connection, Date.now())
      this.database.connection.prepare("UPDATE jobs SET state='queued',error='Interrupted before durable dispatch',updated_at=? WHERE state='running'").run(Date.now())
    })
  }

  claim(now = Date.now()): JobInfo | undefined {
    return this.database.transaction(() => {
      const row = this.database.connection.prepare(`SELECT candidate.id FROM jobs candidate WHERE candidate.state='queued' AND candidate.due_at<=?
        AND (candidate.session_id IS NULL OR candidate.kind IN ('memo.reminder','memo.reminder.redelivery')
          OR EXISTS(SELECT 1 FROM sessions s WHERE s.id=candidate.session_id AND s.status='active'))
        AND (candidate.kind<>'self_awake' OR ?=0 OR NOT EXISTS(SELECT 1 FROM self_awake_role_members m WHERE m.session_id=candidate.session_id)
          OR EXISTS(SELECT 1 FROM self_awake_role_scopes r WHERE r.scope_key=? AND r.session_id=candidate.session_id))
        AND (candidate.kind NOT IN ('self_awake','connector.event') OR (?=1 AND (candidate.kind='connector.event' OR ?=0 OR json_extract(candidate.payload_json,'$.scheduler')='monos')
          AND NOT EXISTS(SELECT 1 FROM jobs busy LEFT JOIN self_awake_runs r ON r.job_id=busy.id
            WHERE COALESCE(json_extract(busy.payload_json,'$.roleScope'),busy.session_id)
              =COALESCE(json_extract(candidate.payload_json,'$.roleScope'),candidate.session_id) AND busy.kind IN ('self_awake','connector.event')
              AND (busy.state IN ('running','dispatched','unknown') OR r.state IN ('running','awaiting_action','action_running','action_interrupted')))))
        ORDER BY candidate.due_at,candidate.id LIMIT 1`).get(now, Number(Boolean(this.dutyRole)), this.dutyRole?.() ?? null,
          Number(this.canSelfAwake()), Number(this.externalSelfAwake))
      if (!row) return undefined
      this.database.connection.prepare("UPDATE jobs SET state='running',attempts=attempts+1,updated_at=? WHERE id=?").run(now, row.id!)
      return this.read(String(row.id))
    })
  }

  completeInTransaction(id: string, inputId: string | null = null): void {
    this.owningTransaction()
    const result = this.database.connection.prepare("UPDATE jobs SET state=?,input_id=?,error=NULL,updated_at=? WHERE id=? AND state='running'")
      .run(inputId ? 'dispatched' : 'completed', inputId, Date.now(), id)
    if (result.changes !== 1) throw new Error('Job is no longer owned by this dispatcher')
  }

  dispatchExternalInTransaction(id: string): void {
    this.owningTransaction()
    const result = this.database.connection.prepare("UPDATE jobs SET state='dispatched',input_id=NULL,error=NULL,updated_at=? WHERE id=? AND state='running'")
      .run(Date.now(), id)
    if (result.changes !== 1) throw new Error('External job is no longer owned by this dispatcher')
  }

  settleExternalInTransaction(id: string, state: 'completed' | 'failed' | 'unknown' | 'cancelled', error: string | null): void {
    this.owningTransaction()
    const result = this.database.connection.prepare("UPDATE jobs SET state=?,error=?,updated_at=? WHERE id=? AND state='dispatched'")
      .run(state, error?.slice(0, 4000) ?? null, Date.now(), id)
    if (result.changes !== 1) throw new Error('External job no longer awaits its channel receipt')
  }

  externalProgressInTransaction(id: string, error: string): void {
    this.owningTransaction()
    this.database.connection.prepare("UPDATE jobs SET error=?,updated_at=? WHERE id=? AND state='dispatched' AND input_id IS NULL")
      .run(error.slice(0, 4000), Date.now(), id)
  }

  defer(id: string, error: string, delayMs = 30000): void {
    this.database.transaction(() => {
      const current = this.read(id)
      const superseded = current.kind === 'self_awake' && this.database.connection.prepare(`SELECT 1 FROM jobs newer JOIN jobs original ON original.id=?
        WHERE newer.kind='self_awake' AND newer.state='queued' AND COALESCE(json_extract(newer.payload_json,'$.roleScope'),newer.session_id)
          =COALESCE(json_extract(original.payload_json,'$.roleScope'),original.session_id)`).get(id)
      this.database.connection.prepare("UPDATE jobs SET state=?,due_at=?,error=?,updated_at=? WHERE id=? AND state='running'")
        .run(superseded ? 'cancelled' : 'queued', Date.now() + delayMs, superseded ? 'Superseded while dispatch was deferred' : error.slice(0, 4000), Date.now(), id)
    })
  }

  fail(id: string, error: string): void {
    this.database.connection.prepare("UPDATE jobs SET state='failed',error=?,updated_at=? WHERE id=? AND state='running'").run(error.slice(0, 4000), Date.now(), id)
  }

  cancel(id: string): JobInfo {
    const job = this.read(id)
    if (!['queued', 'failed', 'cancelled'].includes(job.state)) throw new Error('Cannot cancel a job that has started dispatch')
    this.database.connection.prepare("UPDATE jobs SET state='cancelled',updated_at=? WHERE id=?").run(Date.now(), id)
    return this.read(id)
  }

  settleInputs(): void {
    this.database.connection.prepare(`UPDATE jobs SET state=CASE (SELECT state FROM inputs WHERE id=jobs.input_id)
      WHEN 'completed' THEN 'completed' WHEN 'cancelled' THEN 'cancelled' ELSE 'failed' END,
      error=CASE (SELECT state FROM inputs WHERE id=jobs.input_id) WHEN 'completed' THEN NULL ELSE COALESCE(
        (SELECT t.error FROM turns t JOIN inputs i ON i.turn_id=t.id WHERE i.id=jobs.input_id),
        'Durable input ended: ' || (SELECT state FROM inputs WHERE id=jobs.input_id)) END,
      updated_at=? WHERE state='dispatched' AND NOT EXISTS(SELECT 1 FROM memo_channel_deliveries d WHERE d.job_id=jobs.id)
      AND EXISTS(SELECT 1 FROM inputs WHERE id=jobs.input_id AND state IN ('completed','failed','interrupted','cancelled'))`).run(Date.now())
  }

  private owningTransaction(): void { if (!this.database.inTransaction) throw new Error('Job dispatch requires an owning transaction') }
}

function fromRow(row: Record<string, SQLOutputValue>): JobInfo {
  return jobInfoSchema.parse({ id: row.id, kind: row.kind, sessionId: row.session_id, dueAt: row.due_at, payload: JSON.parse(String(row.payload_json)),
    key: row.operation_key, causationId: row.causation_id, depth: row.depth, state: row.state, attempts: row.attempts, error: row.error,
    inputId: row.input_id, createdAt: row.created_at, updatedAt: row.updated_at })
}

function wakePayload(value: JobSchedule['payload']): JobSchedule['payload'] {
  const payload = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  return { ...payload, scheduleScope: payload.scheduleScope ?? 'session' }
}
