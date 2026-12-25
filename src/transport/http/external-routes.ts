import type { IncomingMessage, ServerResponse } from 'node:http'
import { ZodError } from 'zod'
import type { IdentityStore } from '../../modules/accounts/index.ts'
import { connectorPath, connectorRequest } from '../../modules/external-connectors/index.ts'
import { skills, skillPath, workspaces, workspacePath, channelPath, messages } from '../../modules/external-records/index.ts'
import { failure,reply,type Result } from '../../modules/external-service/index.ts'
import { BodyError, readBlobBody } from './blob-body.ts'
import { externalServices } from './external-sockets.ts'
import { espPath } from './external-esp.ts'
import { proof, relayProof, relaySettings, settings } from './external-mobile.ts'
import { bridge, bridgePath } from './external-shared.ts'
import { mailPath, mailRequest } from '../../modules/external-mail/index.ts'
import { interact,interaction,media,proxyPath } from './external-music.ts'

import { qqPath } from '../../modules/external-qq/index.ts'
function send(res:ServerResponse,result:Result) {
  res.writeHead(result.status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'})
  res.end(result.status===204?undefined:JSON.stringify(result.data))
  return true
}

async function input(req:IncomingMessage) {
  if (!['PUT','POST','PATCH'].includes(req.method!)) return {}
  const raw=await readBlobBody(req,1048576,5000)
  if (!raw.length) return {}
  try { return JSON.parse(raw.toString('utf8')) as unknown }
  catch { throw new BodyError(400,'JSON 格式错误。') }
}

const routes=[
  [connectorPath,connectorRequest],[skillPath,skills],[workspacePath,workspaces],[channelPath,messages]
] as const

type Route=typeof routes[number]
const roots=new Map([
  ['/api/agent/external-email/',''],['/api/agent/devices/','esp32'],['/api/devices/esp32/','devices'],
  ['/api/external/music/',''],['/api/interaction/','']
])
function matches(path:string) {
  return [connectorPath,skillPath,workspacePath,channelPath,interaction,bridgePath,mailPath,qqPath].some(p=>p.test(path))
    ||roots.has(path)||espPath(path)||[proxyPath,relayProof,relaySettings].includes(path)
}
async function account(store:IdentityStore,req:IncomingMessage,url:URL,token:string,route:Route|undefined) {
  const services=externalServices(store)
  const options=services?.options
  const path=url.pathname
  if (roots.has(path)) {
    if (!store.authenticated(token,()=>true)) return
    if (!['HEAD','GET','OPTIONS'].includes(req.method!)) return failure(405,'请求方法不允许。')
    const key=roots.get(path)
    return reply(key?{[key]:new URL(key+'/',url).href}:{})
  }
  const shared=bridgePath.exec(path)?.[1]
  const body=await input(req)
  const method=req.method==='HEAD'?'GET':req.method!
  if (mailPath.test(path)) return mailRequest(store,token,method,path,body,options?.mail)
  if (path===relaySettings||shared) {
    if (!store.authenticated(token,()=>true)) return
    return shared?bridge(req,shared,token,body,options?.shared):settings(req,body,options?.relay)
  }
  if (!route) {
    if (!services) return failure(503,'尚未接入设备服务。')
    return services.esp.http(token,method,url,body)
  }
  return store.authenticated(token,(db,user,now)=>route[1]({db,user,now,body,url,method}))
}
function fail(res:ServerResponse,err:unknown) {
  if (err instanceof BodyError) return send(res,failure(err.status,err.message))
  if (err instanceof ZodError || err instanceof URIError) return send(res,failure(400,'参数格式错误。'))
  if (err instanceof Error && 'errcode' in err && [5,6].includes(Number(err.errcode)))
    return send(res,failure(503,'数据暂时不可用，请稍后重试。'))
  throw err
}
function canonical(raw:string) {
  const result=/^(\/api\/[^?]+?)\.json\/?(\?.*)?$/.exec(raw)
  if (!result||/\/devices\/(?:qq_bot|shared-workspace|mobile)\//.test(raw)) return raw
  return result[1]+'/'+(result[2]??'')
}
export async function handleExternalRequest(store:IdentityStore,req:IncomingMessage,res:ServerResponse):Promise<boolean> {
  const target=canonical(req.url??'')
  const path=target.split('?',1)[0]!
  const route=routes.find(([pattern])=>pattern.test(path))
  if (!matches(path)) return false
  const url=new URL(target,store.source)
  if (url.pathname!==path) return send(res,failure(400,'路径无效。'))
  const options=externalServices(store)?.options
  if (path===relayProof) {
    if (req.method!=='GET') return send(res,failure(405,'请求方法不允许。'))
    return send(res,options?proof(options.secretKey,url.searchParams.get('challenge')):failure(503,'中继服务未配置。'))
  }
  const token=/^Token ([a-f0-9]{40}|[a-f0-9]{64})$/.exec(req.headers.authorization??'')?.[1]
  const denied=failure(401,'账号凭据无效或已过期。')
  try {
    if (path===proxyPath) return await media(req,res,url)
    if (interaction.test(path)) return send(res,await interact(store,url,req,options?.music))
    if (qqPath.test(path)) {
      const qq=externalServices(store)?.qq
      return send(res,qq?await qq.http.handle(req,url,token):failure(503,'QQ 服务未接入'))
    }
    if (!token) return send(res,denied)
    return send(res,await account(store,req,url,token,route)??denied)
  } catch (err) {return fail(res,err)}
}
