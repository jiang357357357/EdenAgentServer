import { parseStoredIdentity } from '@eden/store'
import { attachmentSnapshotsSchema } from '@eden/api'
import type { AttachmentSnapshot } from '@eden/api'
import type { EdenDatabase } from '@eden/store'
import { recentStickerImages } from './recent-image.ts'
import { historicalAttachments } from './history.ts'

export class AttachmentRepository {
  constructor(private readonly database: EdenDatabase) {}
  active(sessionId: string, turnId: string): boolean {
    return Boolean(this.database.connection.prepare(`SELECT 1 FROM inputs i JOIN sessions s ON s.id=i.session_id
      WHERE i.session_id=? AND i.turn_id=? AND i.state='running' AND s.status='active'`).get(sessionId, turnId))
  }

  current(sessionId: string, turnId: string): AttachmentSnapshot[] {
    const row = this.database.connection.prepare(`SELECT inputs.metadata_json FROM inputs
      JOIN sessions ON sessions.id = inputs.session_id
      WHERE inputs.session_id = ? AND inputs.turn_id = ? AND inputs.state = 'running' AND sessions.status = 'active'`)
      .get(sessionId, turnId)
    if (!row) throw new Error('Attachment access requires the active input in this session')
    const metadata: unknown = parseStoredIdentity(String(row.metadata_json))
    const value = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata as Record<string, unknown> : {}
    return attachmentSnapshotsSchema.parse(value.attachments ?? [])
  }
  history(sessionId: string, turnId: string, actorId?: string | number, offset = 0, limit = 20) {
    const attachments = [], rows = historicalAttachments(this.database, sessionId, turnId, actorId)
    let index = 0
    for (const snapshot of rows) {
      if (index++ < offset) continue
      if (attachments.length === limit) return { attachments, nextOffset: offset + attachments.length }
      attachments.push(snapshot)
    }
    return { attachments, nextOffset: null }
  }

  resolve(sessionId: string, turnId: string, blobId: string, actorId?: string | number): AttachmentSnapshot {
    const current = this.current(sessionId, turnId).find(value => value.blobId === blobId)
    if (current) return current
    for (const snapshot of historicalAttachments(this.database, sessionId, turnId, actorId)) if (snapshot.blobId === blobId) {
      const { receivedAt: _receivedAt, ...attachment } = snapshot
      return attachment
    }
    throw new Error('当前输入及已授权的会话历史中不存在该附件')
  }
  stickerImage(sessionId: string, turnId: string, blobId?: string, actorId?: string | number): AttachmentSnapshot {
    if (blobId) {
      const selected = this.resolve(sessionId, turnId, blobId, actorId)
      if (selected.kind !== 'image') throw new Error('所选附件不是图片')
      return selected
    }
    const current = this.current(sessionId, turnId).filter(value => value.kind === 'image')
    const images = current.length ? current : recentStickerImages(this.database, sessionId, turnId, actorId)
    if (images.length !== 1) throw new Error('最近一条图片消息包含多张图片，请用明确的 blobId 选择要收藏的那一张')
    return images[0]!
  }
}
