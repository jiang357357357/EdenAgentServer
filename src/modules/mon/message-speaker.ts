import { OperationFailure, type DurableEvent, type JsonValue } from '@eden/api'
import type { SessionRepository } from '../sessions/index.ts'

function record(value: JsonValue | undefined) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
}

function unresolved(event: DurableEvent): never {
  throw new OperationFailure(`消息 ${event.id} 的历史发言者无法唯一确认，已暂停同步。`,
    { kind: 'ambiguous_message_speaker', retryable: false, outcome: 'failed' })
}

function coreId(value: JsonValue | undefined, event: DurableEvent): number | null {
  if (value == null) return null
  const id = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) unresolved(event)
  return id
}

function inputRoster(sessions: SessionRepository, event: DurableEvent): JsonValue[] | undefined {
  if (!event.turnId) return undefined
  const db = sessions.database.connection
  // Seek by turn, then the input primary key. Only legacy turns need a scan within the session.
  const start = db.prepare(`SELECT json_extract(payload_json,'$.inputId') AS id FROM events INDEXED BY events_session_turn_kind_seq
    WHERE session_id=? AND turn_id=? AND kind='turn.started' AND seq<=? ORDER BY seq DESC LIMIT 1`)
    .get(event.sessionId, event.turnId, BigInt(event.seq))
  const query = `SELECT json_extract(metadata_json,'$.participants') AS roster FROM inputs
    WHERE session_id=? AND turn_id=? AND kind='prompt'`
  const input = typeof start?.id === 'string'
    ? db.prepare(query + ' AND id=?').get(event.sessionId, event.turnId, start.id)
    : db.prepare(query + ' LIMIT 1').get(event.sessionId, event.turnId)
  if (typeof input?.roster !== 'string') return undefined
  const roster = JSON.parse(input.roster)
  return Array.isArray(roster) && roster.length ? roster : undefined
}

/** Older messages may predate input snapshots. Seek the roster at the event, never today's roster. */
function historicalRoster(sessions: SessionRepository, event: DurableEvent): JsonValue[] {
  const db = sessions.database.connection
  const seek = db.prepare(`SELECT json_extract(payload_json,'$.participants') AS roster FROM events
    WHERE session_id=? AND kind=? AND seq<=? ORDER BY seq DESC LIMIT 1`)
  for (const kind of ['session.metadata.updated', 'session.created']) {
    const row = seek.get(event.sessionId, kind, BigInt(event.seq))
    if (row) {
      const roster = JSON.parse(String(row.roster))
      return Array.isArray(roster) ? roster : []
    }
  }
  return []
}

export function messageSpeaker(sessions: SessionRepository, event: DurableEvent) {
  const payload = record(event.payload)
  const speaker = record(record(payload?.message)?.speaker)
  const assistant = coreId(speaker?.actorId ?? record(payload?.actor)?.actorId, event)
  const character = coreId(speaker?.characterID, event)
  if (assistant && character) return { assistant, character }

  const roster = inputRoster(sessions, event) ?? historicalRoster(sessions, event)
  const matches = roster.map(record).filter(person => person
    && (!assistant || coreId(person.actorId, event) === assistant)
    && (!character || coreId(person.characterId, event) === character))
  const actor = matches[0]
  if (!actor || matches.length !== 1) unresolved(event)
  return { assistant: coreId(actor.actorId, event) ?? unresolved(event), character: coreId(actor.characterId, event) }
}
