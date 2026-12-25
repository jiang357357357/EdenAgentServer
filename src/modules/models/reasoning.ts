import { createHash, randomUUID } from 'node:crypto'
import type { EdenDatabase } from '@eden/store'
import type { RuntimeModel } from '@eden/runtime-pi'
import type { JsonValue } from '@eden/api'

type Level = NonNullable<RuntimeModel['reasoning']>
type Id = string | number
type Choice = { level: Level | null; modelKey: string; revision: string | null }
const order: Level[] = ['off','minimal','low','medium','high','xhigh','max']

function deepSeekLevel(base: Level, flash: boolean): Level {
  if (base === 'minimal' || base === 'low') return flash ? 'low' : 'high'
  if (base === 'medium' || base === 'xhigh') return 'high'
  return base
}

// Model ids can include an OpenAI-compatible gateway namespace. Explicit
// capability declarations take precedence over these fallback profiles.
function compatibleLevels(provider: string, id: string): Level[] | undefined {
  if (!/^(custom|openai|openai-compatible|monsystem)$/i.test(provider)) return
  const name = id.split('/').at(-1)?.toLowerCase() ?? ''
  if (name === 'gpt-6.3-astra') return [...order]
  if (/^(gpt-[56](?:[.-]|$)|o[134](?:-|$))/.test(name)) return ['off','low','medium','high']
}

export function effortCapabilities(model: Pick<RuntimeModel, 'provider' | 'id' | 'reasoning' | 'reasoningLevels'> & { baseUrl?: string }) {
  const host = model.baseUrl ? new URL(model.baseUrl).hostname : ''
  const deep = model.provider.toLowerCase() === 'deepseek' || /(^|[.])deepseek[.]com$/.test(host)
  let base: Level = model.reasoning ?? 'off'
  let levels: Level[]
  if (deep) {
    const flash = /flash/i.test(model.id)
    levels = flash ? ['off','low','high','max'] : ['off','high','max']
    base = deepSeekLevel(base, flash)
    if (model.reasoningLevels) levels = levels.filter(l => model.reasoningLevels!.includes(l))
  } else if (model.reasoningLevels) {
    levels = order.filter(l => model.reasoningLevels!.includes(l))
  } else {
    const compatible = compatibleLevels(model.provider, model.id)
    if (!compatible && (model.reasoning === undefined || /^(xiaomi|mimo)$/i.test(model.provider))) return null
    const supported = compatible ?? ['off','low','medium','high']
    levels = order.filter(l => supported.includes(l) || l === base)
  }
  if (!levels.some(l => l !== 'off')) return null
  return { levels, base }
}

export class ReasoningSettings {
  constructor(private readonly db: EdenDatabase, private readonly participant: (id: string) => JsonValue | undefined) {}

  private character(sessionId: string) {
    const p = this.participant(sessionId)
    if (!p || typeof p !== 'object' || Array.isArray(p)) return ''
    return String(p.characterId ?? p.actorId ?? '')
  }

  read(sessionId: string, model: RuntimeModel, entity?: Id, character?: Id) {
    const caps = effortCapabilities(model)
    if (!caps) return null
    const modelKey = createHash('sha256').update(JSON.stringify([sessionId, String(character ?? this.character(sessionId)),
      String(entity ?? ''), model.provider, model.baseUrl, model.id])).digest('hex')
    const row = this.db.connection.prepare('SELECT value_json FROM runtime_settings WHERE key=?').get('effort:' + sessionId + ':' + modelKey)
    const saved = row ? JSON.parse(String(row.value_json)) as Choice : null
    const override = saved?.level && caps.levels.includes(saved.level) ? saved.level : null
    return { modelKey, modelId: model.id, revision: saved?.revision ?? null, levels: caps.levels,
      defaultLevel: caps.base, override, current: override ?? caps.base }
  }

  apply(sessionId: string, model: RuntimeModel, entity?: Id, character?: Id): RuntimeModel {
    const value = this.read(sessionId, model, entity, character)?.override
    return value ? { ...model, reasoning: value } : model
  }

  set(sessionId: string, model: RuntimeModel, choice: Choice, entity?: Id, character?: Id) {
    return this.db.transaction(() => {
      const info = this.read(sessionId, model, entity, character)
      if (!info || info.modelKey !== choice.modelKey || info.revision !== choice.revision) throw new Error('模型或推理设置已变化，请重新打开菜单。')
      if (choice.level !== null && !info.levels.includes(choice.level)) throw new Error('该模型不支持此推理强度。')
      this.db.connection.prepare(`INSERT INTO runtime_settings(key,value_json,updated_at) VALUES(?,?,?)
        ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at`)
        .run('effort:' + sessionId + ':' + info.modelKey, JSON.stringify({ level: choice.level, revision: randomUUID() }), Date.now())
      return this.read(sessionId, model, entity, character)!
    })
  }
}
