import { isDeepStrictEqual } from 'node:util'
import { parseStoredIdentity } from '@eden/store'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { EdenDatabase } from '@eden/store'
import { extractionSource } from './extraction-source.ts'
import { extractionActionEvidence } from './extraction-evidence.ts'
import { parseMemoryCandidates } from './extraction.ts'
import type { MemoryCandidate } from './extraction.ts'
import { jsonValue } from '@eden/api'
import { modelAssistantText } from '../tool-results/index.ts'

const jobSchema = z.object({
  id: z.uuid(), inputId: z.uuid(), sessionId: z.uuid(), turnId: z.uuid(), actorId: z.string(), scopeKey: z.string().min(1),
  userText: z.string(), assistantText: z.string(), state: z.enum(['queued', 'extracting', 'candidates', 'completed', 'failed', 'interrupted']),
  candidates: z.array(z.unknown()), savedIds: z.array(z.number().int().positive().safe()), error: z.string().nullable(), createdAt: z.number(), updatedAt: z.number(),
})
export type MemoryExtractionJob = z.infer<typeof jobSchema>

function pageBounds(after: string, limit: number): void {
  if (!/^(0|[1-9][0-9]*)$/.test(after) || !Number.isSafeInteger(Number(after)) || !Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new Error('Invalid memory extraction queue bounds')
}

export const EXTRACTION_IDLE_MS = 6 * 60 * 60 * 1000
// A resource bound for an already idle session, never a scheduling threshold.
const MAX_BATCH_ROWS = 64
const idleSession = `s.status='active' AND NOT EXISTS (
  SELECT 1 FROM inputs activity LEFT JOIN turns t ON t.id=activity.turn_id
  WHERE activity.session_id=s.id AND (activity.state IN ('queued','running')
    OR activity.created_at>? OR t.updated_at>?)
)`

// Keep a stale model binding from blocking unrelated work in the same session.
// The runner still verifies the exact per-actor descriptor before using credentials.
const modelGroup = `CASE WHEN json_array_length(i.metadata_json,'$.participants')>1
  THEN json_extract(i.metadata_json,'$.companion.actors') ELSE json_extract(i.metadata_json,'$.model') END`

export class MemoryExtractionRepository {
  constructor(private readonly database: EdenDatabase) {}
  modelSource(job: MemoryExtractionJob) {
    return { userText: job.userText, assistantText: modelAssistantText(this.database, job.sessionId, job.assistantText, job.turnId) }
  }

  schedule(inputId: string, actorId?: string | number): MemoryExtractionJob | undefined {
    return this.database.transaction(() => this.scheduleSource(extractionSource(this.database, inputId, actorId)))
  }

  /** History reconciliation only needs the count. Never replay a complete set of durable actor jobs. */
  recoverInput(inputId: string): number {
    // Yielding between inputs allows a session to close after the page was read.
    const rows = this.database.connection.prepare(`SELECT e.actor_id, i.metadata_json FROM inputs i
      JOIN sessions s ON s.id=i.session_id AND s.status='active'
      LEFT JOIN memory_extractions e ON i.id=e.input_id AND i.session_id=e.session_id AND i.turn_id=e.turn_id
      WHERE i.id=? AND i.state='completed'`).all(inputId)
    if (!rows.length) return 0
    if (rows[0]!.actor_id !== null) {
      const { participants } = parseStoredIdentity(String(rows[0]!.metadata_json)) as { participants?: { actorId?: unknown }[] }
      if (Array.isArray(participants) && participants.length) {
        const actors = new Set(participants.map(p => String(p?.actorId ?? '')))
        if (actors.size === rows.length && rows.every(row => actors.has(String(row.actor_id)))) return rows.length
      }
    }
    return this.scheduleInput(inputId).length
  }

  scheduleInput(inputId: string, owner?: { sessionId: string; turnId: string }): MemoryExtractionJob[] {
    return this.database.transaction(() => {
      const row = this.database.connection.prepare('SELECT metadata_json,session_id,turn_id FROM inputs WHERE id=?').get(inputId)
      if (!row) throw new Error('Memory extraction source input missing')
      if (owner && (row.session_id !== owner.sessionId || row.turn_id !== owner.turnId)) throw new Error('Memory extraction event ownership mismatch')
      const metadata = z.object({ participants: z.array(z.record(z.string(), jsonValue)).default([]) }).parse(parseStoredIdentity(String(row.metadata_json)))
      const actors = metadata.participants.length > 1 ? [...new Set(metadata.participants.map(participant =>
        String(z.union([z.string().min(1), z.number().int().safe()]).parse(participant.actorId))))] : [undefined]
      return actors.flatMap(actor => {
        const job = this.scheduleSource(extractionSource(this.database, inputId, actor))
        return job ? [job] : []
      })
    })
  }

  private scheduleSource(source: ReturnType<typeof extractionSource>): MemoryExtractionJob | undefined {
    if (!source) return undefined
    const now = Date.now()
    this.database.connection.prepare(`INSERT OR IGNORE INTO memory_extractions
      (id,input_id,session_id,turn_id,actor_id,scope_key,user_text,assistant_text,state,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,'queued',?,?)`)
      .run(randomUUID(), source.inputId, source.sessionId, source.turnId, source.actorId, source.scopeKey, source.userText, source.assistantText, now, now)
    const row = this.database.connection.prepare('SELECT id FROM memory_extractions WHERE input_id=? AND actor_id=?').get(source.inputId, source.actorId)
    return this.read(String(row?.id))
  }

  queued(after = '0', limit = 20): { items: MemoryExtractionJob[]; nextCursor: string | null } {
    pageBounds(after, limit)
    const rows = this.database.connection.prepare(`SELECT memory_extractions.id,memory_extractions.rowid AS cursor FROM memory_extractions
      JOIN sessions ON sessions.id=memory_extractions.session_id WHERE memory_extractions.state='queued' AND sessions.status='active'
      AND memory_extractions.rowid>? ORDER BY memory_extractions.rowid LIMIT ?`).all(Number(after), limit + 1)
    const page = rows.slice(0, limit)
    return { items: page.map(row => this.read(String(row.id))), nextCursor: rows.length > limit ? String(page.at(-1)!.cursor) : null }
  }

  schedulerNow() { return Date.now() }

  /** Use conversation activity, including turns skipped during history recovery. */
  due(after = '0', limit = 20, now = this.schedulerNow()) {
    const cutoff = now - EXTRACTION_IDLE_MS
    pageBounds(after, limit)
    const rows = this.database.connection.prepare(`
      WITH idle AS MATERIALIZED (
        SELECT s.id FROM (SELECT DISTINCT session_id FROM memory_extractions WHERE state='queued') pending
        JOIN sessions s ON s.id=pending.session_id WHERE ${idleSession}
      )
      SELECT head.id, batches.cursor FROM (SELECT min(e.rowid) AS cursor FROM memory_extractions e
      JOIN idle s ON s.id=e.session_id JOIN inputs i ON i.id=e.input_id
      WHERE e.state='queued'
      GROUP BY e.session_id,e.actor_id,e.scope_key,${modelGroup}
      HAVING min(e.rowid)>?
      ) batches JOIN memory_extractions head ON head.rowid=batches.cursor
      ORDER BY batches.cursor LIMIT ?`).all(cutoff, cutoff, Number(after), limit + 1)
    const page = rows.slice(0, limit)
    return { items: page.map(row => this.read(String(row.id))), nextCursor: rows.length > limit ? String(page.at(-1)!.cursor) : null }
  }

  claimBatch(head: MemoryExtractionJob) {
    return this.database.transaction(() => {
      // A new input may have arrived while the model binding was being resolved.
      const cutoff = this.schedulerNow() - EXTRACTION_IDLE_MS
      if (!this.database.connection.prepare(`SELECT 1 FROM sessions s WHERE s.id=? AND ${idleSession}`)
        .get(head.sessionId, cutoff, cutoff)) return []
      const rows = this.database.connection.prepare(`SELECT e.id FROM memory_extractions e JOIN inputs i ON i.id=e.input_id
        WHERE e.session_id=? AND e.actor_id=? AND e.scope_key=? AND e.state='queued'
          AND ${modelGroup} IS (SELECT ${modelGroup} FROM inputs i WHERE i.id=?)
        ORDER BY e.rowid LIMIT ?`).all(head.sessionId, head.actorId, head.scopeKey, head.inputId, MAX_BATCH_ROWS)
      if (rows[0]?.id !== head.id) throw new Error('Memory batch changed before claim')
      const expected = this.modelSnapshot(head.id)
      const claimed: MemoryExtractionJob[] = []
      let length = 0
      for (const row of rows) {
        const job = this.read(String(row.id))
        const size = job.userText.length + job.assistantText.length
        if (claimed.length && (length + size > 24000 || !isDeepStrictEqual(this.modelSnapshot(job.id), expected))) break
        const entry = this.claimRow(job.id)
        if (!entry) throw new Error('Memory batch claim failed')
        claimed.push(entry)
        length += size
      }
      return claimed
    })
  }

  saveBatch(jobs: MemoryExtractionJob[], groups: MemoryCandidate[][]) {
    return this.database.transaction(() => jobs.map((job, i) => this.saveRow(job.id, groups[i]!)))
  }

  singleApp(job: MemoryExtractionJob): boolean {
    const row = this.database.connection.prepare(`SELECT c.source_channel, i.metadata_json FROM inputs i
      JOIN session_classification c ON c.session_id=i.session_id AND c.purpose='user_chat'
      WHERE i.id=? AND i.session_id=?`).get(job.inputId, job.sessionId)
    if (row?.source_channel !== 'app') return false
    const metadata = z.object({ participants: z.array(jsonValue) }).parse(parseStoredIdentity(String(row.metadata_json)))
    return metadata.participants.length === 1
  }

  completedInputs(after = '0', limit = 50): { ids: string[]; nextCursor: string | null } {
    pageBounds(after, limit)
    const rows = this.database.connection.prepare(`SELECT inputs.id,inputs.rowid AS cursor FROM inputs
      JOIN sessions ON sessions.id=inputs.session_id JOIN turns ON turns.id=inputs.turn_id
      JOIN session_classification c ON c.session_id=sessions.id AND c.purpose='user_chat' AND c.source_channel IN ('app','qq','douyin','esp32','core_call')
      WHERE inputs.state='completed' AND inputs.kind='prompt' AND turns.state='completed' AND sessions.status='active'
      AND inputs.rowid>? ORDER BY inputs.rowid LIMIT ?`).all(Number(after), limit + 1)
    const page = rows.slice(0, limit)
    return { ids: page.map(row => String(row.id)), nextCursor: rows.length > limit ? String(page.at(-1)!.cursor) : null }
  }

  candidates(sessionId: string, after = '0', limit = 20) {
    z.uuid().parse(sessionId)
    pageBounds(after, limit)
    const rows = this.database.connection.prepare(`SELECT memory_extractions.id,memory_extractions.rowid AS cursor FROM memory_extractions
      JOIN sessions ON sessions.id=memory_extractions.session_id WHERE memory_extractions.session_id=? AND sessions.status='active'
      AND memory_extractions.state='candidates' AND memory_extractions.rowid>? ORDER BY memory_extractions.rowid LIMIT ?`).all(sessionId, Number(after), limit + 1)
    const page = rows.slice(0, limit)
    return { items: page.map(row => this.read(String(row.id))), nextCursor: rows.length > limit ? String(page.at(-1)!.cursor) : null }
  }

  resumable(sessionId: string, id: string): MemoryExtractionJob {
    const job = this.read(id)
    if (job.sessionId !== sessionId) throw new Error('Memory extraction does not belong to this session')
    if (job.state !== 'candidates') throw new Error('Memory extraction has no saved candidates')
    const source = extractionSource(this.database, job.inputId, job.actorId)
    if (!source || source.scopeKey !== job.scopeKey || source.userText !== job.userText || source.assistantText !== job.assistantText)
      throw new Error('Memory extraction source changed')
    return job
  }

  read(id: string): MemoryExtractionJob {
    const row = this.database.connection.prepare('SELECT * FROM memory_extractions WHERE id=?').get(id)
    if (!row) throw new Error('Memory extraction not found')
    return jobSchema.parse({ id: row.id, inputId: row.input_id, sessionId: row.session_id, turnId: row.turn_id, actorId: row.actor_id, scopeKey: row.scope_key,
      userText: row.user_text, assistantText: row.assistant_text, state: row.state, candidates: parseStoredIdentity(String(row.candidates_json)),
      savedIds: parseStoredIdentity(String(row.saved_ids_json)), error: row.error, createdAt: row.created_at, updatedAt: row.updated_at })
  }

  actionEvidence(job: MemoryExtractionJob) { return extractionActionEvidence(this.database, job) }

  modelSnapshot(id: string) {
    const job = this.read(id)
    const source = extractionSource(this.database, job.inputId, job.actorId)
    if (!source || source.scopeKey !== job.scopeKey || source.userText !== job.userText || source.assistantText !== job.assistantText)
      throw new Error('Memory extraction source changed')
    const row = this.database.connection.prepare('SELECT metadata_json FROM inputs WHERE id=? AND session_id=? AND turn_id=?')
      .get(job.inputId, job.sessionId, job.turnId)
    if (!row) throw new Error('Memory extraction source input missing')
    const metadata = z.object({ participants: z.array(jsonValue), model: jsonValue.optional(),
      companion: z.object({ actors: z.array(z.object({ actorId: z.string(), model: jsonValue })) }).optional(),
    }).parse(parseStoredIdentity(String(row.metadata_json)))
    const multi = metadata.participants.length > 1
    const actors = metadata.companion?.actors.filter(actor => actor.actorId === job.actorId) ?? []
    const model = multi ? (actors.length === 1 ? actors[0]!.model : undefined) : metadata.model
    if (!model) throw new Error('Memory extraction source model snapshot missing or ambiguous')
    return { multi, model }
  }

  claim(id: string): MemoryExtractionJob | undefined {
    return this.database.transaction(() => this.claimRow(id))
  }

  private claimRow(id: string): MemoryExtractionJob | undefined {
    const result = this.database.connection.prepare(`UPDATE memory_extractions SET state='extracting',updated_at=? WHERE id=? AND state='queued'
      AND EXISTS (SELECT 1 FROM sessions WHERE sessions.id=memory_extractions.session_id AND sessions.status='active')`).run(Date.now(), id)
    return result.changes ? this.read(id) : undefined
  }

  saveCandidates(id: string, candidates: readonly MemoryCandidate[]): MemoryExtractionJob {
    return this.database.transaction(() => this.saveRow(id, candidates))
  }

  private saveRow(id: string, candidates: readonly MemoryCandidate[]): MemoryExtractionJob {
    const safe = parseMemoryCandidates(JSON.stringify({ memories: candidates }))
    if (safe.length !== candidates.length) throw new Error('Invalid or duplicate memory candidates')
    const result = this.database.connection.prepare("UPDATE memory_extractions SET state='candidates',candidates_json=?,updated_at=? WHERE id=? AND state='extracting'")
      .run(JSON.stringify(safe), Date.now(), id)
    if (!result.changes) throw new Error('Memory extraction is not running')
    return this.read(id)
  }

  fail(id: string, reason: string, interrupted = false): void {
    const result = this.database.connection.prepare("UPDATE memory_extractions SET state=?,error=?,updated_at=? WHERE id=? AND state='extracting'")
      .run(interrupted ? 'interrupted' : 'failed', reason.slice(0, 1000), Date.now(), id)
    if (!result.changes) throw new Error('Memory extraction is not running')
  }

  recover(): number {
    return Number(this.database.connection.prepare("UPDATE memory_extractions SET state='interrupted',error='Host stopped during extraction',updated_at=? WHERE state='extracting'")
      .run(Date.now()).changes)
  }
}
