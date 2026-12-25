import type { SQLOutputValue } from 'node:sqlite'
import { z } from 'zod'
import { failure, page, present, reply, stamp, type RequestContext } from '../external-service/index.ts'

export const skillPath=/^\/api\/agent\/skills\/(?:([^/.]+)\/)?$/
const text=(size:number)=>z.string().trim().max(size)
const mutable=z.object({
  enabled:z.boolean(),trust_status:z.enum(['trusted','blocked']),source_ref:text(255),
  installed_version:text(128),content_hash:text(64).min(1),
  manifest_snapshot:z.unknown().refine(v=>v!=null)
}).partial()
const registration=mutable.extend({
  external_installation_id:text(128).min(1).regex(/^[^/.]+$/),device_id:text(128).min(1).optional(),
  skill_name:text(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),display_name:text(128).optional(),
  description:text(1024).optional(),scope:z.enum(['user','project']).optional(),
  source_type:z.enum(['local','git','archive','marketplace','generated']),source_uri:z.string().trim().optional(),
  content_hash:text(64).min(1)
})
const select='SELECT * FROM Agent_skill_installation WHERE user_id=?'
const byKey=select+' AND external_installation_id=?'
function encode(row:Record<string,SQLOutputValue>,partial=false) {
  const {user_id,...data}=present(row,['manifest_snapshot'])
  data.enabled=Boolean(row.enabled)
  return partial?Object.fromEntries(Object.keys(mutable.shape).map(k=>[k,data[k]])):data
}
function list({db,url,user}:RequestContext) {
  const device=url.searchParams.get('device_id')
  const where=' WHERE user_id=? AND (? IS NULL OR device_id=?)'
  const args=[user,device||null,device||null]
  const count=db.prepare('SELECT count(*) AS n FROM Agent_skill_installation'+where).get(...args)!
  return page(url,Number(count.n),(size,offset)=>db.prepare('SELECT * FROM Agent_skill_installation'+where+
    ' ORDER BY skill_name,id LIMIT ? OFFSET ?').all(...args,size,offset).map(r=>encode(r)))
}
function register({db,user,body,now}:RequestContext) {
  const v=registration.parse(body)
  const key=v.external_installation_id
  const old=db.prepare(byKey).get(user,key)
  const time=stamp(now)
  if (!old) {
    db.prepare(`INSERT INTO Agent_skill_installation
      (user_id,external_installation_id,device_id,skill_name,display_name,description,scope,source_type,source_uri,
       source_ref,installed_version,content_hash,enabled,trust_status,manifest_snapshot,installed_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(user,key,v.device_id??'local',v.skill_name,v.display_name??'',v.description??'',v.scope??'user',v.source_type,
        v.source_uri??'',v.source_ref??'',v.installed_version??'',v.content_hash,Number(v.enabled??true),
        v.trust_status??'trusted',JSON.stringify(v.manifest_snapshot??{}),time,time)
  } else update({db,user,now},key,v)
  return reply(encode(db.prepare(byKey).get(user,key)!),old?200:201)
}

// Keys are exclusively the outputs of the two stripping schemas above.
function update({db,user,now}:Pick<RequestContext,'db'|'user'|'now'>,key:string,input:Record<string,unknown>) {
  const values=Object.entries(input).filter(([k])=>k!=='external_installation_id')
  const sets=values.map(([k])=>k+'=?')
  sets.push('updated_at=?')
  const args=values.map(([k,v])=>k==='manifest_snapshot'?JSON.stringify(v):typeof v==='boolean'?Number(v):String(v))
  db.prepare('UPDATE Agent_skill_installation SET '+sets.join(',')+' WHERE user_id=? AND external_installation_id=?')
    .run(...args,stamp(now),user,key)
}

export function skills(ctx:RequestContext) {
  const {method,url,db,user,body}=ctx
  const raw=skillPath.exec(url.pathname)![1]
  if (!raw && method==='GET') return list(ctx)
  if (!raw && method==='POST') return register(ctx)
  if (!raw) return failure(405,'请求方法不允许。')
  const key=decodeURIComponent(raw)
  const row=db.prepare(byKey).get(user,key)
  if (!row) return failure(404,'安装记录不存在。')
  if (method==='GET') return reply(encode(row))
  if (method==='DELETE') {
    db.prepare('DELETE FROM Agent_skill_installation WHERE user_id=? AND external_installation_id=?').run(user,key)
    return reply(null,204)
  }
  if (!['PUT','PATCH'].includes(method)) return failure(405,'请求方法不允许。')
  const changes=mutable.parse(body)
  if (method==='PUT'&&!changes.content_hash) return failure(400,'缺少内容摘要。')
  update(ctx,key,changes)
  return reply(encode(db.prepare(byKey).get(user,key)!,true))
}
