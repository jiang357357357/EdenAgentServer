import type { JsonValue } from '@eden/api'
import { accountFilter } from '../accounts/index.ts'
import { publicMessage, messageNotDeletedSql, type SessionService } from '../sessions/index.ts'
import type { DesktopReminderRepository } from './repository.ts'

function actor(value: JsonValue | undefined) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}
const key = (id: string, requestId: string) => 'desktop-reply:' + id + ':' + requestId

export class ReminderReplies {
  constructor(private readonly reminders: DesktopReminderRepository, private readonly service: SessionService) {}

  send(input: { id: string; requestId: string; text: string; sessionId?: string | undefined }) {
    const sessions = this.service.repository
    const notice = this.reminders.read(input.id)
    if (!['pending','displayed'].includes(notice.state)) throw new Error('提醒已结束')
    const source = sessions.read(notice.sessionId)
    const { same, participant, direct } = replyActor(source, notice)
    const token = key(input.id, input.requestId)
    const old = sessions.database.connection.prepare(`SELECT session_id,turn_id,text FROM inputs
      WHERE idempotency_key=? AND ${accountFilter(sessions.database,'session_id')}`).get(token)
    const target = old ? String(old.session_id) : input.sessionId ?? (direct ? source.id : undefined)
    let chat = target ? sessions.read(target) : sessions.list(100,false,false,'user_chat','app',false)
      .find(item => item.participants.length === 1 && same(item.participants[0]))
    if (!chat) {
      if (!participant) throw new Error('缺少提醒角色')
      chat = sessions.create(notice.title.slice(0,80), [participant])
    }
    assertDestination(chat, source, direct, same)
    if (old) {
      if (old.text !== input.text) throw new Error('重复请求的内容不同')
      return { sessionId: chat.id, turnId: String(old.turn_id) }
    }
    return this.service.start(chat.id, input.text, token, undefined, 'prompt', {
      kind: 'desktop_reminder', reminderId: notice.id, title: notice.title, message: notice.message, createdAt: notice.createdAt,
    })
  }

  progress(input: { id: string; requestId: string; sessionId: string; turnId: string }) {
    const { sessionId, turnId } = input
    this.reminders.read(input.id)
    const sessions = this.service.repository
    sessions.ownership.assert(sessionId)
    const db = sessions.database.connection
    const row = db.prepare(`SELECT state FROM inputs WHERE session_id=? AND turn_id=? AND idempotency_key=?
      AND EXISTS(SELECT 1 FROM sessions WHERE id=inputs.session_id AND status!='deleted')`)
      .get(sessionId, turnId, key(input.id, input.requestId))
    if (!row) throw new Error('未找到对应的提醒回复')
    // Restore only this turn's latest public text, never forward thinking or tool payloads.
    const running = row.state === 'running'
    if (row.state === 'queued') return { state: row.state, text: '' }
    const last = db.prepare(`SELECT candidate.seq FROM events candidate WHERE candidate.session_id=? AND candidate.turn_id=?
      AND (candidate.kind='agent.message_end' OR (? AND candidate.kind='agent.message_update'))
      AND (candidate.kind='agent.message_update' OR json_extract(candidate.payload_json,'$.message.role')='assistant')
      AND ${messageNotDeletedSql} ORDER BY candidate.seq DESC LIMIT 1`).get(sessionId, turnId, Number(running))
    const event = last && sessions.events.list(sessionId, String(Number(last.seq)-1), 1)[0]
    const visible = event?.turnId === turnId ? actor(publicMessage(event.payload)) : {}
    return { state: row.state, text: visible.role === 'assistant' && typeof visible.text === 'string' ? visible.text : '' }
  }
}

type Chat = ReturnType<SessionService['repository']['read']>
function replyActor(source: Chat, notice: ReturnType<DesktopReminderRepository['read']>) {
  if (source.purpose !== 'self_awake' && !(source.purpose === 'user_chat' && source.sourceChannel === 'app'))
    throw new Error('此来源不支持直接回复')
  const author = actor(notice.author)
  const same = (value: JsonValue | undefined) => author.characterId != null
    ? String(actor(value).characterId) === String(author.characterId)
    : author.actorId != null && String(actor(value).actorId) === String(author.actorId)
  const participant = source.participants.find(same)
  const direct = source.purpose === 'user_chat' && source.participants.length <= 1 && source.status === 'active' && !source.archived
  if (participant === undefined && !(direct && !source.participants.length && author.characterId == null && author.actorId == null))
    throw new Error('提醒角色已变更')
  return { same, participant, direct }
}

function assertDestination(chat: Chat, source: Chat, direct: boolean, same: (value: JsonValue | undefined) => boolean) {
  if (chat.purpose !== 'user_chat' || chat.sourceChannel !== 'app' || chat.archived || chat.status !== 'active'
    || (direct ? chat.id !== source.id : chat.participants.length !== 1 || !same(chat.participants[0])))
    throw new Error('会话或角色已变更')
}
