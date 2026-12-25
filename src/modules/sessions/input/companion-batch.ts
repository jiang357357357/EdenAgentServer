import type { EdenDatabase } from '@eden/store'
import type { SessionEvents } from '../session-events.ts'
import { parseStoredIdentity } from '@eden/store'

const quietMs = 450
const maximumMs = 1200
const limit = 6
const allowedKeys = new Set(['participants', 'environment', 'companion', 'replyLengths', 'promptMode'])

type Row = Record<string, unknown>

// Only adjacent, ordinary app messages with identical execution snapshots can share a reply.
export function companionBatch(db: EdenDatabase, sessionId: string) {
  const rows = db.connection.prepare(`SELECT i.*, EXISTS(SELECT 1 FROM input_signals s
    WHERE s.id=i.id AND s.state IN ('accepted','injected')) AS scheduled
    FROM inputs i WHERE i.session_id=? AND i.state='queued' ORDER BY i.created_at,i.rowid LIMIT ?`).all(sessionId, limit)
  const first = rows[0]
  if (!first || first.kind !== 'prompt') return
  const metadata = parseStoredIdentity(String(first.metadata_json))
  if (!metadata || typeof metadata !== 'object' || !Object.hasOwn(metadata, 'companion') ||
    Object.keys(metadata).some(key => !allowedKeys.has(key))) return
  const { batch, start, last } = adjacentPrompts(rows, first)
  if (!batch.length) return
  const delay = start <= Date.now() && batch.length === rows.length && rows.length < limit
    ? Math.max(0, Math.min(start + maximumMs, last + quietMs) - Date.now()) : 0
  return { batch, delay: Math.min(delay, maximumMs) }
}

// The last input owns the response. Preserve each earlier message, turn and idempotency key.
export function commitPrefix(db: EdenDatabase, events: SessionEvents, sessionId: string, row: Row, target: string) {
  const inputId = String(row.id), turn = String(row.turn_id), now = Date.now()
  db.connection.prepare("UPDATE inputs SET state='completed' WHERE id=?").run(inputId)
  db.connection.prepare('INSERT INTO turns VALUES (?, ?, ?, ?, ?, ?)').run(turn, sessionId, 'completed', null, now, now)
  return [
    events.insert(sessionId, turn, 'turn.started', { inputId }),
    events.insert(sessionId, turn, 'agent.message_end', { type: 'message_end', messageId: inputId,
      message: { role: 'user', content: [{ type: 'text', text: String(row.text) }], timestamp: Number(row.created_at) } }),
    events.insert(sessionId, turn, 'turn.completed', { inputId, reason: null, mergedIntoTurnId: target }),
  ]
}

function adjacentPrompts(rows: Row[], first: Row) {
  const batch: Row[] = []
  const start = Number(first.created_at)
  let last = start
  let size = 0
  for (const row of rows) {
    const time = Number(row.created_at)
    size += String(row.text).length
    if (row.kind !== 'prompt' || row.scheduled || row.metadata_json !== first.metadata_json ||
      time - last > quietMs || time - start > maximumMs || size > 4000 || !String(row.text).trim()) break
    last = time
    batch.push(row)
  }
  return { batch, start, last }
}
