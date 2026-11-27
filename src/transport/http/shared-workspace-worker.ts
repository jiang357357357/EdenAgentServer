import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { z } from 'zod'
import { jsonValue } from '@eden/api'
import { acquireProcessLock } from '../../bootstrap/process-lock.ts'
import { SharedWorkspaceWorker } from './shared-workspace-worker-runtime.ts'

const input = z.object({ method: z.string(), params: jsonValue, coreToken: z.string().min(1).max(8192) }).strict()

async function readBody(request: IncomingMessage) {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of request) {
    bytes += chunk.length
    if (bytes > 2 * 1024 * 1024) throw new Error('共享资料库请求体过大')
    chunks.push(chunk)
  }
  return input.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')))
}

function send(response: ServerResponse, status: number, data: unknown) {
  if (!response.writableEnded && !response.destroyed) {
    response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    response.end(JSON.stringify(data))
  }
}

export async function startSharedWorkspaceWorker() {
  const { MON_WORKSPACE_ROOT, MON_SHARED_DATA_ROOT, MON_SHARED_CORE_URL, MON_SHARED_WORKER_SECRET } = process.env
  if (!MON_WORKSPACE_ROOT || !MON_SHARED_DATA_ROOT || !MON_SHARED_CORE_URL || !MON_SHARED_WORKER_SECRET)
    throw new Error('共享资料库进程需要由 Core 启动')
  const secret = Buffer.from(MON_SHARED_WORKER_SECRET)
  delete process.env.MON_SHARED_WORKER_SECRET
  await assertPreviousOwnerReleased(MON_SHARED_DATA_ROOT)
  const release = acquireProcessLock(path.join(MON_SHARED_DATA_ROOT, 'shared-service'))
  const worker = new SharedWorkspaceWorker(MON_SHARED_CORE_URL, MON_WORKSPACE_ROOT, MON_SHARED_DATA_ROOT)
  const server = createServer((request, response) => {
    const provided = Buffer.from(request.headers.authorization ?? '')
    if (provided.length !== secret.length || !timingSafeEqual(provided, secret)) {
      send(response, 401, { detail: '共享资料库服务凭据无效' })
      return
    }
    if (request.method !== 'POST' || request.url !== '/rpc') {
      send(response, 404, { detail: '共享资料库方法不存在' })
      return
    }
    void (async () => {
      const payload = await readBody(request)
      const account = await worker.forToken(payload.coreToken)
      const routes: Record<string, (raw: z.infer<typeof jsonValue>) => Promise<unknown>> = account.routes
      if (!Object.hasOwn(routes, payload.method)) return send(response, 404, { detail: '共享资料库方法不存在' })
      send(response, 200, await routes[payload.method]!(payload.params))
    })().catch(error => send(response, 400, { detail: error instanceof z.ZodError
      ? '共享资料库参数不符合接口要求' : error instanceof Error ? error.message : '共享资料库操作失败' }))
  })
  let closing = false
  const close = () => {
    if (closing) return
    closing = true
    server.close()
    server.closeAllConnections()
    void worker.close().finally(() => { release(); process.exit(0) })
  }
  process.once('SIGINT', close)
  process.once('SIGTERM', close)
  process.stdin.once('end', close)
  process.stdin.resume()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve() })
  })
  process.stdout.write(JSON.stringify({ port: (server.address() as AddressInfo).port }) + '\n')
}

async function assertPreviousOwnerReleased(dataRoot: string) {
  try { acquireProcessLock(dataRoot)(); return }
  catch {
    const port = z.coerce.number().int().min(1).max(65535).parse(process.env.MON_SHARED_AGENT_PORT ?? 40092)
    const result = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(2000) })
      .then(response => response.json()).catch(() => null)
    if (result?.checks?.sharedWorkspaceOwner !== 'core')
      throw new Error('旧版 Agent 仍持有共享资料库数据，请先停止或更新该进程')
  }
}
