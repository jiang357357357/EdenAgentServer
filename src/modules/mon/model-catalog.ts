import { z, ZodError } from 'zod'
import { MonClient, MonHttpError } from '@eden/integrations'
import { parseCoreAssistant, coreSettingsSchema, coreEntities, resolveCoreModel, coreIdSchema } from './model-schema.ts'
import { publicVendors, modelOption, selectEntity } from './model-options.ts'
import type { CoreEntity } from './model-schema.ts'

type Id = string | number
type Details = ReturnType<typeof resolveCoreModel>
export interface CheckedModel { binding: Details; revision: string }

function catalogError(error: unknown): never {
  if (error instanceof ZodError) throw new Error('Core 模型目录数据格式不兼容，请检查 Core 的模型配置。')
  throw error
}

async function readAssistant(client: MonClient, characterId: Id | undefined, signal: AbortSignal | undefined, includeCatalog: boolean) {
  const path = characterId === undefined ? '/api/agent/characters/current/' : `/api/agent/characters/${encodeURIComponent(String(coreIdSchema.parse(characterId)))}/`
  try { return parseCoreAssistant(await client.get(path, signal, includeCatalog ? 'model-catalog' : 'model'), characterId) }
  catch (error) {
    if (error instanceof MonHttpError && error.status === 404) {
      if (characterId !== undefined) throw new Error(`会话角色（ID：${String(characterId)}）已不在 Mon Core 中，请为本会话重新选择角色。`)
      throw new Error('Mon Core 当前没有可用的默认角色，请先在 Web 设置中选择角色。')
    }
    throw error
  }
}

const directorySchema = z.object({
  settings: coreSettingsSchema, vendors: z.record(z.string(), z.unknown()), entities: z.array(z.unknown()).max(10000),
})

async function readDirectory(client: MonClient, assistant: Promise<ReturnType<typeof parseCoreAssistant>>, signal?: AbortSignal) {
  const { model_catalog } = await assistant
  if (model_catalog !== undefined) {
    const data = directorySchema.parse(model_catalog)
    return { settings: data.settings, vendors: publicVendors(data.vendors), entities: coreEntities(data.entities) }
  }
  // Older Core versions ignore X-Eden-Projection. Fetch their original directory once per operation.
  const [settings, vendors, entities] = await Promise.all([
    client.get('/api/agent/settings/my/', signal), client.get('/api/core/vendors/ai/', signal), client.getCollection('/api/ai/entities/', signal),
  ])
  return { settings: coreSettingsSchema.parse(settings), vendors: publicVendors(vendors), entities: coreEntities(entities) }
}

/** One read or binding operation. Credentials never survive in a shared directory cache. */
export class MonCatalogReader {
  private directory?: ReturnType<typeof readDirectory>
  private readonly details = new Map<string, Promise<Details>>()
  constructor(private readonly client: MonClient, private readonly signal?: AbortSignal, private readonly checked?: CheckedModel) {}

  private detail(entity: CoreEntity | undefined) {
    if (!entity) return undefined
    const key = String(entity.id)
    // A concurrent edit, or an older Core without timestamps, requires a fresh credential read.
    const checked = this.checked
    if (checked && String(checked.binding.entityId) === key && checked.revision === entity.updated_at &&
        checked.binding.model.provider === entity.vendor && checked.binding.model.id === entity.ai_model) return checked.binding
    let result = this.details.get(key)
    if (!result) {
      result = this.client.get(`/api/ai/entities/${encodeURIComponent(key)}/`, this.signal, 'model').then(raw => {
        const binding = resolveCoreModel(raw)
        if (String(binding.entityId) !== key) throw new Error('Mon model detail identity does not match the selected entity')
        return binding
      }).catch(catalogError)
      this.details.set(key, result)
    }
    return result
  }

  async read(characterId?: Id) {
    try {
      this.signal?.throwIfAborted()
      const role = readAssistant(this.client, characterId, this.signal, !this.directory)
      this.directory ??= readDirectory(this.client, role, this.signal)
      const [assistant, { settings, vendors, entities }] = await Promise.all([role, this.directory])
      const preferred = assistant.character.ai_talk_entity_id ?? settings.default_model
      const selected = selectEntity(entities, preferred)
      const available = entities.filter(entity => entity.status === 'active' && entity.is_multimodal)
      const vision = available.find(entity => String(entity.id) === String(assistant.character.vision_ai_entity_id)) ??
        available.find(entity => entity.is_vision_default) ?? available[0]
      const catalog = { source: 'core', serviceType: 'ai', vendors,
        character: { id: assistant.character.id, name: assistant.character.name, displayName: assistant.name },
        current: selected ? modelOption(selected, selected.id, vendors) : null, vision: vision ? modelOption(vision, undefined, vendors) : null,
        selectionSource: assistant.character.ai_talk_entity_id != null ? 'character' : 'input',
        options: entities.map(entity => modelOption(entity, selected?.id, vendors)), actors: [],
      }
      return { catalog, bind: async () => {
        const [binding, visionBinding] = await Promise.all([this.detail(selected), this.detail(vision)])
        const voiceBinding = { characterId: assistant.id, ttsConfigId: assistant.character.tts_config_id, sttConfigId: assistant.character.stt_config_id }
        return { binding, visionBinding, voiceBinding, catalog }
      } }
    } catch (error) { return catalogError(error) }
  }
}

export async function loadMonCatalog(client: MonClient, characterId?: Id, signal?: AbortSignal) {
  return (await new MonCatalogReader(client, signal).read(characterId)).bind()
}
