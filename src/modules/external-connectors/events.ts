import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { failure, positive, present, reply, stamp, type RequestContext } from '../external-service/index.ts'

const publication=z.object({
  external_event_id:z.string().trim().min(1).max(255),event_type:z.string().trim().min(1).max(128),
  payload:z.unknown().refine(v=>v!==null).optional(),
  available_at:z.string().datetime({offset:true}).optional()
})
const claimInput=z.object({assistant:positive,limit:positive.pipe(z.number().max(100)).default(20),
  lease_seconds:positive.pipe(z.number().min(10).max(3600)).default(120)})
const settleInput=z.object({event_ids:z.array(positive).min(1).max(100),lease_id:z.string().trim().min(1).max(64),
  error:z.string().trim().default('')})
const select=`SELECT e.id,e.connector_id AS connector,c.connector_key,c.identity_key,e.assistant_id AS assistant,
  e.external_event_id,e.event_type,e.payload,e.status,e.attempts,e.available_at,e.lease_id,e.lease_expires_at,
  e.completed_at,e.last_error,e.created_at,e.updated_at FROM Agent_connector_event e
  JOIN Agent_connector c ON c.id=e.connector_id WHERE c.user_id=?`
const owned='connector_id IN (SELECT id FROM Agent_connector WHERE user_id=?)'

export function publish({db,user,body,now}:RequestContext,id:number) {
  const input=publication.parse(body)
  const time=stamp(now)
  const available=input.available_at?stamp(Date.parse(input.available_at)):time
  const row=db.prepare(`INSERT INTO Agent_connector_event
    (connector_id,external_event_id,event_type,payload,status,attempts,available_at,lease_id,last_error,created_at,updated_at)
    VALUES(?,?,?,?,'pending',0,?,'','',?,?) ON CONFLICT(connector_id,external_event_id) DO NOTHING`)
    .run(id,input.external_event_id,input.event_type,JSON.stringify(input.payload??{}),available,time,time)
  const created=Boolean(row.changes)
  if (created) db.prepare('UPDATE Agent_connector SET last_event_at=?,updated_at=? WHERE user_id=? AND id=?').run(time,time,user,id)
  const event=db.prepare(select+' AND e.connector_id=? AND e.external_event_id=?').get(user,id,input.external_event_id)!
  return reply({...present(event,['payload']),newly_created:created},created?201:200)
}

function claim({db,user,now,body}:RequestContext) {
  const input=claimInput.parse(body)
  if (!db.prepare('SELECT 1 FROM characters_character WHERE id=? AND creator_id=?').get(input.assistant,user))
    return reply({assistant:['角色不存在或不属于当前用户。']},404)
  const lease=randomUUID().replaceAll('-','')
  const time=stamp(now), expires=now+input.lease_seconds*1000
  db.prepare(`UPDATE Agent_connector_event SET status='claimed',lease_id=?,lease_expires_at=?,
    attempts=attempts+1,assistant_id=?,updated_at=? WHERE id IN (
      SELECT id FROM Agent_connector_event WHERE ${owned} AND available_at<=?
      AND (status='pending' OR (status='claimed' AND lease_expires_at<=?))
      ORDER BY created_at,id LIMIT ?)`)
    .run(lease,stamp(expires),input.assistant,time,user,time,time,input.limit)
  const rows=db.prepare(select+' AND e.lease_id=? ORDER BY e.created_at,e.id').all(user,lease)
  return reply({lease_id:lease,lease_expires_at:new Date(expires).toISOString(),events:rows.map(r=>present(r,['payload']))})
}

function settle({db,user,body,now}:RequestContext,complete:boolean) {
  const input=settleInput.parse(body)
  const ids=[...new Set(input.event_ids)]
  // IdentityStore holds BEGIN IMMEDIATE throughout the ownership check and the whole batch.
  const where=`${owned} AND status='claimed' AND lease_id=? AND lease_expires_at>? AND id IN (${ids.map(()=>'?').join(',')})`
  const args=[user,input.lease_id,stamp(now),...ids]
  if (db.prepare('SELECT COUNT(*) AS n FROM Agent_connector_event WHERE '+where).get(...args)?.n!==ids.length)
    return failure(409,'部分事件不存在、已完成或租约不匹配。')
  const set=complete?"status='completed',completed_at=?,last_error=''":"status='pending',assistant_id=NULL,last_error=?"
  db.prepare(`UPDATE Agent_connector_event SET ${set},lease_id='',lease_expires_at=NULL,updated_at=? WHERE ${where}`)
    .run(complete?stamp(now):input.error,stamp(now),...args)
  return reply({[complete?'completed':'released']:ids.length})
}

export function events(ctx:RequestContext,action:string) {
  if (action==='event_status' && ctx.method==='GET') {
    const id=positive.parse(ctx.url.searchParams.get('event_id'))
    const row=ctx.db.prepare(`SELECT id,status,updated_at FROM Agent_connector_event WHERE id=? AND ${owned}`).get(id,ctx.user)
    return row?reply(present(row)):failure(404,'连接器事件不存在。')
  }
  if (ctx.method!=='POST'||action==='event_status') return failure(405,'请求方法不允许。')
  return action==='claim_events'?claim(ctx):settle(ctx,action==='complete_events')
}
