import { DOUYIN_GALLERY_MAX_IMAGES, douyinTurnSchema, QQ_SHARED_HISTORY_PROTOCOL,
  qqSharedContextSchema, replyLengthSchema, toJson } from '@eden/api'
import type { JsonValue, QqSharedContext, SessionSourceChannel } from '@eden/api'
import { z } from 'zod'

const voiceCall = z.object({ kind: z.literal('voice_call'), greeting: z.string().optional() }).strict()
const qqPrivate = z.object({ reply_length: replyLengthSchema.optional(), prompt_mode_enabled: z.boolean().optional() }).strict()
const douyin = z.object({ channel: z.literal('douyin'), kind: douyinTurnSchema.shape.kind, senderId: douyinTurnSchema.shape.sender_id,
  reply_length: replyLengthSchema.optional(), video: z.literal(true).optional(),
  gallery: z.object({ total: z.number().int().positive().max(DOUYIN_GALLERY_MAX_IMAGES) }).strict().optional() }).strict()

export type TurnInputContext =
  | { kind: 'desktop_reminder'; reminderId: string; title: string; message: string; createdAt: number }
  | z.infer<typeof voiceCall>
  | { kind: 'qq_private'; payload: z.infer<typeof qqPrivate> }
  | { kind: 'qq_shared'; payload: QqSharedContext }
  | { kind: 'douyin'; payload: z.infer<typeof douyin> }

export type TurnChannel = { kind: 'none' | 'qq_private' | 'douyin' }
  | { kind: 'qq_group'; shared: boolean }

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function turnChannel(source: Record<string, JsonValue>): TurnChannel {
  if (source.sourceChannel === 'douyin') return { kind: 'douyin' }
  if (source.sourceChannel !== 'qq') return { kind: 'none' }
  if (record(source.environment).channelAudience !== 'qq_group') return { kind: 'qq_private' }
  return { kind: 'qq_group', shared: record(source.channelContext).schema_version === QQ_SHARED_HISTORY_PROTOCOL }
}

export function voiceCallInteraction(metadata: unknown) {
  const source = record(metadata)
  if (source.sourceChannel !== undefined && !['app', 'esp32', 'core_call'].includes(String(source.sourceChannel))) return undefined
  // Earlier persisted turns put the call envelope in channelContext.
  const value = source.interaction === undefined ? source.channelContext : source.interaction
  if (record(value).kind !== 'voice_call') return undefined
  const parsed = voiceCall.safeParse(value)
  return parsed.success ? parsed.data : undefined
}

/** Keep the previous call attachment lookup scope for both storage formats. */
export function attachmentAudienceKey(source: Record<string, unknown>): string {
  const channel = record(source.channelContext), environment = record(source.environment)
  return JSON.stringify([source.sourceChannel ?? 'app', voiceCallInteraction(source)?.kind ?? channel.kind ?? environment.channelAudience ?? null,
    channel.senderId ?? environment.contactQq ?? null])
}

function assertChannel(actual: SessionSourceChannel, expected: SessionSourceChannel, audience?: unknown, group?: boolean) {
  if (actual !== expected || (group !== undefined && (audience === 'qq_group') !== group))
    throw new Error('本轮上下文与实际会话渠道不匹配')
}

export function turnInputMetadata(source: SessionSourceChannel, environment: JsonValue | undefined, input: TurnInputContext): {
  channelContext?: JsonValue; interaction?: JsonValue
} {
  const audience = record(environment).channelAudience
  switch (input.kind) {
    case 'desktop_reminder':
      assertChannel(source, 'app')
      return { interaction: toJson(input) }
    case 'voice_call':
      if (source !== 'esp32' && source !== 'core_call') assertChannel(source, 'app')
      return { interaction: toJson(voiceCall.parse(input)) }
    case 'qq_private':
      assertChannel(source, 'qq', audience, false)
      qqPrivate.parse(input.payload)
      return { channelContext: toJson(input.payload) }
    case 'qq_shared':
      assertChannel(source, 'qq', audience, true)
      qqSharedContextSchema.parse(input.payload)
      return { channelContext: toJson(input.payload) }
    case 'douyin':
      assertChannel(source, 'douyin')
      douyin.parse(input.payload)
      return { channelContext: toJson(input.payload) }
    default: return unsupportedContext(input)
  }
}

function unsupportedContext(_input: never): never { throw new Error('无法识别本轮输入上下文类型') }

export function restoreTurnInputContext(metadata: Record<string, JsonValue>): TurnInputContext | undefined {
  const channel = turnChannel(metadata)
  const payload = metadata.channelContext
  if (channel.kind === 'qq_group') {
    if (!channel.shared) throw new Error('历史群任务使用已停用的协议，请在群里重新发起请求')
    return { kind: 'qq_shared', payload: qqSharedContextSchema.parse(payload) }
  }
  if (payload === undefined || channel.kind === 'none') return voiceCallInteraction(metadata)
  switch (channel.kind) {
    case 'qq_private': return { kind: 'qq_private', payload: qqPrivate.parse(payload) }
    case 'douyin': return { kind: 'douyin', payload: douyin.parse(payload) }
  }
}
