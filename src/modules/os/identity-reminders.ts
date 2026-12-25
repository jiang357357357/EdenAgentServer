import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { shanghaiTime as local, type IdentityStore } from '../accounts/index.ts'

const due = z.object({before:z.string().datetime(),limit:z.number().int().min(1).max(100),mark_dispatched:z.literal(false)})
const ack = z.object({expected_trigger_at:z.string(),expected_updated_at:z.string(),delivered_at:z.string().datetime()})
const stamp = (ms:number) => new Date(ms).toISOString().replace('T',' ').replace('Z','000')

export const trigger = 'coalesce(snoozed_until,remind_at,due_at)'
const pending = " FROM user_memo WHERE user_id=? AND status='active' AND kind IN ('reminder','todo') AND (last_triggered_at IS NULL OR last_triggered_at<"+trigger+')'

export function dueReminders(db: DatabaseSync, owner:number, before:string, limit:number) {
  return db.prepare('SELECT *'+pending+' AND '+trigger+'<=? ORDER BY '+trigger+',created_at,id LIMIT ?')
    .all(owner,before,limit)
}

export function nextReminder(db: DatabaseSync, owner:number, after:string) {
  return db.prepare('SELECT *'+pending+' AND '+trigger+'>? ORDER BY '+trigger+',created_at,id LIMIT 1').get(owner,after)
}

function readDue(db: DatabaseSync, owner:number, payload:unknown, now:number) {
  const {before,limit} = due.parse(payload)
  const rows = dueReminders(db,owner,stamp(Date.parse(before)),limit)
  const next = nextReminder(db,owner,stamp(now))
  return {memos:rows.map(row=>({id:row.id,user:owner,title:row.title,content:row.content,
    priority:row.priority,trigger_at:local(row.snoozed_until ?? row.remind_at ?? row.due_at),updated_at:local(row.updated_at)})),
    next_wake_at:next ? local(next.snoozed_until ?? next.remind_at ?? next.due_at) : null}
}

export function acknowledge(db: DatabaseSync, owner:number, id:string, payload:unknown, now:number) {
  const input = ack.parse(payload)
  const delivered = Date.parse(input.delivered_at)
  const expected = Date.parse(input.expected_trigger_at)
  if (!Number.isFinite(expected) || delivered < expected || delivered > now+60000) throw new Error('提醒投递时间无效')
  const row = db.prepare('SELECT status,last_triggered_at,updated_at,'+trigger+' AS at_time FROM user_memo WHERE user_id=? AND id=?').get(owner,id)
  if (!row) throw new Error('提醒不存在')
  if (row.last_triggered_at && Date.parse(local(row.last_triggered_at)) >= expected) return {acknowledged:true}
  if (row.status!=='active' || !row.at_time || local(row.at_time)!==input.expected_trigger_at || local(row.updated_at)!==input.expected_updated_at)
    throw new Error('备忘事项已变化，请重新读取')
  db.prepare('UPDATE user_memo SET last_triggered_at=?,updated_at=? WHERE user_id=? AND id=?')
    .run(stamp(delivered),stamp(now),owner,id)
  return {acknowledged:true}
}

export function nativeReminderRequest(store:IdentityStore, token:string, user:string, path:string, payload:unknown) {
  const match = /^\/api\/memos\/([1-9]\d*)\/ack-dispatch\/$/.exec(path)
  if (!match && path!=='/api/memos/dispatch-due/') return undefined
  return store.authenticated(token,(db,owner,now)=>{
    if (String(owner)!==user) throw new Error('提醒账号不匹配')
    return match ? acknowledge(db,owner,match[1]!,payload,now) : readDue(db,owner,payload,now)
  }) ?? null
}
