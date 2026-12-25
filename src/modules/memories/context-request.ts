import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { z } from 'zod'
import { servicePage, shanghaiTime, type IdentityStore } from '../accounts/index.ts'

const columns='SELECT m.id,m.character_id AS character,c.name AS character_name,m.total_tokens,m.last_build_at,m.created_at,m.updated_at'
const from=' FROM context_contextmemory m JOIN characters_character c ON c.id=m.character_id WHERE (?=1 OR c.creator_id=?)'
const missing={status:404,data:{detail:'未找到。'}}
const denied={status:403,data:{detail:'没有执行该操作的权限。'}}
const methodError={status:405,data:{detail:'请求方式无效'}}
const ok=(data:unknown)=>({status:200,data})
const create=z.object({character:z.union([z.number(),z.string().regex(/^[1-9]\d*$/).transform(Number)]).pipe(z.number().int().positive().safe())})

function serialize(row:Record<string,SQLOutputValue>) {
  return {...row,created_at:shanghaiTime(row.created_at),updated_at:shanghaiTime(row.updated_at),
    last_build_at:row.last_build_at==null?null:shanghaiTime(row.last_build_at)}
}

function list(db:DatabaseSync,keys:number[],url:URL,action:string) {
  if (action==='search') {
    const query=url.searchParams.get('query')?.trim()
    if (!query) return {status:400,data:{error:'搜索关键词不能为空'}}
    const type=url.searchParams.get('search_type')??'character_name'
    const results=type==='character_name'?db.prepare(columns+from+
      ' AND instr(lower(c.name),lower(?))>0 ORDER BY m.updated_at DESC,m.id DESC').all(...keys,query).map(serialize):[]
    return ok({count:results.length,results})
  }
  const count=Number(db.prepare('SELECT COUNT(*) AS n'+from).get(...keys)!.n)
  if (action==='statistics') return ok({total_count:count})
  return servicePage(url,count,(limit,offset)=>db.prepare(columns+from+
    ' ORDER BY m.updated_at DESC,m.id DESC LIMIT ? OFFSET ?').all(...keys,limit,offset).map(serialize))
}

function insert(db:DatabaseSync,body:unknown,stamp:string) {
  const input=create.safeParse(body)
  if (!input.success || !db.prepare('SELECT id FROM characters_character WHERE id=?').get(input.data.character))
    return {status:400,data:{character:['请选择有效角色']}}
  const id=input.data.character
  const row=db.prepare(`INSERT INTO context_contextmemory(character_id,total_tokens,created_at,updated_at)
    VALUES(?,0,?,?) ON CONFLICT(character_id) DO NOTHING`).run(id,stamp,stamp)
  if (!row.changes) return {status:400,data:{character:['该角色已有上下文记录']}}
  return {status:201,data:serialize(db.prepare(columns+from+' AND m.id=?').get(1,0,row.lastInsertRowid)!)}
}

function detail(db:DatabaseSync,keys:number[],key:number,build:boolean,method:string,stamp:string) {
  const row=db.prepare(columns+from+' AND m.id=?').get(...keys,key)
  if (!row) return missing
  if (build) {
    if (method!=='POST') return methodError
    // Legacy build_openai_context only records the build timestamp.
    db.prepare('UPDATE context_contextmemory SET last_build_at=? WHERE id=?').run(stamp,key)
    return ok({success:true,context:[],context_memory_id:key})
  }
  if (method==='GET') return ok(serialize(row))
  if (method==='PUT'||method==='PATCH') return {status:400,data:{error:'ContextMemory 不支持从 API 修改'}}
  if (method!=='DELETE') return methodError
  db.prepare('DELETE FROM context_contextmemory WHERE id=?').run(key)
  return {status:204,data:null}
}

export function contextRequest(store:IdentityStore,token:string,method:string,path:string,body:unknown) {
  const url=new URL(path,store.source)
  const match=/^\/api\/context\/(?:(search|statistics)\/|([1-9]\d*)\/(build_context\/)?)?$/.exec(url.pathname)
  if (!match) return missing
  return store.authenticated(token,(db,owner,now)=>{
    const user=db.prepare('SELECT is_staff,is_superuser FROM users_user WHERE id=?').get(owner)!
    const keys=[Number(Boolean(user.is_staff||user.is_superuser)),owner]
    const stamp=new Date(now).toISOString().replace('T',' ').replace('Z','000')
    // The legacy view's get_permissions permits build_context for the scoped owner.
    if (!match[3] && method!=='GET' && !user.is_staff) return denied
    if (match[2]) {
      const key=Number(match[2])
      if (!Number.isSafeInteger(key)) return missing
      return detail(db,keys,key,!!match[3],method,stamp)
    }
    if (method==='GET') return list(db,keys,url,match[1]??'')
    if (method==='POST'&&!match[1]) return insert(db,body,stamp)
    return methodError
  })??{status:401,data:{detail:'请先登录'}}
}
