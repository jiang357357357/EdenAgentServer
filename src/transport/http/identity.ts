import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ServerConfig } from '../../bootstrap/config.ts'
import { assistantCharacters, characterDirectory, characterForm, characterSummary } from '../../modules/characters/index.ts'
import { IdentitySession, type IdentityStore, preferences } from '../../modules/accounts/index.ts'
import { readBlobBody, BodyError } from './blob-body.ts'
import { characterProjection, modelDirectory, modelDirectoryPath } from '../../modules/mon/index.ts'
import { callPath, calls, summarizeCall } from '../../modules/calls/index.ts'
import { closeCall } from './call-stream.ts'
import { speechRequest, speechRequestPath, transcriptionPath } from '../../modules/mon/index.ts'
import { transcribeWav } from '../../modules/voice/index.ts'
import { metricsPath, systemMetrics } from '../../modules/os/index.ts'
import { activityPath, activityRequest, uploadProfile, uploadPath } from '../../modules/accounts/index.ts'

const methods = new Map([
  ['login','POST'],['register','POST'],['logout','POST'],['refresh-token','POST'],
  ['verify-token','GET'],['me','GET'],['me/profile','GET'],
])
const prefix = '/api/users/'
const settings = '/api/agent/settings/my/'
const directory = '/api/characters/'
const characters = /^\/api\/agent\/characters\/(?:(current|default|[1-9]\d*)\/|\?summary=(1|true|yes))?$/

export function isIdentityPath(url: string) {
  if (callPath(url) || servicePath(url)) return true
  return modelDirectoryPath(url) || url.startsWith(directory) || characters.test(url) || url === settings || (url.startsWith(prefix) && url.endsWith('/') && methods.has(url.slice(prefix.length,-1)))
}

export async function identityHttp(config: ServerConfig, req: IncomingMessage, res: ServerResponse) {
  const reply = jsonReply(res)
  const store = config.identityStore
  if (config.origin !== 'mon' || !store) {
    if (config.origin==='mon') res.setHeader('X-Eden-Identity','unbound')
    return reply(404,{error:'账号服务未启用'})
  }
  if (req.headers['x-eden-account-source'] !== new URL(store.source).href) return reply(403,{error:'账号来源不匹配'})
  if (uploadPath(req.url!) && !store.mediaRoot) {
    res.setHeader('X-Eden-Identity','unbound')
    return reply(404,{error:'媒体目录未配置'})
  }
  return accountRequest(store,String(req.headers['x-eden-core-token'] ?? ''),req,res,true)
}

function jsonReply(res:ServerResponse) {
  return (status: number, data: unknown) => {
    res.writeHead(status, {'content-type':'application/json; charset=utf-8','cache-control':'no-store'}).end(JSON.stringify(data))
  }
}

async function callRequest(store:IdentityStore,token:string,req:IncomingMessage,res:ServerResponse) {
  const raw=await readBlobBody(req,1048576,5000)
  const result=calls(store,token,req.method!,req.url!,raw.length ? JSON.parse(raw.toString('utf8')) : {})
  const reply=jsonReply(res)
  if (!('closed' in result) || !result.closed) return reply(result.status,result.data)
  const session=result.data as Record<string,unknown>
  const closing=closeCall(store,session)
  // The hangup transaction has committed. A failed enrichment must not reopen the call or retry the write.
  const final='summarize' in result && result.summarize
    ? await summarizeCall(store,token,session,AbortSignal.timeout(15000)) : session
  await closing
  return reply(result.status,final)
}

export async function accountRequest(store:IdentityStore,token:string,req:IncomingMessage,res:ServerResponse,desktop=false) {
  const reply = jsonReply(res)
  const action = actionName(req.url!)
  try {
    if (servicePath(req.url!)) return await serviceRequest(store,token,req,res,desktop)
    if (callPath(req.url!)) return await callRequest(store,token,req,res)
    if (modelDirectoryPath(req.url!)) {
      const result = await modelRequest(store,token,req,desktop)
      return reply(result.status,result.data)
    }
    if (req.url!.startsWith(directory)) {
      const result = await directoryRequest(store,token,req)
      return reply(result.status,result.data)
    }
    if (characters.test(req.url!)) return await listCharacters(store,token,req,reply)
    if (isPreference(action,req.method)) {
      const body = await preferenceBody(req)
      const result = preferences(store,token,action === 'settings',body)
      return reply(result.status,result.data)
    }
    if (methods.get(action) !== req.method) return reply(405,{error:'请求方式无效'})
    const result = await accountAction(new IdentitySession(store),action,token,req)
    return reply(result.status,result.data)
  } catch (error) {
    if (error instanceof BodyError || error instanceof SyntaxError) return reply(400,{error:'请求格式无效'})
    return reply(503,{error:'账号服务暂不可用'})
  }
}

function servicePath(url:string) { return url===metricsPath || speechRequestPath(url) || activityPath(url) || uploadPath(url) }

async function readUpload(req:IncomingMessage) {
  const type = req.headers['content-type'] ?? ''
  if (!type.startsWith('multipart/form-data;')) throw new BodyError(400,'缺少表单')
  const bytes = await readBlobBody(req,13*1024*1024,15000)
  try { return await new Response(new Uint8Array(bytes),{headers:{'content-type':type}}).formData() }
  catch { throw new BodyError(400,'表单格式无效') }
}

async function serviceRequest(store:IdentityStore,token:string,req:IncomingMessage,res:ServerResponse,desktop:boolean) {
  if (req.url===metricsPath) {
    const result=await systemMetrics(store,token,req.method!)
    return jsonReply(res)(result.status,result.data)
  }
  if (uploadPath(req.url!)) {
    if (req.method!=='POST') return jsonReply(res)(405,{})
    const result = await uploadProfile(store,token,req.url!,()=>readUpload(req))
    return jsonReply(res)(result.status,result.data)
  }
  const abort = new AbortController()
  res.once('close',()=>abort.abort())
  const max = req.url===transcriptionPath ? 12*1024*1024 : 1048576
  const raw = await readBlobBody(req,max,10000)
  const body = raw.length?JSON.parse(raw.toString('utf8')):{}
  const result = activityPath(req.url!)
    ? await activityRequest(store,token,req.method!,req.url!,body,String(req.headers['x-mon-client-id'] ?? ''),abort.signal)
    : await speechRequest(store,token,req.url!,req.method!,body,desktop,transcribeWav,abort.signal)
  return jsonReply(res)(result.status,result.data)
}

async function modelRequest(store:IdentityStore,token:string,req:IncomingMessage,desktop:boolean) {
  const raw = await readBlobBody(req,1048576,5000)
  const body = raw.length ? JSON.parse(raw.toString('utf8')) : {}
  return modelDirectory(store,token,req.method!,req.url!,desktop ? {body} : undefined)
}

async function directoryRequest(store:IdentityStore,token:string,req:IncomingMessage) {
  if (req.headers['content-type']?.startsWith('multipart/'))
    return characterForm(store,token,req.method!,req.url!,()=>readUpload(req))
  const body = await readBlobBody(req,1048576,5000)
  return characterDirectory(store,token,req.method!,req.url!,body.length ? JSON.parse(body.toString('utf8')) : {},
    req.method==='PATCH' && req.headers['x-eden-projection']==='model')
}

async function accountAction(service:IdentitySession,action:string,token:string,req:IncomingMessage) {
  if (action!=='register' && action!=='login') return service.session(action,token)
  const body = JSON.parse((await readBlobBody(req,32768,5000)).toString('utf8'))
  return action==='login' ? service.login(body,req.headers['user-agent'] ?? '') : service.register(body)
}

function actionName(url: string) {
  return url === settings ? 'settings' : url.slice(prefix.length,-1)
}

async function listCharacters(store: IdentityStore, token: string, req: IncomingMessage, reply: (code:number, body:unknown)=>void) {
  const [,key='',summary] = characters.exec(req.url!)!
  if (req.method !== 'GET' && !(req.method==='PATCH' && /^[1-9]\d*$/.test(key))) return reply(405,{error:'请求方式无效'})
  if (summary) {
    const result = characterSummary(store,token)
    return result ? reply(200,result) : reply(401,{error:'请先登录'})
  }
  const projection = req.headers['x-eden-projection']
  if (req.method==='GET' && key && key!=='default' && (projection==='model'||projection==='model-catalog')) {
    const result = characterProjection(store,token,key,projection==='model-catalog')
    return reply(result.status,result.data)
  }
  const result = assistantCharacters(store,token,key,await preferenceBody(req))
  return reply(result.status,result.data)
}

async function preferenceBody(req: IncomingMessage) {
  if (req.method === 'GET') return undefined
  return JSON.parse((await readBlobBody(req,262144,5000)).toString('utf8'))
}

function isPreference(action: string, method?: string) {
  if (action === 'settings') return method === 'GET' || method === 'PATCH' || method === 'PUT'
  return action === 'me/profile' && method === 'PATCH'
}
