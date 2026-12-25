import type { IncomingMessage, RequestListener, Server, ServerResponse } from 'node:http'
import type { ServerConfig } from '../../bootstrap/config.ts'
import type { AccountHttp } from './account-dispatch.ts'

function businessRequest(request:IncomingMessage,path:string) {
  return path.startsWith('/api/') && request.method !== 'OPTIONS' &&
    !request.headers.authorization?.startsWith('Bearer ')
}

/** Select exactly one handler. Business tokens cannot authenticate desktop routes. */
export function agentListener(config:ServerConfig, desktop:AccountHttp) {
  const unified = config.coreHttpPort === config.port
  const local = unified || (config.port !== 0 && config.os?.port === config.port)
  let api: RequestListener | undefined

  function handle(request:IncomingMessage,response:ServerResponse,os?:RequestListener) {
    const path = request.url ?? ''
    if (local && os && (path === config.os?.mcpPath || path === '/health')) {
      os(request,response)
      return true
    }
    if (unified && path.startsWith('/internal/channels/') && !request.headers['x-mon-service-signature']) {
      response.writeHead(404).end()
      return true
    }
    if ((!api || !businessRequest(request,path)) && desktop.handle(request,response)) return true
    if (!api || path === '/healthz' || path === '/readyz') return false
    api(request,response)
    return true
  }

  return {
    handle,
    localToken: local ? config.token : undefined,
    options: unified ? {requestTimeout:10000,headersTimeout:5000} : {},
    business(http:Server) {
      return unified ? {http,mount: (handler:RequestListener) => {api=handler}} : undefined
    },
  }
}
