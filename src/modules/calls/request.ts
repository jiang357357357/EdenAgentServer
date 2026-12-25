import { z } from 'zod'
import type { IdentityStore } from '../accounts/index.ts'
import { CallHistory } from './history.ts'
import { createMessage, createProcess, createSession, id, missing, updateSession } from './write.ts'

const path = /^\/api\/calls\/(processes|messages|sessions(?:\/active|\/([1-9]\d*)\/(detail|answer|hangup|delete_record))?)\/$/
const retired = ['world','thread','world_id','thread_id']
const invalid = {status:400,data:{error:'通话参数无效'}}
const methodError = {status:405,data:{error:'请求方式无效'}}
const ok = (data:unknown) => ({status:200,data})

export function callPath(url:string) {
  return path.test(url.split('?')[0]!)
}

function read(history:CallHistory, match:RegExpExecArray, params:URLSearchParams) {
  if (match[1] === 'processes') return ok(history.processes())
  if (match[1] === 'sessions/active') {
    const session = history.sessions({activeCharacter:id.parse(params.get('character_id'))})[0] ?? null
    return ok({active:!!session,session})
  }
  const process = params.get('process_id')
  const filter = process ? {process:id.parse(process)} : {}
  if (match[1] === 'sessions') return ok(history.sessions(filter))
  if (match[1] === 'messages') {
    const session = params.get('session_id')
    return ok(history.messages(session ? {...filter,session:id.parse(session)} : filter))
  }
  if (match[3] !== 'detail') return methodError
  const key = id.parse(match[2])
  const session = history.sessions({id:key})[0]
  return session ? ok({session,messages:history.messages({session:key})}) : missing
}

function write(history:CallHistory, match:RegExpExecArray, body:unknown) {
  if (match[1] === 'processes') return createProcess(history,body)
  if (match[1] === 'sessions') return createSession(history,body)
  if (match[1] === 'messages') return createMessage(history,body)
  if (!match[3] || match[3] === 'detail') return methodError
  return updateSession(history,id.parse(match[2]),match[3],body)
}

export function calls(store:IdentityStore, token:string, method:string, url:string, body:unknown) {
  const match = path.exec(url.split('?')[0]!)
  if (!match) return missing
  const query = new URLSearchParams(url.slice(match[0].length))
  try {
    return store.authenticated(token,(db,owner)=>{
      if (retired.some(name=>query.has(name) || (body && typeof body==='object' && name in body)))
        return {status:400,data:{error:'通话不再接受世界或线程参数'}}
      const history = new CallHistory(db,owner)
      if (method === 'GET') return read(history,match,query)
      if (method === 'POST') return write(history,match,body)
      return methodError
    }) ?? {status:401,data:{error:'请先登录'}}
  } catch (error) {
    if (error instanceof z.ZodError) return invalid
    throw error
  }
}
