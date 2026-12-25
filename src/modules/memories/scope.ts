import { parseStoredIdentity } from '@eden/store'
import { memoryScopeSchema } from '@eden/api'
import type { MemoryScope } from '@eden/api'
import type { EdenDatabase } from '@eden/store'

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function scalar(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value.trim()
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value)
  return undefined
}

export class MemoryScopes {
  constructor(private readonly database: EdenDatabase) {}

  current(sessionId: string, turnId: string, actorId?: string | number): MemoryScope {
    return this.access(sessionId, turnId, actorId).scope
  }

  access(sessionId: string, turnId: string, actorId?: string | number) {
    const access = this.optionalAccess(sessionId, turnId, actorId)
    if (!access) throw new Error('No current character bound for memory access')
    return access
  }

  optionalCurrent(sessionId: string, turnId: string, actorId?: string | number): MemoryScope | undefined {
    return this.optionalAccess(sessionId, turnId, actorId)?.scope
  }

  optionalAccess(sessionId: string, turnId: string, actorId?: string | number) {
    // Group conversations must neither recall nor write the owner's private character memory.
    if (this.database.connection.prepare('SELECT 1 FROM qq_group_sessions WHERE session_id=?').get(sessionId)) return undefined
    const row = this.database.connection.prepare(`SELECT inputs.metadata_json,c.source_channel,c.purpose
      FROM inputs JOIN sessions ON sessions.id=inputs.session_id
      LEFT JOIN session_classification c ON c.session_id=inputs.session_id
      WHERE inputs.session_id=? AND inputs.turn_id=? AND inputs.state='running' AND sessions.status='active'`).get(sessionId, turnId)
    if (!row) throw new Error('Memory access requires an active input')
    const metadata = object(parseStoredIdentity(String(row.metadata_json)))
    const participants = Array.isArray(metadata.participants) ? metadata.participants.map(object) : []
    if (participants.length > 1 && actorId === undefined) throw new Error('Memory access requires the executing actor identity')
    const participant = actorId === undefined ? participants[0] : participants.find(item => scalar(item.actorId) === String(actorId))
    if (!participant) return undefined
    const scopeKey = scalar(participant.characterId) ?? scalar(object(object(participant.profile).character).id)
    if (!scopeKey) return undefined
    const scope = memoryScopeSchema.parse({ scopeType: 'agent_character', scopeKey })
    const shared = participants.length === 1 && row.source_channel === 'app' && row.purpose === 'user_chat'
    return { scope, shared }
  }
}
