import { invalidateInbox } from '../../foundation/inbox-events.ts'
import { recordFilter } from '../accounts/index.ts'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { memoInfoSchema, memoListSchema, toJson } from '@eden/api'
import type { MemoInfo } from '@eden/api'
import type { EdenDatabase } from '@eden/store'

export class MemoNotifications {
  constructor(private readonly database: EdenDatabase) {}
  forJob(jobId: string): MemoInfo | undefined {
    const row = this.database.connection.prepare('SELECT memo_json FROM memo_notifications WHERE job_id=?').get(jobId)
    return row ? memoInfoSchema.parse(JSON.parse(String(row.memo_json))) : undefined
  }
  recordInTransaction(jobId: string, memo: MemoInfo): void {
    if (!this.database.inTransaction) throw new Error('Memo notification requires an owning transaction')
    this.database.connection.prepare(`INSERT INTO memo_notifications(id,memo_id,job_id,memo_json,created_at)
      VALUES(?,?,?,?,?) ON CONFLICT(job_id) DO NOTHING`).run(randomUUID(), memo.id, jobId, JSON.stringify(memo), Date.now())
    invalidateInbox(this.database)
  }
  inbox(limit = 80) {
    const visible = recordFilter(this.database, 'memo', 'm.memo_id')
    const row = this.database.connection.prepare(`SELECT COUNT(*) AS unread, MAX(n.seq) AS through
      FROM notification_inbox n JOIN memo_notifications m ON n.source=m.id
      WHERE n.kind='memo' AND n.read_at IS NULL AND ${visible}`).get()!
    return { unread: Number(row.unread), through: Number(row.through ?? 0), items: this.list(limit, true) }
  }
  acknowledgeAll(through: number) {
    z.number().int().positive().parse(through)
    const result = this.database.connection.prepare(`UPDATE memo_notifications SET read_at=?
      WHERE read_at IS NULL AND ${recordFilter(this.database, 'memo', 'memo_id')}
      AND id IN (SELECT source FROM notification_inbox WHERE kind='memo' AND seq<=? AND read_at IS NULL)`)
      .run(Date.now(), through)
    if (result.changes) invalidateInbox(this.database)
    return { changed: Number(result.changes) }
  }
  list(limit = 80, unreadFirst = false) {
    const order = unreadFirst ? 'read_at IS NULL DESC,' : ''
    const count = memoListSchema.parse({ limit }).limit
    return this.database.connection.prepare(`SELECT * FROM memo_notifications WHERE ${recordFilter(this.database, 'memo', 'memo_id')} ORDER BY ${order} created_at DESC,id DESC LIMIT ?`).all(count).map(row => ({
      id: String(row.id), jobId: String(row.job_id), memo: memoInfoSchema.parse(JSON.parse(String(row.memo_json))),
      createdAt: Number(row.created_at), readAt: row.read_at === null ? null : Number(row.read_at),
    }))
  }
  acknowledge(id: string) {
    z.uuid().parse(id)
    const result = this.database.connection.prepare(`UPDATE memo_notifications SET read_at=COALESCE(read_at,?) WHERE ${recordFilter(this.database, 'memo', 'memo_id')} AND id=?`).run(Date.now(), id)
    if (result.changes !== 1) throw new Error('Memo notification not found')
    invalidateInbox(this.database)
    return toJson({ id, acknowledged: true })
  }
}
