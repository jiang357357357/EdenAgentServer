import { z } from 'zod'
import type { SQLOutputValue } from 'node:sqlite'
import { failure, page, positive, present, reply, stamp, type RequestContext } from '../external-service/index.ts'

export const workspacePath=/^\/api\/vtu-workspaces\/(?:(current|\d+)\/)?$/
const number=(lo:number,hi:number)=>z.number().min(lo).max(hi).nullish()
const slot=z.object({assistantId:z.never().optional(),characterId:z.number().int().positive().safe().nullish(),
  scale:number(40,300)}).passthrough()
const layout=z.object({
  version:z.number().int().positive().optional(),mediaWidth:number(220,440),mediaRatio:number(12,34),
  workspaceSplit:number(30,88),stageHeight:number(45,76),canvasHeight:number(40,76),
  activePage:z.enum(['workspace','layout','scenes','comments','account','settings']).nullish(),
  previewSource:z.object({type:z.enum(['screen','window','system','native-app','vnc-app','vnc','rdp']),
    name:z.string().trim().min(1).max(255)}).passthrough().nullish()
}).passthrough()
const edit=z.object({
  name:z.string().trim().min(1).max(100),is_default:z.boolean(),character_id:positive.nullable(),
  schema_version:z.number().int().min(0).max(2147483647),
  character_layout:z.object({count:z.number().int().min(1).max(6).nullish(),slots:z.array(slot).max(6).nullish()}).passthrough(),
  panel_layout:z.unknown().refine(v=>v!==null),workspace_layout:layout
}).partial()
const select=`SELECT id,name,is_default,assistant_id AS character_id,schema_version,character_layout,
  panel_layout,workspace_layout,created_at,updated_at FROM vtu_workspace WHERE user_id=?`
const order=' ORDER BY is_default DESC,updated_at DESC,id DESC'
type Row=Record<string,SQLOutputValue>
function encode(row:Row) {
  return {...present(row,['character_layout','panel_layout','workspace_layout']),is_default:Boolean(row.is_default)}
}
function save(ctx:RequestContext,values:z.infer<typeof edit>,row?:Row) {
  const {db,user,now}=ctx
  const ids=[values.character_id,...(values.character_layout?.slots??[]).map(s=>s.characterId)]
  if (ids.some(id=>id&&!db.prepare('SELECT 1 FROM characters_character WHERE creator_id=? AND id=?').get(user,id)))
    return failure(400,'关联角色不属于当前账号。')
  const isDefault=values.is_default??(row?Boolean(row.is_default):!db.prepare(select).get(user))
  if (isDefault) db.prepare('UPDATE vtu_workspace SET is_default=0 WHERE user_id=? AND is_default=1').run(user)
  const args=fields(ctx,values,isDefault,row)
  const id=row?.id??db.prepare(`INSERT INTO vtu_workspace(name,is_default,assistant_id,schema_version,character_layout,
    panel_layout,workspace_layout,updated_at,user_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)`).run(...args,stamp(now)).lastInsertRowid
  if (row) db.prepare(`UPDATE vtu_workspace SET name=?,is_default=?,assistant_id=?,schema_version=?,character_layout=?,
    panel_layout=?,workspace_layout=?,updated_at=? WHERE user_id=? AND id=?`).run(...args,id)
  return reply(encode(db.prepare(select+' AND id=?').get(user,id)!),ctx.method==='POST'?201:200)
}

function fields({now,user}:RequestContext,values:z.infer<typeof edit>,isDefault:boolean,row?:Row) {
  const layout=(value:unknown,old:SQLOutputValue|undefined)=>JSON.stringify(value)??old??'{}'
  return [values.name??row?.name??'默认工作区',Number(isDefault),
    values.character_id===undefined?row?.character_id??null:values.character_id,
    values.schema_version??row?.schema_version??2,layout(values.character_layout,row?.character_layout),
    layout(values.panel_layout,row?.panel_layout),layout(values.workspace_layout,row?.workspace_layout),
    stamp(now),user]
}

function current(ctx:RequestContext) {
  const {db,user,method}=ctx
  if (!['GET','PUT','PATCH'].includes(method)) return failure(405,'请求方法不允许。')
  const row=db.prepare(select+order+' LIMIT 1').get(user)
  if (row?.is_default && method==='GET') return reply(encode(row))
  const values=method==='GET'?{}:edit.parse(ctx.body)
  if (!row && values.character_id===undefined) {
    const chosen=db.prepare(`SELECT c.id FROM characters_character c LEFT JOIN user_agent_settings s ON s.user_id=c.creator_id
      WHERE c.creator_id=? ORDER BY (c.id=s.default_character_id) DESC,c.id LIMIT 1`).get(user)
    values.character_id=chosen?Number(chosen.id):null
  }
  return save(ctx,{is_default:true,...values},row)
}

export function workspaces(ctx:RequestContext) {
  const {method,url,user,db}=ctx
  const key=workspacePath.exec(url.pathname)![1]
  if (key==='current') return current(ctx)
  if (!key && method==='POST') return save(ctx,edit.parse(ctx.body))
  if (!key && method==='GET') {
    const count=db.prepare('SELECT count(*) AS n FROM vtu_workspace WHERE user_id=?').get(user)!
    return page(url,Number(count.n),(size,start)=>db.prepare(select+order+' LIMIT ? OFFSET ?').all(user,size,start).map(encode))
  }
  if (!key) return failure(405,'请求方法不允许。')
  const id=positive.parse(key)
  const row=db.prepare(select+' AND id=?').get(user,id)
  if (!row) return failure(404,'工作区不存在。')
  if (method==='GET') return reply(encode(row))
  if (method==='DELETE') {
    db.prepare('DELETE FROM vtu_workspace WHERE user_id=? AND id=?').run(user,id)
    return reply(null,204)
  }
  if (method==='PATCH'||method==='PUT') return save(ctx,edit.parse(ctx.body),row)
  return failure(405,'请求方法不允许。')
}
