import { timingSafeEqual } from 'node:crypto'
import { createServer, type RequestListener, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { OsTools, OsScheduler } from '../modules/os/index.ts'
import type { OsConfig, OsTarget } from '../modules/os/index.ts'
import { OsMcpEndpoint } from '../transport/http/os-mcp.ts'
import { migrateOsAccountState } from './os-account-state.ts'

function isGet(request:IncomingMessage,path:string) {
  return request.method === 'GET' && request.url === path
}

function localCapability(request:IncomingMessage, token?:string) {
  if (token === undefined) return true
  const supplied = Buffer.from(request.headers.authorization ?? '')
  const expected = Buffer.from('Bearer '+token)
  return request.socket.remoteAddress === '127.0.0.1' && !request.headers.forwarded &&
    !Object.keys(request.headers).some(name => name.startsWith('x-forwarded-')) &&
    supplied.length === expected.length && timingSafeEqual(supplied,expected)
}

/** One installation listener, owned by the same process as the account host, never by each account. */
export async function openOsRuntime(config: OsConfig, target: OsTarget, admitted: () => boolean = () => true, token?:string) {
  let tools: OsTools | undefined, endpoint: OsMcpEndpoint | undefined, scheduler: OsScheduler | undefined
  const started = Date.now()
  const handle:RequestListener = (request, response) => {
    if (!admitted() && request.url !== '/health') { response.writeHead(503).end('Installation maintenance'); return }
    if (!tools || !endpoint || !scheduler) { response.writeHead(503).end(); return }
    if (request.url === config.mcpPath) {
      if (!localCapability(request, token)) { response.writeHead(403).end(); return }
      endpoint.handle(request, response); return
    }
    if (isGet(request,'/__ping')) { response.writeHead(200).end('pong'); return }
    if (isGet(request,'/health')) {
      const model = tools.recall.embedding.health(), schedule = !scheduler.fault
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({
        status: model && schedule ? 'ok' : 'degraded', service: 'Agent.os', owner: 'eden-agent-ts', pid: process.pid,
        uptime_seconds: Math.floor((Date.now() - started) / 1000), calls_total: tools.calls, calls_failed: tools.failures,
        model_runtime: model ? 'ok' : 'unavailable', model_backend: 'onnxruntime-node', scheduler: schedule ? 'ok' : 'degraded',
        self_awake_state: scheduler.status })); return
    }
    response.writeHead(404).end()
  }
  const http = token === undefined ? createServer(handle) : undefined
  if (http) try {
    await new Promise<void>((resolve, reject) => {
      http.once('error', reject)
      http.listen(config.port, '127.0.0.1', () => { http.removeListener('error', reject); resolve() })
    })
  } catch (error) {
    throw new Error(`Agent 无法接管本地能力端口 ${config.port}；请先停止旧 MonOs 服务`, { cause: error })
  }
  try {
    tools = new OsTools(config); endpoint = new OsMcpEndpoint(tools, config.componentVersion)
    scheduler = new OsScheduler(config, target, tools.core, admitted)
    migrateOsAccountState(config)
  } catch (error) {
    if (http) await new Promise<void>(resolve => http.close(() => resolve()))
    await tools?.close()
    throw new Error('Agent 本地能力初始化失败', { cause: error })
  }
  let closing: Promise<void> | undefined
  const activeTools = tools, activeEndpoint = endpoint, activeScheduler = scheduler
  return { handle, port: http ? (http.address() as AddressInfo).port : undefined, start: () => activeScheduler.start(), get fault() { return activeScheduler.fault },
    music: { async call(name:string, args:unknown) {
      if (name !== 'list_music_platforms' && name !== 'search_music') throw new Error('不支持的音乐操作')
      return activeTools.call(name,args)
    } },
    busy: () => activeTools.active + activeScheduler.busy() + activeEndpoint.busy(),
    close(): Promise<void> { return closing ??= (async () => {
      // Reject new effects, then drain admitted operations before releasing storage.
      http?.closeIdleConnections()
      const closed = !http ? Promise.resolve() : new Promise<void>((resolve, reject) => http.close(error => error ? reject(error) : resolve()))
      await activeScheduler.close(); await activeEndpoint.close(); http?.closeAllConnections(); await closed; await activeTools.close()
    })() } }
}
