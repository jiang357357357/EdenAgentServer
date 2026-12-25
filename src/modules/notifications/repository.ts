import { parseStoredIdentity } from '@eden/store'
import { accountFilter } from '../accounts/index.ts'
import { randomUUID } from 'node:crypto'
import { desktopReminderCreateSchema, desktopReminderSchema, desktopReminderIdSchema, desktopReminderListSchema, toJson } from '@eden/api'
import type { SessionRepository } from '../sessions/index.ts'

export class DesktopReminderRepository {
  constructor(private readonly sessions: SessionRepository) {}

  create(sessionId: string, turnId: string, raw: unknown, operationKey: string, actorId?: string | number) {
    const input = desktopReminderCreateSchema.parse(raw)
    const session = this.sessions.read(sessionId)
    if (session.status !== 'active' && !this.sessions.isRunningJobTurn(sessionId, turnId, ['memo.reminder', 'memo.reminder.redelivery']))
      throw new Error('Reminder requires an active session or its running reminder turn')
    const result = this.sessions.database.transaction(() => {
      const existing = this.sessions.database.connection.prepare('SELECT id FROM desktop_reminders WHERE operation_key=?').get(operationKey)
      if (existing) return { reminder: this.read(String(existing.id)) }
      const id = randomUUID(), now = Date.now()
      const participant = actorId == null || session.participants.length === 1 ? session.participants[0]
        : session.participants.find(item => item && typeof item === 'object' && !Array.isArray(item) && String(item.actorId) === String(actorId))
      const author = participant && typeof participant === 'object' && !Array.isArray(participant)
        ? { actorId: participant.actorId ?? null, characterId: participant.characterId ?? null,
          actorName: participant.actorName ?? '', characterName: participant.characterName ?? '',
          ...(typeof participant.avatarUrl === 'string' && participant.avatarUrl.length <= 2048 && participant.avatarUrl
            ? { avatarUrl: participant.avatarUrl } : {}) } : {}
      this.sessions.database.connection.prepare(`INSERT INTO desktop_reminders(id,session_id,turn_id,title,message,state,author_json,operation_key,created_at)
        VALUES(?,?,?,?,?,'pending',?,?,?)`).run(id, sessionId, turnId, input.title, input.message, JSON.stringify(author), operationKey, now)
      const reminder = this.read(id)
      return { reminder, event: this.sessions.events.insert(sessionId, turnId, 'desktop.reminder.created', toJson(reminder)) }
    })
    if (result.event) this.sessions.events.publish(result.event)
    return result.reminder
  }

  read(id: string) {
    desktopReminderIdSchema.parse({ id })
    const row = this.sessions.database.connection.prepare('SELECT * FROM desktop_reminders WHERE id=?').get(id)
    if (!row) throw new Error('Desktop reminder not found')
    this.sessions.ownership.assert(String(row.session_id))
    return desktopReminderSchema.parse({ id: row.id, sessionId: row.session_id, turnId: row.turn_id, title: row.title, message: row.message,
      state: row.state, author: parseStoredIdentity(String(row.author_json)), createdAt: row.created_at, displayedAt: row.displayed_at, closedAt: row.closed_at })
  }

  list(raw: unknown) {
    const input = desktopReminderListSchema.parse(raw)
    const db = this.sessions.database.connection
    let chats: ReturnType<SessionRepository['list']> | undefined
    return db.prepare(`SELECT id FROM desktop_reminders WHERE ${accountFilter(this.sessions.database, 'session_id')} AND (? OR state IN ('pending','displayed')) ORDER BY created_at,id LIMIT ?`)
      .all(Number(input.includeClosed), input.limit).map(row => {
        const item = this.read(String(row.id))
        const source = db.prepare('SELECT purpose,source_channel FROM session_classification WHERE session_id=?').get(item.sessionId)
        const app = source?.purpose === 'user_chat' && source.source_channel === 'app'
        if (app && db.prepare("SELECT 1 FROM sessions WHERE id=? AND status='deleted'").get(item.sessionId))
          return { ...item, chatSessionId: null }
        if (app) {
          const chat = this.sessions.read(item.sessionId)
          if (chat.participants.length <= 1 && !chat.archived && chat.status === 'active') return item
        }
        // Internal wake sessions are not chat destinations. Resolve only an owned, single-role app conversation.
        const author = item.author
        const id = characterId(author)
        if ((!app && source?.purpose !== 'self_awake') || id == null || !String(id).trim()) return { ...item, chatSessionId: null }
        chats ??= this.sessions.list(100, false, false, 'user_chat', 'app', false)
        const match = chats.find(chat => {
          const actor = chat.participants[0]
          return chat.participants.length === 1 && actor && typeof actor === 'object' && !Array.isArray(actor)
            && String(actor.characterId) === String(id)
        })
        return { ...item, chatSessionId: match?.id ?? null, ...(!match ? { canReply: true } : {}) }
      })
  }

  transition(id: string, state: 'displayed' | 'closed') {
    const result = this.sessions.database.transaction(() => {
      const current = this.read(id)
      if (current.state === 'closed' || current.state === state) return { reminder: current }
      if (current.turnId === null || ['unknown', 'failed'].includes(current.state)) throw new Error('Historical reminder cannot be transitioned through live display acknowledgements')
      const now = Date.now()
      this.sessions.database.connection.prepare("UPDATE desktop_reminders SET state=?,displayed_at=CASE WHEN ?='displayed' THEN COALESCE(displayed_at,?) ELSE displayed_at END,closed_at=? WHERE id=?")
        .run(state, state, now, state === 'closed' ? now : null, id)
      const reminder = this.read(id)
      return { reminder, event: this.sessions.events.insert(current.sessionId, current.turnId, `desktop.reminder.${state}`, toJson(reminder)) }
    })
    if (result.event) this.sessions.events.publish(result.event)
    return result.reminder
  }
}

function characterId(author: unknown) {
  return author && typeof author === 'object' && !Array.isArray(author) && 'characterId' in author ? author.characterId : null
}
