import type { EdenDatabase } from '@eden/store'
import { accountFilter, recordFilter } from '../accounts/index.ts'
import { invalidateInbox } from '../../foundation/inbox-events.ts'

export class NotificationInbox {
  constructor(private readonly database: EdenDatabase) {}

  private visible() {
    return `FROM notification_inbox n
      LEFT JOIN desktop_reminders d ON n.kind='desktop' AND d.id=n.source
      LEFT JOIN memo_notifications m ON n.kind='memo' AND m.id=n.source
      LEFT JOIN events e ON n.kind='session' AND e.id=n.source
      LEFT JOIN sessions s ON s.id=COALESCE(e.session_id,d.session_id)
      WHERE ((m.id IS NOT NULL AND ${recordFilter(this.database,'memo','m.memo_id')})
        OR (s.status!='deleted' AND ${accountFilter(this.database,'s.id')}
        AND (d.id IS NOT NULL OR (e.id IS NOT NULL AND NOT EXISTS
          (SELECT 1 FROM session_archives a WHERE a.session_id=s.id)))))`
  }

  list({ before, filter = 'all', countOnly }: { before?: number | undefined; filter?: string; countOnly?: boolean | undefined } = {}) {
    const db = this.database.connection
    const visible = this.visible()
    const unread = db.prepare(`SELECT count(*) AS count ${visible} AND n.read_at IS NULL`).get()!
    if (countOnly) return { unread: Number(unread.count), through: 0, more: false, items: [] }
    const through = db.prepare(`SELECT n.seq ${visible} ORDER BY n.seq DESC LIMIT 1`).get()
    const rows = db.prepare(`SELECT n.seq,n.kind,n.read_at,
      CASE WHEN EXISTS(SELECT 1 FROM session_classification c WHERE c.session_id=s.id
        AND c.purpose='user_chat' AND c.source_channel='app') THEN s.id END AS sessionId,
      COALESCE(d.title,json_extract(m.memo_json,'$.title'),s.title) AS title,
      COALESCE(d.message,substr(json_extract(m.memo_json,'$.content'),1,500),
        CASE e.kind WHEN 'turn.completed' THEN '回复已完成' ELSE '本轮回复未完成' END) AS body,
      COALESCE(d.created_at,m.created_at,e.created_at) AS createdAt
      ${visible} AND n.seq<? AND (?='all' OR n.kind=?) ORDER BY n.seq DESC LIMIT 31`)
      .all(before ?? Number.MAX_SAFE_INTEGER, filter, filter)
    return { unread: Number(unread.count), through: Number(through?.seq ?? 0), more: rows.length > 30,
      items: rows.slice(0,30).map(({ read_at, ...row }) => ({ seq: Number(row.seq), kind: String(row.kind), title: String(row.title), body: String(row.body),
        sessionId: row.sessionId == null ? null : String(row.sessionId), createdAt: Number(row.createdAt), read: read_at !== null })) }
  }

  read(input: { seq: number } | { through: number }) {
    const db = this.database.connection
    const changed = this.database.transaction(() => {
      // The high-water mark protects items arriving after the list was rendered.
      const condition = 'seq' in input ? 'n.seq=?' : 'n.seq<=?'
      const bound = 'seq' in input ? input.seq : input.through
      const where = `${this.visible()} AND n.read_at IS NULL AND ${condition}`
      const now = Date.now()
      const memo = db.prepare(`UPDATE memo_notifications SET read_at=? WHERE id IN
        (SELECT m.id ${where} AND n.kind='memo')`).run(now,bound)
      const other = db.prepare(`UPDATE notification_inbox SET read_at=? WHERE seq IN
        (SELECT n.seq ${where} AND n.kind!='memo')`).run(now,bound)
      return Number(memo.changes) + Number(other.changes)
    })
    if (changed) invalidateInbox(this.database)
    return { changed }
  }
}
