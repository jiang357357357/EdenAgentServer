import { participantCharacterId } from './model-schema.ts'
import type { JsonValue, ModelSelectionTarget } from '@eden/api'

export function selectionTarget(target: ModelSelectionTarget | undefined, sessionId: string | undefined, participants: JsonValue[]) {
  const actors = participants.map(value => value && typeof value === 'object' && !Array.isArray(value) ? value : undefined)
  if (target?.kind === 'actor') {
    const actor = actors.find(item => String(item?.actorId) === String(target.actorId))
    if (!sessionId || !actor) {
      throw new Error('Model selection actor must belong to the specified session')
    }
    return { characterId: participantCharacterId(actor), forceCharacter: true }
  }
  if (target?.kind === 'director') {
    if (!sessionId || participants.length < 2) throw new Error('Director selection requires a multi-actor session')
    return { characterId: undefined, forceCharacter: false }
  }
  if (participants.length > 1) throw new Error('Select an explicit actor or director target for a multi-actor session')
  return { characterId: actors.length ? participantCharacterId(actors[0]) : undefined, forceCharacter: false }
}
