import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { z } from 'zod'
import { servicePage, shanghaiTime, type IdentityStore } from '../accounts/index.ts'
import { acknowledge, dueReminders, nextReminder } from './identity-reminders.ts'

type Row = Record<string,SQLOutputValue>
const stamp = (ms:number)=>new Date(ms).toISOString().replace('T',' ').replace('Z','000')
const date = z.string().datetime({offset:true}).transform(value=>{
  const micros = /\.(\d+)/.exec(value)?.[1] ?? ''
  return stamp(Date.parse(value)).slice(0,20)+micros.padEnd(6,'0').slice(0,6)
})
const text = (limit:number)=>z.string().trim().max(limit)
const fields = z.object({
  title:text(160).min(1),content:z.string().trim().default(''),kind:z.enum(['note','reminder','todo']).default('note'),
  status:z.enum(['active','done','archived','cancelled']).default('active'),priority:z.enum(['normal','low','high']).default('normal'),
  remind_at:date.nullable().default(null),due_at:date.nullable().default(null),snoozed_until:date.nullable().default(null),
  repeat_rule:text(200).default(''),source:text(64).default('user'),related_session_id:text(128).default(''),
  related_message_id:text(128).default(''),semantic_task_id:text(128).default(''),
  metadata:z.record(z.string(),z.unknown()).default({}).transform(value=>JSON.stringify(value)),
})
const snooze = z.object({until:date.nullish(),minutes:z.number().int().min(1).max(525600).optional()})
const reply = (status:number,data:unknown)=>({status,data})
const missing = reply(404,{detail:'未找到。'})
const invalid = reply(400,{detail:'备忘事项参数无效'})
const times = ['remind_at','due_at','snoozed_until','last_triggered_at','completed_at','created_at','updated_at','trigger_at']

function serialize(row:Row) {
  const {user_id,metadata,...data} = row
  data.trigger_at = data.snoozed_until ?? data.remind_at ?? data.due_at ?? null
  for (const key of times) if (data[key]) data[key] = shanghaiTime(data[key])
  return {...data,user:user_id,metadata:JSON.parse(String(metadata))}
}

function list(db:DatabaseSync,owner:number,url:URL) {
  const params = url.searchParams
  const parts = ['user_id=?'], values:(string|number)[] = [owner]
  for (const key of ['kind','status','priority','source']) {
    const value = params.get(key)
    if (value) { parts.push(key+'=?'); values.push(value) }
  }
  const query = params.get('q')
  if (query) {
    parts.push('(instr(lower(title),lower(?)) OR instr(lower(content),lower(?)))')
    values.push(query,query)
  }
  const where = ' FROM user_memo WHERE '+parts.join(' AND ')
  const count = Number(db.prepare('SELECT count(*) AS n'+where).get(...values)!.n)
  return servicePage(url,count,(limit,offset)=>db.prepare('SELECT *'+where+' ORDER BY updated_at DESC,id DESC LIMIT ? OFFSET ?')
    .all(...values,limit,offset).map(serialize))
}

function save(db:DatabaseSync,owner:number,now:number,input:unknown,existing?:Row) {
  const raw = z.record(z.string(),z.unknown()).parse(input)
  const next = fields.parse({...existing && serialize(existing),...raw})
  if (next.kind==='reminder' && !next.remind_at && !next.due_at) return reply(400,{remind_at:['提醒需要设置 remind_at 或 due_at。']})
  // Only the fixed serializer keys can be SQL identifiers.
  const keys = Object.keys(next), values = Object.values(next)
  const updated = stamp(now)
  const row = existing ?
    db.prepare('UPDATE user_memo SET '+keys.map(key=>key+'=?').join(',')+',updated_at=? WHERE user_id=? AND id=? RETURNING *')
      .get(...values,updated,owner,existing.id!) :
    db.prepare('INSERT INTO user_memo(user_id,created_at,updated_at,'+keys.join(',')+') VALUES(?,?,?,'+keys.map(()=>'?').join(',')+') RETURNING *')
      .get(owner,updated,updated,...values)
  return reply(existing ? 200 : 201,serialize(row!))
}

function transition(db:DatabaseSync,owner:number,now:number,id:string,action:string,input:unknown) {
  const updated = stamp(now)
  const changes = new Map<string,[string,string]>([
    ['mark-triggered',['last_triggered_at=?',updated]],['complete',["status='done',completed_at=?",updated]],
    ['cancel',['status=?','cancelled']],
  ])
  if (action==='snooze') {
    const {until,minutes} = snooze.parse(input)
    if (!until && !minutes) return invalid
    changes.set(action,["status='active',snoozed_until=?",until ?? stamp(now+minutes!*60000)])
  }
  const change = changes.get(action)
  if (!change) return missing
  const row = db.prepare('UPDATE user_memo SET '+change[0]+',updated_at=? WHERE user_id=? AND id=? RETURNING *')
    .get(change[1],updated,owner,id)
  return row ? reply(200,serialize(row)) : missing
}

function schedule(db:DatabaseSync,owner:number,now:number,url:URL,body:unknown) {
  const data = z.object({before:date.optional(),mark_dispatched:z.boolean().default(false),limit:z.number().int().optional()}).parse(body)
  const after = date.parse(url.searchParams.get('after') || new Date(now).toISOString())
  const next = nextReminder(db,owner,after)
  const memo = next ? serialize(next) : null
  const next_wake_at = next ? shanghaiTime(next.snoozed_until ?? next.remind_at ?? next.due_at) : null
  if (url.pathname.endsWith('/next-wake/')) return reply(200,{next_wake_at,memo})
  const before = data.before ?? date.parse(url.searchParams.get('before') || new Date(now).toISOString())
  const due = url.pathname.endsWith('/due/')
  const limit = due ? -1 : Math.min(100,Math.max(1,data.limit ?? 20))
  const rows = dueReminders(db,owner,before,limit)
  if (due) return reply(200,rows.map(serialize))
  if (data.mark_dispatched) {
    const set = db.prepare('UPDATE user_memo SET last_triggered_at=?,updated_at=? WHERE user_id=? AND id=?')
    for (const row of rows) {
      row.last_triggered_at = row.updated_at = stamp(now)
      set.run(stamp(now),stamp(now),owner,row.id!)
    }
    rows.sort((a,b)=>String(a.created_at).localeCompare(String(b.created_at)))
  }
  return reply(200,{dispatched_count:rows.length,mark_dispatched:data.mark_dispatched,dispatched_at:shanghaiTime(stamp(now)),
    memos:rows.map(serialize),next_wake_at,next_memo:memo})
}

function detail(db:DatabaseSync,owner:number,now:number,id:string,method:string,body:unknown,action?:string) {
  const row = db.prepare('SELECT * FROM user_memo WHERE user_id=? AND id=?').get(owner,id)
  if (!row) return missing
  if (action && method==='POST') {
    if (action==='ack-dispatch') return reply(200,acknowledge(db,owner,id,body,now))
    return transition(db,owner,now,id,action,body)
  }
  if (action) return reply(405,{})
  if (method==='GET') return reply(200,serialize(row))
  if (method==='DELETE') {
    db.prepare('DELETE FROM user_memo WHERE user_id=? AND id=?').run(owner,id)
    return reply(204,null)
  }
  if (method==='PATCH' || method==='PUT') return save(db,owner,now,body,row)
  return reply(405,{})
}

export function coreMemos(store:IdentityStore,token:string,method:string,path:string,body:unknown) {
  const url = new URL(path,store.source)
  try {
    return store.authenticated(token,(db,owner,now)=>{
      if (url.pathname==='/api/memos/' && method==='GET') return list(db,owner,url)
      if (url.pathname==='/api/memos/' && method==='POST') return save(db,owner,now,body)
      if (['GET /api/memos/due/','GET /api/memos/next-wake/','POST /api/memos/dispatch-due/'].includes(method+' '+url.pathname))
        return schedule(db,owner,now,url,body)
      const hit = /^\/api\/memos\/([1-9]\d*)\/(?:([a-z-]+)\/)?$/.exec(url.pathname)
      return hit ? detail(db,owner,now,hit[1]!,method,body,hit[2]) : missing
    }) ?? reply(401,{})
  } catch (error) {
    if (error instanceof z.ZodError) return invalid
    if (error instanceof Error && error.message==='备忘事项已变化，请重新读取') return reply(409,{error:error.message})
    if (error instanceof Error && error.message==='提醒投递时间无效') return reply(400,{error:error.message})
    throw error
  }
}
