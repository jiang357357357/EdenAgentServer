import { readFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import type { EdenDatabase } from '@eden/store'
import type { SessionRepository } from '../sessions/index.ts'

export interface DouyinToolOrigin { userId: string; accountId: string; kind: 'private' | 'group' | 'stranger'; targetId: string; bindingId: string }
interface Reply { id?: string; phase?: string; businessStatus?: string; [key: string]: unknown }
export function toolOrigin(database: EdenDatabase, sessions: SessionRepository, sessionId: string): DouyinToolOrigin {
  sessions.read(sessionId)
  const row = database.connection.prepare('SELECT * FROM douyin_conversations WHERE session_id=?').get(sessionId)
  if (!row) throw new Error('当前会话没有绑定抖音账号')
  return { userId: String(row.user_id), accountId: String(row.account_id), kind: String(row.kind) as DouyinToolOrigin['kind'],
    targetId: String(row.target_id), bindingId: String(row.binding_id) }
}
export function douyinToolEndpoint(workspaceRoot?: string, env: NodeJS.ProcessEnv = process.env) {
  let port = 40096
  if (workspaceRoot) for (const directory of [path.join(workspaceRoot, 'DLC', 'DouyinBot'), path.join(path.dirname(workspaceRoot), 'DouyinBot')]) {
    const file = path.join(directory, '.monconfig')
    if (!existsSync(file)) continue
    port = Number(JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')).server?.port ?? port); break
  }
  port = Number(env.MON_DOUYIN_PORT ?? port)
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('抖音服务端口配置无效')
  return `http://127.0.0.1:${port}`
}
async function responseBytes(response: Response, limit: number): Promise<Buffer> {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('抖音服务响应为空')
  const chunks: Uint8Array[] = []; let length = 0
  try {
    for (;;) { const chunk = await reader.read(); if (chunk.done) break; length += chunk.value.length
      if (length > limit) { await reader.cancel(); throw new Error('抖音工具响应过大') }
      chunks.push(chunk.value) }
  } finally { reader.releaseLock() }
  return Buffer.concat(chunks)
}
async function decode(response: Response): Promise<Reply> {
  const value: unknown = JSON.parse((await responseBytes(response, 4 * 1024 * 1024)).toString('utf8'))
  if (!response.ok) {
    const code = (value as { error?: { code?: string } })?.error?.code
    throw new Error(code === 'assistant_changed' ? '抖音助手绑定已变化，请使用当前助手重新发起操作'
      : code === 'account_changed' ? '抖音账号已切换，工具操作已停止' : `抖音工具请求失败（HTTP ${response.status}），请检查服务与运行记录`)
  }
  return (value ?? {}) as Reply
}
/** Local admin transport; never expose cookies, credentials, or remote URLs to a model. */
export class DouyinToolClient {
  constructor(private readonly endpoint: string) {
    const url = new URL(endpoint)
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.pathname !== '/' || url.search || url.hash || url.username || url.password)
      throw new Error('抖音工具仅允许本机回环服务')
  }
  private async cookie(signal: AbortSignal) {
    const response = await fetch(this.endpoint + '/', { signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]), redirect: 'error' })
    const cookie = response.headers.getSetCookie().find(value => value.startsWith('eden_douyin='))?.split(';')[0]
    await response.body?.cancel()
    if (!response.ok || !/^eden_douyin=[A-Za-z0-9_-]+$/.test(cookie ?? '')) throw new Error('无法连接抖音本机管理服务')
    return cookie!
  }
  private async headers(origin: DouyinToolOrigin, signal: AbortSignal) {
    const cookie = await this.cookie(signal)
    const headers = { Cookie: cookie, Origin: this.endpoint, 'X-Douyin-Action': '1', 'X-Douyin-Account': origin.accountId,
      'X-Douyin-Binding': origin.bindingId }
    const context = await decode(await fetch(this.endpoint + '/api/agent-context', { headers,
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]), redirect: 'error' }))
    if (context.userId !== origin.userId || context.accountId !== origin.accountId || context.revision !== origin.bindingId)
      throw new Error('抖音账号或助手不再属于当前会话，工具操作已停止')
    return headers
  }
  async readMedia(origin: DouyinToolOrigin, assetId: string, maximumBytes: number, signal: AbortSignal) {
    signal.throwIfAborted()
    if (!/^[a-f0-9-]{36}$/i.test(assetId) || maximumBytes < 1 || maximumBytes > 64 * 1024 * 1024) throw new Error('抖音媒体读取参数无效')
    const headers = await this.headers(origin, signal)
    const response = await fetch(this.endpoint + '/api/media/bytes?assetId=' + encodeURIComponent(assetId), {
      headers, signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]), redirect: 'error' })
    if (!response.ok) { await decode(response); throw new Error('抖音媒体读取未完成') }
    const bytes = await responseBytes(response, maximumBytes)
    await this.headers(origin, signal)
    return { bytes, mime: response.headers.get('content-type')?.split(';')[0] }
  }
  async request(origin: DouyinToolOrigin, route: string, signal: AbortSignal, body?: unknown, binary?: Buffer): Promise<Reply> {
    signal.throwIfAborted()
    const url = new URL(route, this.endpoint)
    if (!route.startsWith('/api/') || url.pathname !== route.split('?')[0] || url.origin !== this.endpoint) throw new Error('抖音工具路径无效')
    const headers = { ...await this.headers(origin, signal), 'Content-Type': binary ? 'application/octet-stream' : 'application/json' }
    return decode(await fetch(this.endpoint + route, { method: body === undefined && !binary ? 'GET' : 'POST', headers,
      signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]), redirect: 'error',
      ...(binary ? { body: new Uint8Array(binary) } : body === undefined ? {} : { body: JSON.stringify(body) }) }))
  }
  async settle(origin: DouyinToolOrigin, reply: Reply, signal: AbortSignal): Promise<Reply> {
    let value = reply
    const deadline = Date.now() + 120000
    while (value.id && (value.phase === 'queued' || value.phase === 'running')) {
      if (Date.now() > deadline) return { ...value, note: '操作仍在处理中，请核对操作记录，不要重复提交' }
      await new Promise<void>((resolve, reject) => { const timer = setTimeout(done, 500)
        function done() { signal.removeEventListener('abort', abort); resolve() }
        function abort() { clearTimeout(timer); signal.removeEventListener('abort', abort); reject(signal.reason) }
        signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) abort() })
      value = await this.request(origin, '/api/operations/status?id=' + encodeURIComponent(value.id), signal)
    }
    return value
  }
}
