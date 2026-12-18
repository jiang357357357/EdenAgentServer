import type { MonClient } from '@eden/integrations'
import { parseCoreAssistant, coreIdSchema, resolveCoreModel } from './model-schema.ts'

export async function prepareModelSelection(client: MonClient, entityId: string | number, characterId: string | number | undefined, signal: AbortSignal, forceCharacter = false) {
  const id = coreIdSchema.parse(entityId)
  const assistantPath = characterId === undefined ? '/api/agent/characters/current/' : `/api/agent/characters/${encodeURIComponent(String(characterId))}/`
  const [detail, role] = await Promise.all([
    client.get(`/api/ai/entities/${encodeURIComponent(String(id))}/`, signal, 'model'), client.get(assistantPath, signal, 'model'),
  ])
  const binding = resolveCoreModel(detail)
  if (String(binding.entityId) !== String(id)) throw new Error('Mon model detail identity mismatch')
  const assistant = parseCoreAssistant(role, characterId)
  const selection = forceCharacter || assistant.character.ai_talk_entity_id != null ? {
    endpoint: `/api/characters/${encodeURIComponent(String(assistant.character.id))}/`, body: { ai_talk_entity_id: id },
  } : { endpoint: '/api/agent/settings/my/', body: { default_model: String(id) } }
  const revision = detail && typeof detail === 'object' && !Array.isArray(detail) ? detail.updated_at : undefined
  return { selection, checked: typeof revision === 'string' && revision ? { binding, revision } : undefined }
}
