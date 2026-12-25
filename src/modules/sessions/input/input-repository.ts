import { parseStoredIdentity } from '@eden/store'
import { randomUUID } from 'node:crypto'
import { jsonValue } from '@eden/api'
import type { JsonValue } from '@eden/api'
import type { EdenDatabase } from '@eden/store'
import type { SessionInput, AcceptedInput } from '../contracts.ts'
import { SessionEvents } from '../session-events.ts'
import { sessionStorage } from '../session-storage.ts'
import { companionBatch, commitPrefix } from './companion-batch.ts'
import { inputCompletion } from './input-completion.ts'

const conversationalQueue = `i.session_id=? AND i.kind='prompt'
  AND json_type(i.metadata_json,'$.job') IS NULL AND json_type(i.metadata_json,'$.sourceChannel') IS NULL`
const textOnly = `length(trim(i.text))>0 AND COALESCE(json_array_length(i.metadata_json,'$.attachments'),0)=0`

export class InputRepository {
  constructor(private readonly database: EdenDatabase, private readonly events: SessionEvents) {}

  pendingSessions(): string[] {
    return this.database.connection.prepare("SELECT DISTINCT session_id FROM inputs WHERE state='queued'").all().map(row => String(row.session_id))
  }

  pendingJob(sessionId: string): { id: string; kind: string } | undefined {
    const row = this.database.connection.prepare(`SELECT id,json_extract(metadata_json,'$.job.kind') AS job_kind
      FROM inputs WHERE session_id=? AND state='queued' ORDER BY created_at,rowid LIMIT 1`).get(sessionId)
    return typeof row?.job_kind === 'string' ? { id: String(row.id), kind: row.job_kind } : undefined
  }

  interruptedSessions(): string[] {
    return this.database.connection.prepare("SELECT DISTINCT session_id FROM inputs WHERE state='running'").all().map(row => String(row.session_id))
  }

  hasPending(sessionId: string): boolean {
    return Boolean(this.database.connection.prepare("SELECT 1 FROM inputs WHERE session_id=? AND state='queued' LIMIT 1").get(sessionId))
  }

  isRunningPrompt(sessionId: string, turnId: string): boolean {
    return Boolean(this.database.connection.prepare("SELECT 1 FROM inputs WHERE session_id=? AND turn_id=? AND state='running' AND kind='prompt'").get(sessionId, turnId))
  }

  queuedMessages(sessionId: string) {
    return this.database.connection.prepare(`SELECT i.id,substr(i.text,1,240) AS text,${textOnly} AS can_send_now,
      COALESCE(s.state IN ('accepted','injected'),0) AS scheduled FROM inputs i
      LEFT JOIN input_signals s ON s.id=i.id AND s.kind='queued_steer'
      WHERE ${conversationalQueue} AND i.state='queued' ORDER BY i.created_at,i.rowid`).all(sessionId)
      .map(row => ({ inputId: String(row.id), text: String(row.text), immediate: row.can_send_now === 1, scheduled: row.scheduled === 1 }))
  }

  queuedText(sessionId: string, inputId: string): string | undefined {
    const row = this.database.connection.prepare(`SELECT i.text FROM inputs i WHERE ${conversationalQueue} AND i.id=? AND ${textOnly}
      AND (i.state='queued' OR (i.state='completed' AND EXISTS (SELECT 1 FROM input_signals s
        WHERE s.id=i.id AND s.kind='queued_steer' AND s.state='consumed')))`).get(sessionId, inputId)
    return row && String(row.text)
  }

  stateForInput(sessionId: string, inputId: string): { turnId: string; state: string } | undefined {
    const row = this.database.connection.prepare('SELECT turn_id,state FROM inputs WHERE session_id=? AND id=?')
      .get(sessionId, inputId)
    return row && { turnId: String(row.turn_id), state: String(row.state) }
  }

  cancelInput(sessionId: string, inputId: string, scope: 'any' | 'queued-chat' = 'any'): string | undefined {
    const result = this.database.transaction(() => {
      const where = scope === 'queued-chat'
        ? `${conversationalQueue} AND i.state='queued' AND NOT EXISTS (SELECT 1 FROM input_signals s
          WHERE s.id=i.id AND s.kind='queued_steer' AND s.state IN ('accepted','injected'))`
        : "i.session_id=? AND i.state IN ('queued','running')"
      const row = this.database.connection.prepare(`SELECT i.turn_id FROM inputs i WHERE ${where} AND i.id=?`).get(sessionId, inputId)
      if (!row) return undefined
      this.database.connection.prepare("UPDATE inputs SET state='cancelled' WHERE id=?").run(inputId)
      return { turn: String(row.turn_id), event: this.events.insert(sessionId, String(row.turn_id), 'input.cancelled', { inputId, reason: 'Cancelled by sender' }) }
    })
    if (result) this.events.publish(result.event)
    return result?.turn
  }

  cancelQueued(sessionId: string): number {
    const events = this.database.transaction(() => {
      const rows = this.database.connection.prepare("SELECT id,turn_id FROM inputs WHERE session_id=? AND state='queued'").all(sessionId)
      if (!rows.length) return []
      this.database.connection.prepare("UPDATE inputs SET state='cancelled' WHERE session_id=? AND state='queued'").run(sessionId)
      return rows.map(row => this.events.insert(sessionId, String(row.turn_id), 'input.cancelled', {
        inputId: String(row.id), reason: 'Session stopped by user',
      }))
    })
    for (const event of events) this.events.publish(event)
    return events.length
  }

  enqueue(sessionId: string, text: string, idempotencyKey: string, metadata: JsonValue = {}, kind: 'prompt' | 'compact' = 'prompt', environmentUpdate?: JsonValue, onCommit?: (input: AcceptedInput) => void): AcceptedInput {
    const result = this.database.transaction(() => {
      const old = this.database.connection.prepare('SELECT * FROM inputs WHERE session_id=? AND idempotency_key=?').get(sessionId, idempotencyKey)
      if (old) {
        if (old.text !== text || old.metadata_json !== JSON.stringify(metadata) || old.kind !== kind) throw new Error('Idempotency key already used for a different input')
        const accepted = { sessionId, turnId: String(old.turn_id), inputId: String(old.id), state: String(old.state) }
        onCommit?.(accepted)
        return { accepted }
      }
      const id = randomUUID()
      const turnId = randomUUID()
      this.database.connection.prepare('INSERT INTO inputs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(id, sessionId, turnId, idempotencyKey, text, 'queued', Date.now(), JSON.stringify(metadata), kind)
      onCommit?.({ sessionId, turnId, inputId: id, state: 'queued' })
      const environmentEvent = environmentUpdate === undefined ? undefined : this.events.insert(sessionId, turnId, 'session.metadata.updated', environmentUpdate)
      const changedEvent = environmentUpdate === undefined ? undefined : this.events.insert(sessionId, turnId, 'session.environment_updated', environmentUpdate)
      return {
        environmentEvent, changedEvent,
        accepted: { sessionId, turnId, inputId: id, state: 'queued' },
        event: this.events.insert(sessionId, turnId, 'input.queued', { text, inputId: id, kind, metadata }),
      }
    })
    if (result.environmentEvent) this.events.publish(result.environmentEvent)
    if (result.changedEvent) this.events.publish(result.changedEvent)
    if (result.event) this.events.publish(result.event)
    return result.accepted
  }

  batchDelay(sessionId: string): number {
    return companionBatch(this.database, sessionId)?.delay ?? 0
  }

  claim(sessionId: string, expectedInputId?: string, combine = false): SessionInput | undefined {
    const result = sessionStorage('待执行输入读取失败', () => this.database.transaction(() => {
      const group = combine ? companionBatch(this.database, sessionId)?.batch : undefined
      const row = group?.at(-1) ?? this.database.connection.prepare("SELECT * FROM inputs WHERE session_id=? AND state='queued' ORDER BY created_at, rowid LIMIT 1").get(sessionId)
      if (!row || (expectedInputId !== undefined && (group?.[0]?.id ?? row.id) !== expectedInputId)) return undefined
      const input: SessionInput = { id: String(row.id), sessionId, turnId: String(row.turn_id), text: String(row.text), state: 'running',
        metadata: jsonValue.parse(parseStoredIdentity(String(row.metadata_json))), kind: row.kind === 'compact' ? 'compact' : 'prompt' }
      const prefix = group?.slice(0, -1) ?? []
      const events = prefix.flatMap(item => commitPrefix(this.database, this.events, sessionId, item, input.turnId))
      if (prefix.length) input.batchPrefix = prefix.map(item => String(item.text))
      const now = Date.now()
      this.database.connection.prepare("UPDATE inputs SET state='running' WHERE id=?").run(input.id)
      this.database.connection.prepare('INSERT INTO turns VALUES (?, ?, ?, ?, ?, ?)').run(input.turnId, sessionId, 'running', null, now, now)
      events.push(this.events.insert(sessionId, input.turnId, 'turn.started', { inputId: input.id }))
      return { input, events }
    }))
    if (result) for (const event of result.events) this.events.publish(event)
    return result?.input
  }

  finish(input: SessionInput, error?: string, cancelledByUser = false): void {
    const cancelled = this.database.connection.prepare('SELECT state FROM inputs WHERE id=?').get(input.id)?.state === 'cancelled'
    const completion = inputCompletion(error, cancelled, cancelledByUser)
    const events = sessionStorage('会话结束状态提交失败', () => this.database.transaction(() => {
      this.database.connection.prepare('UPDATE inputs SET state=? WHERE id=?').run(completion.state, input.id)
      this.database.connection.prepare('UPDATE turns SET state=?, error=?, updated_at=? WHERE id=?').run(completion.state, completion.error, Date.now(), input.turnId)
      this.database.connection.prepare('UPDATE sessions SET updated_at=? WHERE id=?').run(Date.now(), input.sessionId)
      const timing = completion.completed ? this.completedTiming(input) : {}
      const shared = this.database.connection.prepare('SELECT 1 FROM qq_shared_rooms WHERE session_id=?').get(input.sessionId)
      const reason = completion.reason
      const recovery = reason ? [...this.interruptOperations(input, reason), ...(shared ? [] : this.holdQueuedEvents(input.sessionId, reason))] : []
      const event = this.events.insert(input.sessionId, input.turnId, completion.event, {
        inputId: input.id, reason: reason ?? null, ...timing,
      })
      return [...recovery, event]
    }))
    for (const event of events) this.events.publish(event)
  }

  holdQueued(sessionId: string, reason: string): void {
    const events = sessionStorage('待执行输入暂停失败', () => this.database.transaction(() => this.holdQueuedEvents(sessionId, reason)))
    for (const event of events) this.events.publish(event)
  }

  private completedTiming(input: SessionInput): { turnTiming?: { startedAt: number } } {
    const boundary = this.database.connection.prepare(`SELECT created_at FROM events INDEXED BY events_session_turn_kind_seq
      WHERE session_id=? AND turn_id=? AND kind='turn.started' ORDER BY seq LIMIT 1`)
    boundary.setReadBigInts(true)
    const row = boundary.get(input.sessionId, input.turnId)
    const timestamp = row ? Number(row.created_at) : NaN
    return Number.isSafeInteger(timestamp) && timestamp >= 0 ? { turnTiming: { startedAt: timestamp } } : {}
  }

  private holdQueuedEvents(sessionId: string, reason: string) {
    const rows = this.database.connection.prepare("SELECT id,turn_id FROM inputs WHERE session_id=? AND state='queued'").all(sessionId)
    this.database.connection.prepare("UPDATE inputs SET state='held' WHERE session_id=? AND state='queued'").run(sessionId)
    return rows.map(row => this.events.insert(sessionId, String(row.turn_id), 'input.held', { inputId: String(row.id), reason }))
  }

  private interruptOperations(input: SessionInput, reason: string) {
    const rows = this.database.connection.prepare("SELECT id FROM tool_operations WHERE session_id=? AND turn_id=? AND state='running'")
      .all(input.sessionId, input.turnId)
    this.database.connection.prepare("UPDATE tool_operations SET state='unknown',error_json=?,updated_at=? WHERE session_id=? AND turn_id=? AND state='running'")
      .run(JSON.stringify({ error: reason }), Date.now(), input.sessionId, input.turnId)
    return rows.map(row => this.events.insert(input.sessionId, input.turnId, 'operation.completed', {
      callId: String(row.id).slice(input.turnId.length + 1), result: { error: reason }, failed: true, outcome: 'unknown',
    }))
  }

  running(sessionId: string): SessionInput[] {
    return this.database.connection.prepare("SELECT id,turn_id,text FROM inputs WHERE session_id=? AND state='running'").all(sessionId)
      .map(row => ({ id: String(row.id), sessionId, turnId: String(row.turn_id), text: String(row.text), state: 'running' }))
  }

  recoverInterrupted(): number {
    const rows = this.database.connection.prepare("SELECT * FROM inputs WHERE state='running'").all()
    for (const row of rows) {
      // Future queued inputs need explicit resubmission after an uncertain turn; repeated restarts cannot release them.
      this.database.connection.prepare(`UPDATE inputs SET state='held' WHERE session_id=? AND state='queued'
        AND NOT EXISTS(SELECT 1 FROM qq_shared_rooms r WHERE r.session_id=inputs.session_id)`).run(row.session_id!)
      this.finish({ id: String(row.id), sessionId: String(row.session_id), turnId: String(row.turn_id), text: String(row.text), state: 'running' }, 'Server restarted during execution')
    }
    // A restart must not execute user input that had not begun before shutdown.
    // Job inputs retain their own scheduler and recovery policy.
    this.database.connection.prepare(`UPDATE inputs SET state='held' WHERE state='queued' AND COALESCE(json_type(metadata_json,'$.job'),'')!='object'
      AND NOT EXISTS(SELECT 1 FROM qq_shared_rooms r WHERE r.session_id=inputs.session_id)`).run()
    this.database.connection.prepare("UPDATE tool_operations SET state='unknown', updated_at=? WHERE state='running'").run(Date.now())
    return rows.length
  }
}
