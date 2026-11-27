import type { JsonValue } from '@eden/api'
import { isDeepStrictEqual } from 'node:util'

/** Remove only summary fields already supplied with the same value by their detailed counterpart. */
function summaryDifference(summary: Record<string, JsonValue>, detail: Record<string, JsonValue>): Record<string, JsonValue> {
  return Object.fromEntries(Object.entries(summary).flatMap(([key, value]) => {
    if (Object.hasOwn(detail, key) && isDeepStrictEqual(value, detail[key])) return []
    const previous = detail[key]
    if (value && typeof value === 'object' && !Array.isArray(value)
      && previous && typeof previous === 'object' && !Array.isArray(previous)) {
      const remaining = summaryDifference(value, previous)
      return Object.keys(remaining).length ? [[key, remaining]] : []
    }
    return [[key, value]]
  }))
}

function descriptiveFields(source: Record<string, JsonValue>): Record<string, JsonValue> {
  const { system_prompt: _snake, systemPrompt: _camel, ...rest } = source
  for (const key of ['setting_summary', 'settingSummary']) {
    const summary = source[key]
    if (!summary || typeof summary !== 'object' || Array.isArray(summary)) continue
    const remaining = summaryDifference(summary, source)
    if (Object.keys(remaining).length) rest[key] = remaining
    else delete rest[key]
  }
  return rest
}

/** Use the selected character's own identity text; host rules describe operating conditions. */
export function characterIdentity(participant: JsonValue): string {
  const value = object(participant), profile = object(value.profile)
  const character = object(profile.character ?? value.character)
  const prompt = character.system_prompt ?? character.systemPrompt ?? profile.system_prompt ?? profile.systemPrompt
  if (typeof prompt === 'string' && prompt.trim()) return prompt.trim()
  const name = character.name ?? value.characterName ?? profile.name ?? value.assistantName
  return typeof name === 'string' && name.trim() ? `你是${name.trim()}。` : ''
}

export function identityPrompt(identity: string, rules: string, context: JsonValue, identityExtension = ''): string {
  const prefix = [identity, identityExtension].filter(Boolean).join('\n\n')
  return `${prefix ? prefix + '\n\n' : ''}${rules}\n${JSON.stringify(context)}`
}

/** Identity is already present as system prose; keep only descriptive fields in JSON. */
export function characterContext(participant: JsonValue): JsonValue {
  const value = object(participant), profile = object(value.profile)
  return { ...value,
    ...(value.profile ? { profile: { ...descriptiveFields(profile),
      ...(profile.character ? { character: descriptiveFields(object(profile.character)) } : {}) } } : {}),
    ...(value.character ? { character: descriptiveFields(object(value.character)) } : {}),
  }
}
function object(value: JsonValue | undefined): Record<string, JsonValue> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}
