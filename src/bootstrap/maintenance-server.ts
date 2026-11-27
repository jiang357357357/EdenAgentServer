import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync, renameSync, openSync, writeSync, fsyncSync, closeSync } from 'node:fs'
import path from 'node:path'
import { OsTools } from '../modules/os/index.ts'
import { assertLocalPath } from '../modules/maintenance/index.ts'
import type { RuntimeScope } from './runtime-scope.ts'
import { maintenanceContext, openMaintenanceStores } from './maintenance-stores.ts'
import { acquireProcessLock } from './process-lock.ts'
import type { ServerConfig } from './config.ts'

/** Real store migrations and service construction; no queues, hooks, timers or business listeners start. */
export async function startMaintenanceServer(config: ServerConfig) {
  const { root, marker } = maintenanceContext(config)
  const readyFile = process.env.EDEN_UPDATE_READY_FILE
  if (!readyFile || path.resolve(readyFile) !== path.join(root, '.run/update/maintenance-agent.json')) throw new Error('维护启动仅允许安装器指定的回执路径')
  const release = acquireProcessLock(config.dataRoot)
  let runtimes: RuntimeScope[] = []
  let tools: OsTools | undefined
  try {
    runtimes = await openMaintenanceStores(config, root)
    if (config.os) tools = new OsTools(config.os)
    const report = { status: 'ready', maintenance: true, service: 'agent', root, pid: process.pid,
      manifestHash: marker.manifestHash, nonce: marker.nonce, version: marker.version, checks: { database: true, serviceConstruction: true, businessStarted: false } }
    const http = createServer((request, response) => {
      response.setHeader('content-type', 'application/json'); response.setHeader('cache-control', 'no-store')
      const ready = request.method === 'GET' && ['/readyz', '/healthz'].includes(request.url ?? '')
      const body = JSON.stringify(ready ? report : { maintenance: true })
      response.setHeader('content-length', Buffer.byteLength(body)); response.writeHead(ready ? 200 : 503).end(body)
    })
    await new Promise<void>((resolve, reject) => { http.once('error', reject); http.listen(0, '127.0.0.1', resolve) })
    const receipt = { ...report, port: (http.address() as AddressInfo).port }
    assertLocalPath(readyFile); assertLocalPath(readyFile + '.pending')
    mkdirSync(path.dirname(readyFile), { recursive: true })
    const descriptor = openSync(readyFile + '.pending', 'w', 0o600)
    try { writeSync(descriptor, JSON.stringify(receipt)); fsyncSync(descriptor) } finally { closeSync(descriptor) }
    renameSync(readyFile + '.pending', readyFile)
    return { port: receipt.port, async close() {
      http.closeAllConnections(); await new Promise<void>(resolve => http.close(() => resolve()))
      for (const runtime of runtimes.reverse()) await runtime.close()
      await tools?.close(); release()
    } }
  } catch (error) { for (const runtime of runtimes.reverse()) await runtime.close(); await tools?.close(); release(); throw error }
}
