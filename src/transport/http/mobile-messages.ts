import type { DurableEvent } from '@eden/api'
import { z } from 'zod'

const uuid = z.string().uuid()
export const mobileAssetId = z.union([uuid, z.string().regex(/^inline-[0-9]{1,4}$/)])
const characterId = z.union([z.number(), z.string().regex(/^[1-9][0-9]*$/)])
  .transform(Number).pipe(z.number().int().positive().safe())
const imageMime = /^image\/(?:png|jpeg|gif|webp|avif)$/i
export const mobileAudioMime = /^audio\/(?:wav|x-wav|wave|vnd\.wave|mpeg|mp4|aac|ogg|opus|webm|flac|x-flac)$/i
export const mobileEventKinds = [
  'agent.message_start', 'agent.message_update', 'agent.message_end', 'character.sticker.sent',
] as const

export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function mobileCharacterId(value: unknown): number | null {
  const parsed = characterId.safeParse(value)
  return parsed.success ? parsed.data : null
}

type MobilePart =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string; status: 'running' | 'completed' }
  | { type: 'attachment' | 'image' | 'audio' | 'sticker'; name: string; asset?: string; event_id?: string; mime?: string; byte_length?: number; sha256?: string }
  | { type: 'speech'; asset: string; event_id: string; duration_ms: number | null }
  | MobileToolPart

type MobileToolPart = {
  type: 'tool'
  name: string
  call_id?: string
  input?: string
  output?: string
  status?: 'running' | 'completed' | 'error' | 'aborted'
}

const traceTextLimit = 24_000
const traceClipped = '\n…（手机端显示部分内容）'

export function clipTrace(text: string, limit = traceTextLimit) {
  return text.length > limit ? text.slice(0, Math.max(0, limit - traceClipped.length)) + traceClipped : text
}

function tracePart(block: Record<string, unknown>, final: boolean): MobilePart | undefined {
  if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim())
    return { type: 'thinking', text: clipTrace(block.thinking), status: final ? 'completed' : 'running' }
  if (block.type !== 'toolCall' || typeof block.name !== 'string') return undefined
  return {
    type: 'tool', name: block.name,
    ...(typeof block.id === 'string' ? { call_id: block.id } : {}),
    ...(block.arguments === undefined ? {} : { input: clipTrace(JSON.stringify(block.arguments, null, 2), 12_000) }),
  }
}

export interface MobileMessage {
  id: string
  text: string
  outgoing: boolean
  turn_id?: string | null
  sender_name?: string | null
  sender_actor_id?: string | null
  sender_character_id?: number | null
  sender_event_id?: string | null
  created_at: number
  parts: MobilePart[]
}

function actorId(value: unknown): string | null {
  if (typeof value === 'string') return value || null
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : null
}

export function mobileSticker(event: DurableEvent) {
  const payload = record(event.payload)
  const part = record(payload.part ?? payload.sticker)
  const sticker_id = mobileCharacterId(part.stickerId ?? part.stickerID ?? part.id)
  const character_id = mobileCharacterId(part.characterId ?? part.characterID ?? part.character)
  return sticker_id && character_id ? { sticker_id, character_id } : null
}

function stickerMessage(event: DurableEvent, payload: Record<string, unknown>): MobileMessage {
  const sticker = mobileSticker(event)
  const part = record(payload.part ?? payload.sticker)
  const name = typeof part.alt === 'string' && part.alt.trim() ? part.alt
    : typeof part.name === 'string' && part.name.trim() ? part.name : '角色表情'
  const speaker = record(payload.speaker)
  return { id: event.id, text: '[表情]', outgoing: false, created_at: event.createdAt,
    turn_id: event.turnId, sender_actor_id: actorId(speaker.actorId ?? record(payload.actor).actorId),
    sender_character_id: sticker?.character_id ?? null, sender_event_id: event.id,
    parts: [{ type: 'sticker', name, ...(sticker ? { asset: event.id, event_id: event.id } : {}) }] }
}

function attachmentMime(block: Record<string, unknown>) {
  if (typeof block.mime === 'string') return block.mime
  if (block.type !== 'image') return ''
  return typeof block.mimeType === 'string' ? block.mimeType : 'image/png'
}

function attachmentAsset(block: Record<string, unknown>, mime: string, index: number) {
  const checked = uuid.safeParse(block.blobId)
  if (checked.success) return checked.data
  if (block.type === 'image' && imageMime.test(mime) && typeof block.data === 'string'
    && block.data.length > 0 && index < 10_000) return `inline-${index}`
}

function fileMetadata(block: Record<string, unknown>) {
  return {
    ...(typeof block.byteLength === 'number' ? { byte_length: block.byteLength } : {}),
    ...(typeof block.sha256 === 'string' && /^[a-f0-9]{64}$/.test(block.sha256) ? { sha256: block.sha256 } : {}),
  }
}

function messagePart(raw: unknown, index: number, event: DurableEvent, outgoing: boolean): MobilePart | undefined {
  const block = record(raw)
  if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
    return { type: 'text', text: block.text }
  }
  const final = event.kind === 'agent.message_end'
  if (block.type !== 'attachment' && block.type !== 'file' && block.type !== 'image') {
    return outgoing ? undefined : tracePart(block, final)
  }
  const mime = attachmentMime(block)
  const image = imageMime.test(mime)
  const asset = final ? attachmentAsset(block, mime, index) : undefined
  return {
    type: mobileAudioMime.test(mime) ? 'audio' : image ? 'image' : 'attachment',
    name: typeof block.filename === 'string' && block.filename ? block.filename : image ? '消息图片' : '附件',
    ...(asset ? { asset, event_id: event.id, mime } : {}),
    ...fileMetadata(block),
  }
}

export function mobileMessage(event: DurableEvent): MobileMessage[] {
  const payload = record(event.payload)
  if (event.kind === 'character.sticker.sent') return [stickerMessage(event, payload)]

  const message = record(payload.message)
  if (payload.hidden === true || message.display === false || message.internalHandoff === true
    || (message.role !== 'user' && message.role !== 'assistant')) return []
  const outgoing = message.role === 'user'
  const content = message.content
  const blocks = Array.isArray(content) ? content : [{ type: 'text', text: content }]
  const parts = blocks.map((block, index) => messagePart(block, index, event, outgoing))
    .filter((part): part is MobilePart => part !== undefined)
  if (!parts.length) return []

  return [projectMessage(event, payload, message, parts, outgoing)]
}

function projectMessage(event: DurableEvent, payload: Record<string, unknown>,
  message: Record<string, unknown>, parts: MobilePart[], outgoing: boolean): MobileMessage {
  const speaker = record(message.speaker ?? payload.speaker)
  const name = speaker.characterName ?? speaker.actorName
  const id = payload.messageId ?? payload.messageID
  return {
    id: typeof id === 'string' && id ? id : event.id,
    text: parts.map(part => part.type === 'text' ? part.text : ['tool', 'thinking'].includes(part.type) ? '' : '[附件]')
      .filter(Boolean).join('\n\n'),
    outgoing,
    turn_id: event.turnId,
    sender_name: !outgoing && typeof name === 'string' ? name : null,
    sender_actor_id: outgoing ? null : actorId(speaker.actorId ?? record(payload.actor).actorId),
    sender_character_id: outgoing ? null : mobileCharacterId(speaker.characterID ?? speaker.characterId),
    sender_event_id: !outgoing && event.kind === 'agent.message_end' ? event.id : null,
    created_at: event.createdAt, parts,
  }
}
