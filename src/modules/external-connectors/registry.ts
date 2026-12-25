import { z } from 'zod'
import { failure, page, positive, present, reply, stamp, type RequestContext } from '../external-service/index.ts'
import { events, publish } from './events.ts'

export const connectorPath = /^\/api\/agent\/connectors\/(?:(claim_events|complete_events|release_events|event_status)\/|(\d+)\/(?:(bind_thread|publish|report_state)\/)?)?$/
const registration = z.object({
  connector_key:z.string().trim().min(1).max(64).toLowerCase().regex(/^[\p{L}\p{N}_-]+$/u).regex(/[\p{L}\p{N}]/u),
  identity_key:z.string().trim().min(1).max(128),
  display_name:z.string().trim().max(128).optional(),
  desired_state:z.enum(['connected','disconnected']).optional(),
  settings:z.unknown().refine(v=>v!==null).optional(),
  credential_reference:z.string().trim().max(255).optional()
})
const thread = z.string().trim().min(1).max(255)
const binding = z.object({thread_key:thread,session_external_id:thread})
const state = z.object({runtime_state:z.enum(['offline','connecting','online','reconnecting','error']),error:z.string().trim().default('')})
const select = 'SELECT id,connector_key,identity_key,display_name,desired_state,runtime_state,settings,thread_sessions,credential_reference,last_connected_at,last_event_at,last_error,created_at,updated_at FROM Agent_connector WHERE user_id=?'
const missing = () => failure(404,'连接器不存在。')
const wrong = () => failure(405,'请求方法不允许。')
const decode = (row:ReturnType<ReturnType<RequestContext['db']['prepare']>['all']>[number]) => present(row,['settings','thread_sessions'])

function get({db,user}:RequestContext,id:number,status=200) {
  const row = db.prepare(select+' AND id=?').get(user,id)
  return row ? reply(decode(row),status) : missing()
}

function save(ctx:RequestContext,id?:number) {
  const {db,user,now,method,body}=ctx
  const input = (method==='PATCH'?registration.partial():registration).parse(body)
  const key=input.connector_key, identity=input.identity_key
  const owner = db.prepare('SELECT id FROM Agent_connector WHERE user_id=? AND connector_key=? AND identity_key=?')
  const time = stamp(now)
  if (!id && key && identity) {
    const existing = owner.get(user,key,identity)
    if (!existing) {
      const created=db.prepare(`INSERT INTO Agent_connector
        (user_id,connector_key,identity_key,display_name,desired_state,settings,credential_reference,
         runtime_state,thread_sessions,last_error,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,'offline','{}','',?,?)`)
        .run(user,key,identity,input.display_name??'',input.desired_state??'disconnected',
          JSON.stringify(input.settings??{}),input.credential_reference??'',time,time)
      return get(ctx,Number(created.lastInsertRowid),201)
    }
    id=Number(existing.id)
  }
  if (!id) return missing()
  return change(ctx,id,input)
}
function change(ctx:RequestContext,id:number,input:{[P in keyof z.infer<typeof registration>]?:z.infer<typeof registration>[P]|undefined}) {
  const {db,user}=ctx,time=stamp(ctx.now)
  const key=input.connector_key,identity=input.identity_key
  const owner=db.prepare('SELECT id FROM Agent_connector WHERE user_id=? AND connector_key=? AND identity_key=?')
  const old = db.prepare(select+' AND id=?').get(user,id)
  if (!old) return missing()
  const conflict=owner.get(user,key??old.connector_key!,identity??old.identity_key!)
  if (conflict && conflict.id!==id) return failure(400,'连接器标识已存在。')
  db.prepare(`UPDATE Agent_connector SET connector_key=?,identity_key=?,display_name=?,desired_state=?,
      settings=?,credential_reference=?,updated_at=? WHERE user_id=? AND id=?`)
    .run(key??old.connector_key!,identity??old.identity_key!,input.display_name??old.display_name!,
      input.desired_state??old.desired_state!,JSON.stringify(input.settings)??old.settings!,
      input.credential_reference??old.credential_reference!,time,user,id)
  return get(ctx,id)
}

function detail(ctx:RequestContext,id:number,action?:string) {
  const {db,user,method,now,body}=ctx
  const row=db.prepare(select+' AND id=?').get(user,id)
  if (!row) return missing()
  if (!action) {
    if (method==='GET') return reply(decode(row))
    if (['PATCH','PUT'].includes(method)) return save(ctx,id)
    if (method!=='DELETE') return wrong()
    db.prepare('DELETE FROM Agent_connector_event WHERE connector_id=?').run(id)
    db.prepare('DELETE FROM Agent_connector WHERE id=? AND user_id=?').run(id,user)
    return reply(null,204)
  }
  if (method!=='POST') return wrong()
  if (action==='publish') return publish(ctx,id)
  if (action==='bind_thread') {
    const input=binding.parse(body)
    const map=new Map(Object.entries(JSON.parse(String(row.thread_sessions)) as Record<string,string>))
    const session=map.get(input.thread_key)||input.session_external_id
    map.set(input.thread_key,session)
    db.prepare('UPDATE Agent_connector SET thread_sessions=?,updated_at=? WHERE id=? AND user_id=?')
      .run(JSON.stringify(Object.fromEntries([...map].slice(-100))),stamp(now),id,user)
    return reply({thread_key:input.thread_key,session_external_id:session})
  }
  const report=state.parse(body)
  db.prepare(`UPDATE Agent_connector SET runtime_state=?,last_error=?,updated_at=?,
    last_connected_at=CASE WHEN ?='online' THEN ? ELSE last_connected_at END WHERE id=? AND user_id=?`)
    .run(report.runtime_state,report.error,stamp(now),report.runtime_state,stamp(now),id,user)
  return get(ctx,id)
}

export function connectorRequest(ctx:RequestContext) {
  const {url,method,db,user}=ctx
  const match=connectorPath.exec(url.pathname)!
  if (match[1]) return events(ctx,match[1])
  if (match[2]) return detail(ctx,positive.parse(match[2]),match[3])
  if (method==='POST') return save(ctx)
  if (method!=='GET') return wrong()
  const count=db.prepare('SELECT COUNT(*) AS n FROM Agent_connector WHERE user_id=?').get(user)!
  return page(url,Number(count.n),(size,offset)=>db.prepare(select+' ORDER BY connector_key,identity_key LIMIT ? OFFSET ?')
    .all(user,size,offset).map(decode))
}
