import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { writeMaintenance } from '../../modules/maintenance/index.ts'

export async function admitMaintenance(request: IncomingMessage, response: ServerResponse, root: string | undefined, capability: string, busy: () => number) {
  const supplied = Buffer.from(String(request.headers.authorization ?? '').replace(/^Bearer /, ''))
  const expected = Buffer.from(capability)
  response.setHeader('content-type', 'application/json'); response.setHeader('cache-control', 'no-store')
  const finish = (status: number, value: unknown) => { const body = JSON.stringify(value); response.setHeader('content-length', Buffer.byteLength(body)); response.writeHead(status).end(body) }
  if (!root || request.method !== 'POST' || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    finish(403, { error: 'Maintenance authentication failed' }); return
  }
  try {
    let body = ''
    for await (const chunk of request) { body += String(chunk); if (body.length > 4096) throw new Error('维护请求过大') }
    // No await between admission check and marker publication: a new turn cannot race this boundary.
    if (busy() > 0) { finish(409, { error: '请等待当前任务结束后再安装更新' }); return }
    const marker = writeMaintenance(root, JSON.parse(body))
    finish(200, { admitted: true, nonce: marker.nonce })
  } catch (error) { finish(400, { error: error instanceof Error ? error.message : '维护请求失败' }) }
}
