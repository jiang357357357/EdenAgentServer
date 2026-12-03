import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { serviceSignature } from '@eden/integrations'
import { QQ_FILE_MAX_JSON_BYTES, QQ_FILE_TRANSFER_TIMEOUT_MS, QQ_GROUP_TURN_MAX_JSON_BYTES } from '@eden/api'
import type { QqChannelBridge } from '../../modules/qq-channel/bridge.ts'
import { BodyError, readBlobBody } from './blob-body.ts'

const paths = ['/internal/channels/qq/turns', '/internal/channels/qq/status', '/internal/channels/qq/availability',
  '/internal/channels/qq/permissions', '/internal/channels/qq/permission-mode',
  '/internal/channels/qq/upload', '/internal/channels/qq/file', '/internal/channels/qq/stage',
  '/internal/channels/qq/group-history', '/internal/channels/qq/group-cancel']
export const qqChannelPaths: ReadonlySet<string> = new Set(paths)
function reply(response: ServerResponse, status: number, value: unknown) {
  if (!response.destroyed && !response.writableEnded)
    response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(value))
}

export class QqChannelHttp {
  private readonly tasks = new Map<Promise<void>, IncomingMessage>()
  private closed = false
  constructor(private readonly origin: 'mon' | 'local', private readonly bridge?: QqChannelBridge) {}

  handle(request: IncomingMessage, response: ServerResponse): boolean {
    if (!qqChannelPaths.has(request.url ?? '')) return false
    if (this.origin !== 'mon') { reply(response, 404, { error: 'Not found' }); return true }
    if (this.closed || !this.bridge) { reply(response, 503, { error: 'QQ service identity unavailable' }); return true }
    if (request.method !== 'POST' || request.headers.origin) { reply(response, 403, { error: 'Service requests only' }); return true }
    if (this.tasks.size >= 16) { reply(response, 429, { error: 'QQ request limit reached' }); return true }
    if (request.url === paths[5] && [...this.tasks.values()].filter(task => task.url === paths[5]).length >= 2) {
      reply(response, 429, { error: 'QQ file upload limit reached' }); return true
    }
    const task = this.dispatch(request, response).catch(error => {
      reply(response, error instanceof BodyError ? error.status : 400,
        { error: error instanceof Error ? error.message : 'QQ request could not be processed' })
    })
    this.tasks.set(task, request)
    void task.finally(() => this.tasks.delete(task))
    return true
  }

  async close(): Promise<void> {
    this.closed = true
    const closing = this.bridge?.close()
    for (const request of this.tasks.values()) request.destroy()
    await closing
    await Promise.all(this.tasks.keys())
  }

  private async dispatch(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const uploading = request.url === paths[5]
    const limit = uploading ? QQ_FILE_MAX_JSON_BYTES : [paths[0], paths[8]].includes(request.url) ? QQ_GROUP_TURN_MAX_JSON_BYTES : 65536
    const body = await readBlobBody(request, limit,
      uploading ? QQ_FILE_TRANSFER_TIMEOUT_MS : undefined)
    if (this.closed) { reply(response, 503, { error: 'Server is closing' }); return }
    if (!this.authorize(request, body)) { reply(response, 401, { error: 'Invalid service signature' }); return }
    const raw: unknown = JSON.parse(body.toString('utf8'))
    const value = request.url === paths[1] ? this.bridge!.status(raw)
      : request.url === paths[2] ? await this.bridge!.availability(raw)
      : request.url === paths[3] ? this.bridge!.resolvePermission(raw)
      : request.url === paths[4] ? this.bridge!.permissionMode(raw)
      : request.url === paths[5] ? await this.bridge!.upload(raw)
      : request.url === paths[6] ? await this.bridge!.file(raw)
      : request.url === paths[7] ? await this.bridge!.stage(raw)
      : request.url === paths[8] ? await this.bridge!.ingestGroupHistory(raw)
      : request.url === paths[9] ? await this.bridge!.cancelGroupInput(raw) : await this.bridge!.submit(raw)
    reply(response, 200, value)
  }

  private authorize(request: IncomingMessage, body: Buffer): boolean {
    const header = (key: string) => typeof request.headers[key] === 'string' ? request.headers[key] as string : ''
    const timestamp = header('x-mon-service-timestamp'), nonce = header('x-mon-service-nonce')
    const signature = header('x-mon-service-signature')
    if (header('x-mon-service-id') !== 'moncore' || header('x-mon-service-scope') !== 'qq:submit') return false
    if (!/^\d{1,12}$/.test(timestamp) || Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > 300) return false
    if (!nonce || nonce.length > 128 || !/^[0-9a-fA-F]{64}$/.test(signature)) return false
    const expected = serviceSignature(this.bridge!.identity.secret, 'moncore', 'qq:submit', timestamp, nonce, request.url!, body)
    if (!timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expected, 'hex'))) return false
    try { this.bridge!.consumeNonce(nonce); return true } catch { return false }
  }
}
