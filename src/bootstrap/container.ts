import { startRuntimeStandby } from '@eden/runtime-pi'
import { agentListener } from '../transport/http/agent-listener.ts'
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { attachWebsocket } from "../transport/websocket/upgrade.ts"
import { AccountHttp } from "../transport/http/account-dispatch.ts"
import { openBusinessApi } from "../transport/http/core-service.ts"
import { healthHandler } from "../transport/http/health.ts"
import { acquireProcessLock } from "./process-lock.ts"
import { persistToken, type ServerConfig } from "./config.ts"
import { AccountRuntimes } from "./account-runtimes.ts"
import { startupTimer } from "./startup-timer.ts"
import { openOsRuntime } from './os-runtime.ts'
import { osWakeTarget } from './os-wake-target.ts'
import { startOsAccounts } from './os-account-startup.ts'
import { maintenanceActive } from '../modules/maintenance/index.ts'
import { admitMaintenance } from '../transport/http/maintenance-admission.ts'

export async function startServer(config: ServerConfig) {
  const elapsed = startupTimer(config.origin, 'server')
  // Local's sole runtime owns its lock; Mon owns a parent lock plus one per-account storage lock.
  const release = config.origin === "mon" ? acquireProcessLock(config.dataRoot) : () => {}
  if (maintenanceActive(config.monWorkspaceRoot)) { release(); throw new Error('安装维护中，普通宿主启动已阻止') }
  const runtimes = new AccountRuntimes(config)
  let os: Awaited<ReturnType<typeof openOsRuntime>> | undefined
  let accountsStartup: ReturnType<typeof startOsAccounts> | undefined
  if (config.origin === "local")
    try {
      await runtimes.start()
    } catch (error) {
      await runtimes.close()
      release()
      throw error
    }
  const dispatch = new AccountHttp(config, runtimes)
  let business: Awaited<ReturnType<typeof openBusinessApi>>
  const health = healthHandler(config.origin, () => ({
    model: Boolean(config.model),
    sessionFaults: 0,
    memoryExtraction: true,
    accounts: runtimes.ready(),
    ...(config.coreHttpPort !== undefined ? { businessApi: Boolean(business), businessOwner: 'agent' as const } : {}),
    localCapabilities: !os?.fault,
    sharedWorkspaceOwner: config.monWorkspaceRoot && !config.coreShared ? 'core' as const : 'agent' as const,
  }), config.workspaceId)
  const listener = agentListener(config,dispatch)
  const http = createServer(listener.options, (request, response) => {
    if (request.url === '/update/prepare') {
      void admitMaintenance(request, response, config.monWorkspaceRoot, config.token, () => runtimes.busy() + (config.activity?.requests ?? 0) + (os?.busy() ?? 0) + (business?.busy() ?? 0))
      return
    }
    if (!['/healthz', '/readyz'].includes(request.url ?? '')) {
      if (maintenanceActive(config.monWorkspaceRoot)) { response.writeHead(503).end('Installation maintenance'); return }
      if (config.activity) { config.activity.requests++; response.once('close', () => { config.activity!.requests-- }) }
    }
    if (listener.handle(request,response,os?.handle)) return
    if (config.origin === "local") runtimes.defaultRuntime().health(request, response)
    else health(request, response)
  })
  const websocket = attachWebsocket(http, config, (token) => runtimes.resolve(token))
  try {
    if (config.origin === 'mon' && config.os) os = await openOsRuntime(config.os, osWakeTarget(runtimes), () => !maintenanceActive(config.monWorkspaceRoot), listener.localToken)
    await new Promise<void>((resolve, reject) => {
      http.once("error", reject)
      http.listen(config.port, config.host, () => {
        http.removeListener("error", reject)
        resolve()
      })
    })
    persistToken(config)
    elapsed('hostAndListener')
    // Mon's legacy account import can be large and synchronous. Keep its TCP health endpoint bound while it runs so
    // the process supervisor does not kill a valid, one-time migration after the normal startup grace period.
    if (config.origin === "mon") {
      // A bound SQLite store authenticates locally. Waiting for Django here deadlocks standalone startup.
      if (config.os && !config.identityStore) accountsStartup = startOsAccounts(runtimes, config.coreBaseUrl ?? config.monIdentity?.coreBaseUrl ?? 'http://127.0.0.1:40011')
      else await runtimes.start()
    }
    elapsed('accounts')
    business = await openBusinessApi(config, runtimes, os?.music, (http.address() as AddressInfo).port,
      listener.business(http))
    elapsed('businessApi')
    os?.start()
    elapsed('scheduler', true)
  } catch (error) {
    await business?.close()
    http.close()
    http.closeAllConnections()
    await accountsStartup?.close()
    await os?.close()
    websocket.close()
    await dispatch.close()
    await runtimes.close()
    release()
    throw error
  }
  const stopStandby = startRuntimeStandby()
  let closing: Promise<void> | undefined
  return {
    get osPort() { return listener.localToken && os ? this.port : os?.port },
    get businessPort() { return business?.port },
    get corePort() { return business?.port },
    port: (http.address() as AddressInfo).port,
    get sessions() {
      return runtimes.defaultRuntime().services.sessions
    },
    get plugins() {
      return runtimes.defaultRuntime().services.plugins
    },
    get permissions() {
      return runtimes.defaultRuntime().services.permissions
    },
    get memoryExtractions() {
      return runtimes.defaultRuntime().services.memoryExtractions
    },
    close(): Promise<void> {
      closing ??= (async () => {
        await stopStandby?.()
        for (const client of websocket.clients) client.terminate()
        if (listener.localToken) http.closeAllConnections()
        await business?.close()
        await accountsStartup?.close()
        await os?.close()
        await dispatch.close()
        websocket.close()
        http.closeAllConnections()
        await new Promise<void>((resolve, reject) => http.close((error) => (error ? reject(error) : resolve())))
        try {
          await runtimes.close()
        } finally {
          release()
        }
      })()
      return closing
    },
  }
}
