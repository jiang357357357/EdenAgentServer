import { characterIdentity, characterContext } from '../../../model-prompts/character-identity.ts'
import { modelParticipant } from '@eden/api'
import { createHash } from 'node:crypto'
import type { JsonValue } from '@eden/api'

const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value) ?? '').digest('hex')

/** Text/JSON heuristic only: image tokens and provider framing are not locally measurable. */
export function estimateRequestTokens(value: unknown): number {
  if (Array.isArray(value) && value.length === 0) return 0
  const text = typeof value === 'string' ? value : JSON.stringify(value, (key, item) => key === 'image_url' ? '[image omitted]' : item) ?? ''
  return Math.ceil(quarterTokens(text) / 4)
}

const wideChar = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Extended_Pictographic}]/u
function quarterTokens(text:string) {
  let size = text.length
  for (const char of text) if (char.charCodeAt(0) >= 0xa9 && wideChar.test(char)) size += 3
  return size
}

// Only numeric sizes and existing content digests survive between calls in the same turn.
export class RequestSizeCache {
  private sizes = new Map<string,number>()
  private toolSize?: { fingerprint:string; tokens:number }

  tools(fingerprint:string, tools:unknown) {
    if (this.toolSize?.fingerprint !== fingerprint)
      this.toolSize = { fingerprint, tokens:estimateRequestTokens(tools) }
    return this.toolSize.tokens
  }

  history(messages:Record<string,unknown>[], fingerprints:string[]) {
    const next = new Map<string,number>()
    let size = 0
    for (const [i,message] of messages.entries()) {
      if (message.role === 'system' || message.role === 'developer') continue
      const key = fingerprints[i]!
      const units = this.sizes.get(key) ?? quarterTokens(JSON.stringify(message, (k,v) => k === 'image_url' ? '[image omitted]' : v))
      next.set(key,units)
      size += units + 1 // comma, or the opening bracket
    }
    this.sizes = next
    return size ? Math.ceil((size + 1) / 4) : 0
  }
}

export function requestContext(snapshot: unknown, metadata: unknown, previous: unknown, actorId?: string | number, sizes = new RequestSizeCache()): Record<string, JsonValue> {
  const request = object(snapshot), payload = object(request.payload), prior = object(previous)
  const messages = Array.isArray(payload.messages) ? payload.messages.map(object) : []
  const prefix = messages.filter(message => message.role === 'system' || message.role === 'developer')
  const categories = promptCategories(prefix, request, metadata, actorId)
  const identity = { provider: request.provider ?? null, model: request.model ?? null, reasoning: payload.reasoning_effort ?? null, system: prefix, tools: payload.tools ?? [] }
  const fingerprint = hash(identity)
  const stable = prior.promptCacheFingerprint === fingerprint
  const messageFingerprints = messages.map(message => hash(message))
  const oldMessages = Array.isArray(prior.messageFingerprints) ? prior.messageFingerprints : []
  let commonPrefixMessageCount = 0
  if (stable) while (commonPrefixMessageCount < messageFingerprints.length
    && messageFingerprints[commonPrefixMessageCount] === oldMessages[commonPrefixMessageCount]) commonPrefixMessageCount++
  const epoch = typeof prior.promptCacheEpoch === 'number' ? prior.promptCacheEpoch : 0
  return { ...categories, tools: sizes.tools(fingerprint, identity.tools),
    history: sizes.history(messages, messageFingerprints),
    tokenizer: 'text-json-heuristic', promptCacheFingerprint: fingerprint,
    messageFingerprints, commonPrefixMessageCount, prefixComparison: 'whole-message-json-local-not-provider-cache',
    promptCacheEpoch: stable ? epoch : epoch + 1,
    promptCacheInvalidationReason: stable ? 'stable' : epoch ? 'fingerprint' : 'initial' }
}

function promptCategories(prefix: Record<string, unknown>[], request: Record<string, unknown>, metadata: unknown, actorId?: string | number) {
  let systemText = prefix.map(message => typeof message.content === 'string' ? message.content : JSON.stringify(message.content)).join('\n')
  let skills = 0, character = 0
  const hints = Array.isArray(request.promptHints) ? request.promptHints.map(object) : []
  for (const hint of hints) {
    if (hint.name !== 'list_skills' || typeof hint.text !== 'string' || !systemText.includes(hint.text)) continue
    skills += estimateRequestTokens(hint.text)
    systemText = systemText.replace(hint.text, '')
  }
  const participants = object(metadata).participants
  for (const participant of Array.isArray(participants) ? participants : []) {
    if (actorId !== undefined && String(object(participant).actorId) !== String(actorId)) continue
    const projected = modelParticipant(participant)
    const text = [JSON.stringify(characterContext(projected)), JSON.stringify(projected), JSON.stringify(participant)].find(candidate => systemText.includes(candidate))
    if (!text) continue
    const identity = characterIdentity(modelParticipant(participant))
    if (identity && systemText.startsWith(identity + '\n\n')) {
      character += estimateRequestTokens(identity)
      systemText = systemText.slice(identity.length + 2)
    }
    character += estimateRequestTokens(text)
    systemText = systemText.replace(text, '')
  }
  return { character, skills, system: estimateRequestTokens(systemText) }
}
