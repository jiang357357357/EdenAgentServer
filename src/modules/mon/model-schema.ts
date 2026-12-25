import { coreGenerationParameters } from './model-parameters.ts'
import { z } from 'zod'
import { configuredModelSchema } from '@eden/api'

export const coreIdSchema = z.union([z.string().min(1).max(200), z.number().int().safe()])
const entityFields = z.object({
  id: coreIdSchema, ai_model: z.string().min(1), vendor: z.string().min(1), ai_name: z.string().default(''),
  status: z.string(), is_multimodal: z.boolean().default(false), is_choice_default: z.boolean().default(false), is_vision_default: z.boolean().default(false),
  default_params: z.object({ context_window: z.coerce.number().int().positive().optional(), max_tokens: z.coerce.number().int().positive().optional() }).passthrough().default({}),
}).passthrough()

function withModelLimits<T extends z.infer<typeof entityFields>>(entity: T) {
  const params = entity.default_params
  const officialFlash = entity.vendor === 'deepseek' && entity.ai_model === 'deepseek-flash'
    && typeof entity.api_endpoint === 'string' && URL.parse(entity.api_endpoint)?.origin === 'https://api.deepseek.com'
  const context_window = params.context_window ?? (officialFlash ? 321_000 : 262144)
  // Reserve at most one third of the window for output unless Core sets it explicitly.
  const max_tokens = params.max_tokens ?? (officialFlash ? Math.min(256_000, Math.floor(context_window / 3)) : 16384)
  return { ...entity, default_params: { ...params, context_window, max_tokens } }
}

export const coreEntitySchema = entityFields.transform(withModelLimits)
export const coreDetailSchema = entityFields.extend({ api_key: z.string().min(1), api_endpoint: z.string().min(1) }).transform(withModelLimits)
export const coreAssistantSchema = z.object({ id: coreIdSchema, name: z.string().default(''), character: z.object({
  id: coreIdSchema, name: z.string().default(''), ai_talk_entity_id: coreIdSchema.nullish(), vision_ai_entity_id: coreIdSchema.nullish(),
  tts_config_id: z.number().int().positive().nullish(), stt_config_id: z.number().int().positive().nullish(),
}).passthrough() }).passthrough()
export const coreSettingsSchema = z.object({ default_model: z.preprocess(value => typeof value === 'string' && !value.trim() ? null : value, coreIdSchema.nullish()) }).passthrough()
export type CoreEntity = z.infer<typeof coreEntitySchema>

/** Historical Agent actor keys are session-local. Never use them to look up a different Core character. */
const storedCharacter = z.object({
  characterId: coreIdSchema.nullish(),
  profile: z.object({ character: z.object({ id: coreIdSchema.nullish() }).nullish() }).nullish(),
})

export function participantCharacterId(value: unknown) {
  const actor = storedCharacter.parse(value)
  const profileId = actor.profile?.character?.id
  if (actor.characterId != null && profileId != null && String(actor.characterId) !== String(profileId))
    throw new Error('角色编号与会话资料不一致，请重新选择角色。')
  const id = actor.characterId ?? profileId
  if (id == null) throw new Error('此会话缺少角色编号，请重新选择角色。')
  return id
}

export function parseCoreAssistant(raw: unknown, expectedId?: string | number) {
  const assistant = coreAssistantSchema.parse(raw)
  if (String(assistant.id) !== String(assistant.character.id)
      || (expectedId !== undefined && String(assistant.id) !== String(expectedId))) {
    throw new Error('Mon character detail identity mismatch')
  }
  return assistant
}

export function resolveCoreModel(raw: unknown) {
  const entity = coreDetailSchema.parse(raw)
  if (entity.status !== 'active') throw new Error('Selected Mon model is inactive')
  const model = configuredModelSchema.parse({ provider: entity.vendor, id: entity.ai_model, apiKey: entity.api_key,
    ...coreGenerationParameters(entity.default_params),
    ...(Array.isArray(entity.default_params.reasoning_levels) ? { reasoningLevels: entity.default_params.reasoning_levels } : {}),
    baseUrl: entity.api_endpoint, contextWindow: entity.default_params.context_window, maxTokens: entity.default_params.max_tokens })
  return { entityId: entity.id, label: entity.ai_name || entity.ai_model, model }
}

export function coreEntities(raw: unknown): CoreEntity[] {
  return z.array(coreEntitySchema).parse(raw)
}
