import { parseStoredIdentity } from '@eden/store'
import type { DurableEvent, JsonValue } from '@eden/api'
import type { EdenDatabase } from '@eden/store'
import { publicSpeaker } from './public-speaker.ts'

function record(value: JsonValue | undefined) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
}

export function withHistorySpeakers(database: EdenDatabase, sessionId: string, events: DurableEvent[]): DurableEvent[] {
  const missing = new Set<string>()
  for (const event of events) {
    const message = record(record(event.payload)?.message)
    if (event.turnId && message?.role === 'assistant' && !record(message.speaker)) missing.add(event.turnId)
  }
  if (!missing.size) return events

  // The prompt captures the participants as they were when this turn was accepted.
  const rows = database.connection.prepare(`SELECT turn_id,json_extract(metadata_json,'$.participants[0]') AS participant
    FROM inputs WHERE session_id=? AND kind='prompt' AND turn_id IN (${Array.from(missing, () => '?').join(',')})
    AND json_array_length(metadata_json,'$.participants')=1`).all(sessionId, ...missing)
  const speakers = new Map<string, JsonValue>()
  for (const row of rows) {
    const participant = record(parseStoredIdentity(String(row.participant)))
    if (participant && (typeof participant.actorId === 'string' || typeof participant.actorId === 'number'))
      speakers.set(String(row.turn_id), publicSpeaker(participant))
  }

  return events.map(event => {
    const speaker = event.turnId ? speakers.get(event.turnId) : undefined
    if (!speaker) return event
    const payload = record(event.payload)
    const message = record(payload?.message)
    return message?.role === 'assistant' && !record(message.speaker)
      ? { ...event, payload: { ...payload, message: { ...message, speaker } } }
      : event
  })
}
