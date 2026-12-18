import type { JsonValue } from '@eden/api'
import { parseStoredIdentity, type EdenDatabase } from '@eden/store'

const record = (v: JsonValue | undefined) => v && typeof v === 'object' && !Array.isArray(v) ? v : undefined
const scalar = (id: JsonValue | undefined) => typeof id === 'string' || typeof id === 'number' ? id : undefined

function identity(value: JsonValue) {
  const person = record(value)
  const character = record(record(person?.profile)?.character)
  return { actor: scalar(person?.actorId), role: scalar(person?.characterId ?? character?.id) }
}

// Read only roster revisions, and only on an explicit change. A removed actor may still own
// checkpoints. Reusing its numeric key for a different character would expose the wrong history.
export function assignActorKeys(db: EdenDatabase, sessionId: string, participants: JsonValue[]) {
  const occupied = new Map<string, Set<string | undefined>>()
  const previous = new Map<string, string | number>()
  const changes = db.connection.prepare(`SELECT json_extract(payload_json, '$.participants') AS roster
    FROM events INDEXED BY events_session_kind_seq WHERE session_id=? AND kind IN ('session.created','session.metadata.updated') ORDER BY seq`)
  for (const row of changes.iterate(sessionId)) {
    const roster = parseStoredIdentity(String(row.roster ?? '[]'))
    if (!Array.isArray(roster)) throw new Error('Invalid stored session participants')
    for (const value of roster) {
      const { actor, role } = identity(value)
      if (actor == null) continue
      const owners = occupied.get(String(actor)) ?? new Set<string | undefined>()
      owners.add(role == null ? undefined : String(role))
      occupied.set(String(actor), owners)
      if (role != null) previous.set(String(role), actor)
    }
  }
  return participants.map(value => {
    const person = record(value)
    const { role } = identity(value)
    if (!person || role == null) return value
    const key = String(role), saved = previous.get(key)
    if (saved != null && occupied.get(String(saved))?.size === 1) return { ...person, actorId: saved }
    const actorId = occupied.has(key) ? 'character-' + key : role
    if (occupied.has(String(actorId))) throw new Error('Ambiguous session actor key')
    return { ...person, actorId }
  })
}
