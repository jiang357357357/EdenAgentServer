import { toJson } from '@eden/api'
import type { JsonValue } from '@eden/api'
import type { AttachmentRepository } from './repository.ts'
import { modelAttachments } from './model-attachments.ts'

const object = (value: JsonValue | undefined): Record<string, JsonValue> => value && typeof value === 'object' && !Array.isArray(value) ? value : {}
function supportsHistory(source: Record<string, JsonValue>) {
  if (source.job) return false
  if (source.sourceChannel === 'qq') return object(source.environment).channelAudience === 'qq_private'
  if (source.sourceChannel !== 'douyin') return true
  const channel = object(source.channelContext)
  return typeof channel.senderId === 'string' && Boolean(channel.senderId)
    && Array.isArray(source.participants) && source.participants.length === 1
}

/** Recent references survive model context compaction; the complete catalog remains paginated on demand. */
export function attachmentSessionContext(repository: AttachmentRepository, sessionId: string, turnId: string, metadata?: JsonValue, actorId?: string | number): JsonValue {
  const source = object(metadata)
  // Missing legacy author metadata must disable history access, not prevent an ordinary new chat from executing.
  if (!repository.active(sessionId, turnId) || !supportsHistory(source)) return source
  const page = repository.history(sessionId, turnId, actorId, 0, 10)
  return { ...source, attachmentHistory: toJson({ attachments: modelAttachments(page.attachments), hasMore: page.nextOffset !== null }) }
}
