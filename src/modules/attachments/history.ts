import { parseStoredIdentity } from '@eden/store'
import { attachmentSnapshotsSchema } from '@eden/api'
import type { AttachmentSnapshot } from '@eden/api'
import type { EdenDatabase } from '@eden/store'
import { attachmentAudienceKey } from '../../foundation/turn-input-context.ts'

const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
function identity(metadata: Record<string, unknown>, actorId?: string | number) {
  const actors = Array.isArray(metadata.participants) ? metadata.participants.map(object) : []
  const actor = actorId === undefined ? (actors.length === 1 ? actors[0] : undefined)
    : actors.find(value => String(value.actorId) === String(actorId))
  const character = actor?.characterId ?? actor?.characterID
  return { audience: attachmentAudienceKey(metadata),
    actor: actor ? JSON.stringify([actor.actorId, character ?? null]) : undefined }
}

export interface HistoricalAttachment extends AttachmentSnapshot { receivedAt: number }

/** Durable inputs are the attachment index, independent of SDK context retention and compaction. */
export function historicalAttachments(database: EdenDatabase, sessionId: string, turnId: string, actorId?: string | number): Iterable<HistoricalAttachment> {
  const current = database.connection.prepare(`SELECT i.rowid AS position,i.metadata_json,c.source_channel FROM inputs i
    JOIN sessions s ON s.id=i.session_id JOIN session_classification c ON c.session_id=i.session_id
    WHERE i.session_id=? AND i.turn_id=? AND i.state='running' AND s.status='active'`).get(sessionId, turnId)
  if (!current) throw new Error('Attachment access requires the active input in this session')
  const metadata = object(parseStoredIdentity(String(current.metadata_json))), channel = object(metadata.channelContext)
  const environment = object(metadata.environment), scope = identity(metadata, actorId)
  if (current.source_channel === 'douyin' && (metadata.sourceChannel !== 'douyin' || typeof channel.senderId !== 'string' || !channel.senderId || !scope.actor))
    throw new Error('无法确认历史附件的发送者和角色范围，请重新附上文件')
  if (current.source_channel === 'qq' && (environment.channelAudience !== 'qq_private' || !scope.actor))
    throw new Error('共享群输入无法确认附件作者，请重新附上文件')
  if (actorId !== undefined && !scope.actor) throw new Error('当前角色不属于附件会话')
  const rows = database.connection.prepare(`SELECT metadata_json,created_at FROM inputs WHERE session_id=? AND rowid<?
    AND state='completed' AND kind='prompt' ORDER BY rowid DESC`).iterate(sessionId, current.position!)
  return (function* () {
    for (const row of rows) {
      const previous = object(parseStoredIdentity(String(row.metadata_json))), candidate = identity(previous, actorId)
      if (previous.job || candidate.audience !== scope.audience || candidate.actor !== scope.actor) continue
      for (const attachment of attachmentSnapshotsSchema.parse(previous.attachments ?? []))
        yield { ...attachment, receivedAt: Number(row.created_at) }
    }
  })()
}
