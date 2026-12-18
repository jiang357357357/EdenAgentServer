import { parseStoredIdentity } from '@eden/store'
import { attachmentSnapshotsSchema } from '@eden/api'
import type { AttachmentSnapshot } from '@eden/api'
import type { EdenDatabase } from '@eden/store'
import { attachmentAudienceKey } from '../../foundation/turn-input-context.ts'

const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
function assertHistoryAudience(metadata: Record<string, unknown>, source: unknown) {
  const channel = object(metadata.channelContext), environment = object(metadata.environment)
  if (source === 'douyin' && (metadata.sourceChannel !== 'douyin' || typeof channel.senderId !== 'string' || !channel.senderId))
    throw new Error('无法确认上一张图片的发送者范围，请重新附上图片')
  // Shared QQ inputs can contain multiple authors; their aggregate metadata cannot authorize historical reuse.
  if (source === 'qq' && environment.channelAudience !== 'qq_private')
    throw new Error('无法确认群聊上一张图片的发送者范围，请重新附上图片')
}
function audience(metadata: Record<string, unknown>, actorId?: string | number) {
  const participants = Array.isArray(metadata.participants) ? metadata.participants.map(object) : []
  const actor = actorId === undefined ? (participants.length === 1 ? participants[0] : undefined)
    : participants.find(value => String(value.actorId) === String(actorId))
  return { conversation: attachmentAudienceKey(metadata),
    actor: actor && (actor.characterId !== undefined || actor.characterID !== undefined)
      ? JSON.stringify([actor.actorId, actor.characterId ?? actor.characterID]) : undefined }
}

/** Only the nearest earlier image input from the same conversation audience and acting character may be reused. */
export function recentStickerImages(database: EdenDatabase, sessionId: string, turnId: string, actorId?: string | number): AttachmentSnapshot[] {
  const current = database.connection.prepare(`SELECT i.rowid AS position,i.metadata_json,c.source_channel FROM inputs i
    JOIN session_classification c ON c.session_id=i.session_id WHERE i.session_id=? AND i.turn_id=? AND i.state='running'`).get(sessionId, turnId)
  if (!current) throw new Error('Attachment access requires the active input in this session')
  const metadata = object(parseStoredIdentity(String(current.metadata_json))), scope = audience(metadata, actorId)
  assertHistoryAudience(metadata, current.source_channel)
  if (!scope.actor) throw new Error('无法确认上一张图片的角色与会话范围，请重新附上图片')
  const rows = database.connection.prepare(`SELECT metadata_json,state FROM inputs WHERE session_id=? AND rowid<? AND kind='prompt' ORDER BY rowid DESC`)
    .iterate(sessionId, current.position!)
  for (const row of rows) {
    const previous = object(parseStoredIdentity(String(row.metadata_json)))
    const previousScope = audience(previous, actorId)
    if (previous.job || previousScope.conversation !== scope.conversation) continue
    const images = attachmentSnapshotsSchema.parse(previous.attachments ?? []).filter(value => value.kind === 'image')
    if (!images.length) continue
    if (previousScope.actor !== scope.actor) throw new Error('最近图片的角色范围已变化，请重新附上图片后收藏')
    if (row.state !== 'completed') throw new Error('最近的图片输入尚未完成或已取消，请重新附上图片后收藏')
    return images
  }
  throw new Error('当前会话没有可安全引用的上一张图片，请重新附上图片')
}
