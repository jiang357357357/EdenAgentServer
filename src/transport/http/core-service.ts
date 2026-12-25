import { startupTimer } from '../../bootstrap/startup-timer.ts'
import type { AccountRuntimes } from '../../bootstrap/account-runtimes.ts'
import { mobileDirectoryRequest, directoryPath } from './mobile-directory.ts'
import { createServer, type Server, type RequestListener, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { ServerConfig } from '../../bootstrap/config.ts'
import { favorability } from '../../modules/characters/index.ts'
import { MobilePairings, pairingDirectory, type IdentityStore } from '../../modules/accounts/index.ts'
import { maintenanceActive } from '../../modules/maintenance/index.ts'
import { BodyError, readBlobBody } from './blob-body.ts'
import { accountRequest, isIdentityPath } from './identity.ts'
import { LocationService } from '../../modules/location/index.ts'
import { coreLocation } from './core-location.ts'
import { exchangePath, ServiceExchange } from './service-exchange.ts'
import { contextRequest, memoryBankRequest } from '../../modules/memories/index.ts'
import { gameRequest } from '../../modules/games/index.ts'
import { coreMemos } from '../../modules/os/index.ts'
import { readArchive } from '../../modules/mon/index.ts'
import { coreUser, coreUserPaths } from './core-user.ts'
import { coreUpgrades } from './core-upgrade.ts'
import { externalBindings } from './external-bindings.ts'
import { deviceSpeech } from './device-speech.ts'
import { speechRoute, coreSpeech } from './core-speech.ts'
import { attachCalls,callStreamPath,callStream } from './call-stream.ts'
import { coreShared } from './core-shared.ts'
import { readCard } from '../../modules/external-qq/index.ts'
import { externalServices, type ExternalOptions } from './external-sockets.ts'
import { handleExternalRequest } from './external-routes.ts'
import { imagePath, profileImage } from '../../modules/accounts/index.ts'

const claim = '/api/devices/mobile/claim/'
const disconnect = '/api/devices/mobile/disconnect/'

async function phone(store: IdentityStore, req: IncomingMessage, res: ServerResponse) {
  if (req.method !== 'POST') return res.writeHead(405).end()
  res.setHeader('Content-Type','application/json; charset=utf-8')
  if (req.url === disconnect) {
    if (MobilePairings.disconnect(store, req.headers.authorization ?? '')) return res.writeHead(204).end()
    return res.writeHead(401,{'WWW-Authenticate':'EdenMobile'}).end(JSON.stringify({detail:'手机配对已失效，请重新扫码'}))
  }
  const body = JSON.parse((await readBlobBody(req,4096,5000)).toString('utf8'))
  const result = MobilePairings.claim(store,body)
  return res.writeHead(result.status).end(JSON.stringify(result.data))
}

const handlers={memories:memoryBankRequest,favorability,context:contextRequest,games:gameRequest,memos:coreMemos}

async function dataRequest(store:IdentityStore,token:string,req:IncomingMessage,res:ServerResponse) {
  const raw = await readBlobBody(req,1048576,5000)
  const body = raw.length ? JSON.parse(raw.toString('utf8')) : {}
  const handler=handlers[req.url!.split('/')[2] as keyof typeof handlers]
  const result = handler(store,token,req.method!,req.url!,body)
  return res.writeHead(result.status,{'Content-Type':'application/json; charset=utf-8'}).end(JSON.stringify(result.data))
}

const pairingPath = /^\/api\/devices\/mobile\/(?:([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\/)?$/i

function mediaPath(url:string) {
  return imagePath(url)||url.startsWith('/media/qqbot_cards/')
}

async function serveMedia(store:IdentityStore,req:IncomingMessage,res:ServerResponse) {
  if (req.method!=='GET' && req.method!=='HEAD') return res.writeHead(405).end()
  const url=req.url!
  const card=url.startsWith('/media/qqbot_cards/')
  const token=/^Token ([a-f0-9]{40}|[a-f0-9]{64})$/.exec(req.headers.authorization??'')?.[1]
  if (card&&!token) return res.writeHead(401).end()
  const bytes = await (card?readCard(store,token!,url.slice(7)):profileImage(store,url)).catch(()=>undefined)
  if (!bytes) return res.writeHead(404).end()
  const type=url.endsWith('.png')?'image/png':url.endsWith('.webp')?'image/webp':'image/jpeg'
  return res.writeHead(200,{'Content-Type':type,'Content-Length':bytes.length,'X-Content-Type-Options':'nosniff'})
    .end(req.method==='HEAD'?undefined:bytes)
}

async function route(store: IdentityStore, req: IncomingMessage, res: ServerResponse, service?:LocationService, runtimes?: AccountRuntimes) {
  if (await handleExternalRequest(store,req,res)) return
  const url = req.url ?? ''
  const chat=callStreamPath.exec(url)
  if (chat) return callStream(store,req,res,Number(chat[1]))
  if (speechRoute(url)) return coreSpeech(store,req,res)
  if (mediaPath(url)) return serveMedia(store,req,res)
  if (url.split('?',1)[0] === directoryPath) return mobileDirectoryRequest(store,runtimes,req,res)
  if ([claim,disconnect].includes(url)) return phone(store,req,res)
  return accountApi(store,req,res,url,service)
}

function accountApi(store:IdentityStore,req:IncomingMessage,res:ServerResponse,url:string,service?:LocationService) {
  const location = url.startsWith('/api/location/')
  const data = /^\/api\/(memos|favorability|memories|games|context)\//.test(url)
  const archive = /^\/api\/agent\/(sessions|messages)\//.test(url)
  const user = coreUserPaths.has(req.url!)
  const phoneRoute = pairingPath.exec(url)
  if (![phoneRoute,location,data,archive,user,isIdentityPath(url)].some(Boolean)) return res.writeHead(404).end()
  // A Core protocol caller can only present a user token. Never accept private Agent headers here.
  const auth = req.headers.authorization
  if (auth && !/^Token (?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(auth)) return res.writeHead(401).end()
  const token = auth?.slice(6) ?? ''
  if (phoneRoute) {
    const result = pairingDirectory(store,token,req.method!,phoneRoute[1])
    return res.writeHead(result.status,{'Content-Type':'application/json; charset=utf-8'}).end(JSON.stringify(result.data))
  }
  if (location) return coreLocation(service,store,token,req,res)
  if (data) return dataRequest(store,token,req,res)
  if (archive) return archiveRequest(store,token,req,res)
  if (user) return coreUser(store,token,req,res)
  return accountRequest(store,token,req,res)
}

function archiveRequest(store:IdentityStore,token:string,req:IncomingMessage,res:ServerResponse) {
  if (req.method!=='GET') return res.writeHead(405).end()
  const result = readArchive(store,token,req.url!)
  return res.writeHead(result.status,{'Content-Type':'application/json; charset=utf-8'}).end(JSON.stringify(result.data))
}

function streamCors(req:IncomingMessage,res:ServerResponse) {
  if (!req.headers.origin || !/^\/api\/calls\/sessions\/[1-9]\d*\/(chat|hangup)\/$/.test(req.url??'')) return false
  res.setHeader('Access-Control-Allow-Origin',req.headers.origin)
  res.setHeader('Vary','Origin')
  if (req.method!=='OPTIONS') return false
  res.writeHead(204,{'Access-Control-Allow-Methods':'POST','Access-Control-Allow-Headers':'Authorization, Content-Type'}).end()
  return true
}

/** Probe the business routes before reporting readiness. */
async function checkBusinessApi(port:number,store:IdentityStore,config:ServerConfig) {
  const services = externalServices(store)
  if (config.coreEnvFile && !services) throw Error('设备网关未启动，请检查服务密钥')
  if (config.coreShared && !services?.options.shared) throw Error('共享资料库未启动')
  // Probe only our newly bound listener. Protected routes must reject anonymous access.
  const checks: [string,number][] = [['/__ping',200],['/api/devices/mobile/relay-settings/',401]]
  if (services) checks.push(['/api/devices/esp32/devices/',401],['/api/devices/qq_bot/',401])
  if (config.coreShared) checks.push(['/api/devices/shared-workspace/status/',401])
  await Promise.all(checks.map(async ([path,status]) => {
    const response = await fetch('http://127.0.0.1:'+port+path, {
      redirect:'error',signal:AbortSignal.timeout(5000),headers:{connection:'close'},
    })
    await response.body?.cancel()
    if (response.status !== status) throw Error(`业务接口自检失败 ${path} HTTP ${response.status}`)
  }))
}

export { openBusinessApi as openCoreService }
export async function openBusinessApi(config: ServerConfig, runtimes?: AccountRuntimes, music?: ExternalOptions['music'],
  agentPort?:number, listener?:{http:Server; mount:(handle:RequestListener)=>void}) {
  const store = config.identityStore
  if (config.origin !== 'mon' || !store || config.coreHttpPort === undefined) return undefined
  const elapsed = startupTimer(config.origin, 'businessApi')
  const bindings = config.monIdentity && config.coreEnvFile && runtimes && agentPort
    ? await externalBindings(runtimes,config.monIdentity,agentPort,store,deviceSpeech(store)) : {}
  elapsed('bindings')
  const tasks = new Set<Promise<unknown>>()
  const exchange = new ServiceExchange(store,config.monIdentity)
  const service = config.locationRoot ? new LocationService(config.locationRoot) : undefined
  const handle:RequestListener = (req,res) => {
    res.setHeader('Cache-Control','no-store')
    if (tasks.size >= 16 || maintenanceActive(config.monWorkspaceRoot)) return void res.writeHead(503).end()
    if (req.headers.origin && !config.allowedOrigins.includes(req.headers.origin)) return void res.writeHead(403).end()
    if (streamCors(req,res)) return
    const task = (req.url===exchangePath ? exchange.handle(req,res) : route(store,req,res,service,runtimes)).catch(error => {
      if (!res.headersSent) res.writeHead(error instanceof BodyError || error instanceof SyntaxError ? 400 : 503)
      res.end()
    })
    tasks.add(task)
    void task.finally(() => tasks.delete(task))
  }
  const http = listener?.http ?? createServer({requestTimeout:10000,headersTimeout:5000},handle)
  if (listener) listener.mount(handle)
  else await new Promise<void>((resolve,reject) => {
    http.once('error',reject)
    http.listen(config.coreHttpPort,'127.0.0.1',() => { http.off('error',reject); resolve() })
  })
  let upgrades:ReturnType<typeof coreUpgrades>
  let shared:ReturnType<typeof coreShared>
  try {
    elapsed('listen')
    shared = coreShared(config,store)
    upgrades = coreUpgrades(http,store,config,runtimes,music,shared,bindings,Boolean(listener))
    elapsed('gateways')
    try { await checkBusinessApi((http.address() as AddressInfo).port,store,config) }
    catch (error) { upgrades.close(); throw error }
    elapsed('checks', true)
  } catch (error) {
    if (!listener) { http.close(); http.closeAllConnections() }
    await shared?.close()
    throw error
  }
  const detach=attachCalls(store,config.monIdentity,agentPort)
  return {
    port:(http.address() as AddressInfo).port,
    busy:() => tasks.size+upgrades.busy(),
    async close() {
      listener?.mount((_req,res) => { res.writeHead(503).end() })
      detach?.()
      upgrades.close()
      const stopped = listener ? Promise.resolve() : new Promise<void>(resolve => http.close(() => resolve()))
      if (!listener) http.closeAllConnections()
      await Promise.allSettled([...tasks, stopped])
      await shared?.close()
    },
  }
}
