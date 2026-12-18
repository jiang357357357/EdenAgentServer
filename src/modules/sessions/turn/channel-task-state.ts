import { parseStoredIdentity } from '@eden/store'
import type { EdenDatabase } from '@eden/store'
import type { JsonValue } from '@eden/api'
import type { SessionInput } from '../contracts.ts'

const object = (value: JsonValue | undefined): Record<string, JsonValue> => value && typeof value === 'object' && !Array.isArray(value) ? value : {}
function mediaKind(metadata: Record<string, JsonValue>) {
  const channel = object(metadata.channelContext)
  if (channel.video === true) return 'video'
  if (channel.gallery) return 'gallery'
  if (Array.isArray(metadata.attachments) && metadata.attachments.some(value => object(value).kind === 'image')) return 'image'
}

/** Fresh host facts supersede conversational claims about cancelled or completed work. Original history is retained. */
export function channelTaskState(database: EdenDatabase, input: SessionInput): JsonValue {
  const metadata = object(input.metadata), channel = object(metadata.channelContext)
  if (metadata.sourceChannel !== 'douyin') return input.metadata ?? {}
  const position = database.connection.prepare('SELECT rowid AS position FROM inputs WHERE id=? AND session_id=?').get(input.id, input.sessionId)?.position
  if (position === undefined) return input.metadata ?? {}
  const rows = database.connection.prepare(`SELECT state,created_at,metadata_json FROM inputs WHERE session_id=? AND rowid<?
    AND kind='prompt' ORDER BY rowid DESC LIMIT 32`).all(input.sessionId, position)
  const media: JsonValue[] = []
  const active = Number(database.connection.prepare(`SELECT COUNT(*) AS count FROM inputs WHERE session_id=? AND rowid<? AND kind='prompt'
    AND state IN ('queued','running') AND json_extract(metadata_json,'$.sourceChannel')='douyin'
    AND json_extract(metadata_json,'$.channelContext.senderId') IS ? AND json_extract(metadata_json,'$.channelContext.kind') IS ?
    AND json_extract(metadata_json,'$.job') IS NULL`).get(input.sessionId, position,
      typeof channel.senderId === 'string' ? channel.senderId : null, typeof channel.kind === 'string' ? channel.kind : null)!.count)
  for (const row of rows) {
    const previous = object(parseStoredIdentity(String(row.metadata_json)) as JsonValue), context = object(previous.channelContext)
    if (previous.sourceChannel !== 'douyin' || previous.job || context.senderId !== channel.senderId || context.kind !== channel.kind) continue
    const kind = mediaKind(previous)
    if (kind && media.length < 4) media.push({ kind, state: String(row.state), receivedAt: new Date(Number(row.created_at)).toISOString() })
  }
  return { ...metadata, channelContext: { ...channel, task_state: { otherEarlierActiveRequests: active, recentMedia: media } } }
}
