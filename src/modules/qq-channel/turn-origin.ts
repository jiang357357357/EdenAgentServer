import type { EdenDatabase } from '@eden/store'
import { z } from 'zod'

const originSchema = z.object({ session_id: z.string(), bot_qq: z.string(), group_qq: z.string(), contact_qq: z.string() })

function groupRoom(database: EdenDatabase, sessionId: string) {
  const group = database.connection.prepare(`SELECT g.bot_qq,g.group_qq,r.session_id AS shared_session_id
    FROM qq_group_sessions g LEFT JOIN qq_shared_rooms r ON r.session_id=g.session_id WHERE g.session_id=?`).get(sessionId)
  if (group && !group.shared_session_id) throw new Error('此QQ群历史会话已停用，请在群里重新发起请求')
  return group
}

export function assertQqGroupRoom(database: EdenDatabase, sessionId: string, input?: { id: string; turnId: string }): void {
  if (!groupRoom(database, sessionId) || !input) return
  const bound = database.connection.prepare('SELECT 1 FROM qq_group_inputs WHERE session_id=? AND input_id=? AND turn_id=?')
    .get(sessionId, input.id, input.turnId)
  if (!bound) throw new Error('QQ群任务缺少共享输入绑定，请在群里重新发起请求')
}

/** A shared room never has a default human operator. The running input supplies it. */
export function qqGroupOrigin(database: EdenDatabase, sessionId: string, turnId?: string) {
  const group = groupRoom(database, sessionId)
  if (!group) return undefined
  if (!turnId) throw new Error('Shared QQ tools require the executing turn identity')
  const row = database.connection.prepare(`SELECT q.operator_qq FROM qq_group_inputs q JOIN inputs i ON i.id=q.input_id
    JOIN sessions s ON s.id=i.session_id WHERE q.session_id=? AND q.turn_id=? AND i.state='running'
    AND (s.status='active' OR (s.status='closed' AND EXISTS(SELECT 1 FROM jobs j WHERE j.input_id=i.id
      AND j.kind IN ('memo.reminder','memo.reminder.redelivery') AND j.state IN ('running','dispatched'))))`)
    .get(sessionId, turnId)
  if (!row) throw new Error('Shared QQ turn identity is no longer active')
  return originSchema.parse({ session_id: sessionId, bot_qq: group.bot_qq, group_qq: group.group_qq, contact_qq: row.operator_qq })
}

export function qqSharedInput(database: EdenDatabase, inputId: string, bot: string, group: string, operator: string) {
  return database.connection.prepare(`SELECT i.session_id,i.turn_id,i.state,t.error FROM qq_group_inputs q
    JOIN inputs i ON i.id=q.input_id JOIN qq_group_sessions g ON g.session_id=q.session_id AND g.operator_qq=''
    LEFT JOIN turns t ON t.id=i.turn_id WHERE q.input_id=? AND g.bot_qq=? AND g.group_qq=? AND q.operator_qq=?`)
    .get(inputId, bot, group, operator)
}

export function copySharedInput(database: EdenDatabase, sourceId: string, inputId: string, turnId: string): void {
  database.connection.prepare(`INSERT INTO qq_group_inputs
    SELECT ?,session_id,?,operator_qq,source_key,source_seq,origin_json FROM qq_group_inputs WHERE input_id=?`)
    .run(inputId, turnId, sourceId)
}
