import { toJson } from '@eden/api'
import type { MonClient } from '@eden/integrations'
import type { ModelService } from '../models/index.ts'
import type { SessionRepository } from '../sessions/index.ts'
import { readActorCatalog } from './actor-catalog.ts'
import { commitMonModels } from './commit-models.ts'
import { MonCatalogReader, type CheckedModel } from './model-catalog.ts'
import { participantCharacterId } from './model-schema.ts'
import { refreshParticipantVoiceBindings } from './participant-voice-bindings.ts'

/** Without a commit callback this is a public directory read. No credential details or binding side effects. */
export async function sessionCatalog(client: MonClient, signal: AbortSignal, sessions: SessionRepository,
  models: ModelService, sessionId?: string, saveConnection?: () => void, checked?: CheckedModel) {
  const participants = sessionId ? sessions.read(sessionId).participants : []
  const reader = new MonCatalogReader(client, signal, checked)
  if (sessionId && participants.length > 1) {
    const { catalog, bind } = await readActorCatalog(reader, participants, signal)
    if (!saveConnection) return toJson(catalog)
    const result = await bind()
    signal.throwIfAborted()
    commitMonModels(models, sessions, sessionId, { mode: 'multi', director: result.directorBinding.model,
      actors: result.bindings.map(actor => ({ ...actor, vision: actor.vision ?? null })) },
    'session.actor_models.bound', toJson({ actors: catalog.actors, director: catalog.director }), saveConnection)
    refreshParticipantVoiceBindings(sessions, sessionId, result.voiceBindings)
    return toJson(catalog)
  }
  const role = participants.length ? participantCharacterId(participants[0]) : undefined
  const { catalog, bind } = await reader.read(role)
  if (!saveConnection) return toJson(catalog)
  const result = await bind()
  signal.throwIfAborted()
  commitMonModels(models, sessions, sessionId, { mode: 'single', main: result.binding ?? null,
    vision: result.visionBinding?.model ?? null, visionEntityId: result.visionBinding?.entityId ?? null }, 'model.bound', {
    entityId: result.binding?.entityId ?? null, model: result.binding?.model.id ?? null, provider: result.binding?.model.provider ?? null,
  }, saveConnection)
  if (sessionId) refreshParticipantVoiceBindings(sessions, sessionId, [result.voiceBinding])
  return toJson(catalog)
}
