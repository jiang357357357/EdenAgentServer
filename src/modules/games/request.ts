import { z } from 'zod'
import type { IdentityStore } from '../accounts/index.ts'
import { Games } from './history.ts'
import { catalog, GameError } from './rules.ts'
import { create, finish, id, submit } from './write.ts'

const routes=/^\/api\/games\/(?:(catalog|sessions)\/(?:(active|[1-9]\d*)\/(?:(actions|finish)\/)?)?)?$/
const filter=z.object({agent_session_id:id.optional(),status:z.enum(['created','playing','finished','cancelled','error']).optional()})
const ok=(data:unknown)=>({status:200,data})
const error=(status:number,error:string)=>({status,data:{error}})
const missing=error(404,'未找到游戏接口')
const wrong=error(405,'请求方式无效')
const retired=['thread','thread_id','world','world_id']

function sessions(games:Games,method:string,url:URL,body:unknown,stamp:string,key?:string,action?:string) {
  if (retired.some(name=>url.searchParams.has(name)||(body!==null&&typeof body==='object'&&name in body)))
    return error(400,'游戏不再接受世界或线程参数')
  if (key==='active'&&action) return missing
  if (method==='GET'&&!action) {
    if (key&&key!=='active') return ok(games.detail(id.parse(key)))
    const query=filter.parse(Object.fromEntries(url.searchParams))
    return ok(key?games.active(query.agent_session_id):games.list(query.agent_session_id,query.status))
  }
  if (method!=='POST'||key==='active') return wrong
  if (!key) return {status:201,data:create(games,body,stamp)}
  if (!action) return wrong
  const operation=action==='actions'?submit:finish
  return ok(operation(games,id.parse(key),body,stamp))
}

export function gameRequest(store:IdentityStore,token:string,method:string,path:string,body:unknown) {
  const url=new URL(path,store.source)
  const match=routes.exec(url.pathname)
  if (!match) return missing
  try {
    return store.authenticated(token,(db,owner,now)=>{
      if (!match[1] && method==='OPTIONS') return ok({name:'Api Root',description:'',
        renders:['application/json'],parses:['application/json']})
      if (match[1]==='sessions') return sessions(new Games(db,owner),method,url,body,
        new Date(now).toISOString().replace('T',' ').replace('Z','000'),match[2],match[3])
      if (match[2]) return missing
      if (method!=='GET') return wrong
      if (match[1]==='catalog') return ok({items:catalog})
      return ok({catalog:new URL('catalog/',url).href,sessions:new URL('sessions/',url).href})
    })??error(401,'请先登录')
  } catch (failure) {
    if (failure instanceof z.ZodError) return error(400,'游戏参数无效')
    if (failure instanceof GameError) return error(failure.status,failure.message)
    throw failure
  }
}
