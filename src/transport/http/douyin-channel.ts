import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { serviceSignature } from '@eden/integrations'
import { DOUYIN_TURN_MAX_JSON_BYTES } from '@eden/api'
import type { DouyinChannelBridge } from '../../modules/douyin-channel/index.ts'
import { BodyError, readBlobBody } from './blob-body.ts'

export const douyinChannelPaths = new Set(['/internal/channels/douyin/turns', '/internal/channels/douyin/status',
  '/internal/channels/douyin/availability', '/internal/channels/douyin/interactions', '/internal/channels/douyin/respond', '/internal/channels/douyin/cancel'])
const reply = (response: ServerResponse, status: number, value: unknown) => {
  if (!response.destroyed && !response.writableEnded)
    response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(value))
}

export class DouyinChannelHttp {
  private readonly tasks = new Map<Promise<void>, IncomingMessage>()
  private closed = false
  constructor(private readonly origin: 'mon' | 'local', private readonly bridge?: DouyinChannelBridge) {}

  handle(request: IncomingMessage, response: ServerResponse): boolean {
    if (!douyinChannelPaths.has(request.url ?? '')) return false
    if (this.origin !== 'mon') { reply(response, 404, { error: 'Not found' }); return true }
    if (this.closed || !this.bridge) { reply(response, 503, { error: '抖音服务身份未配置' }); return true }
    if (request.method !== 'POST' || request.headers.origin) { reply(response, 403, { error: 'Service requests only' }); return true }
    if (this.tasks.size >= 16) { reply(response, 429, { error: '抖音请求队列已满' }); return true }
    const task = this.dispatch(request, response).catch(error => reply(response, error instanceof BodyError ? error.status : 400,
      { error: error instanceof Error ? error.message : '抖音请求未完成',
        ...(error instanceof Error && 'code' in error && error.code === 'video_model_unavailable' ? { code: 'video_model_unavailable' }
          : error instanceof Error && error.message === '当前助手主模型未启用多模态，请在模型设置中选择支持图片的模型' ? { code: 'image_model_unavailable' }
          : request.url!.endsWith('/respond') ? { code: 'interaction_rejected' } : {}) }))
    this.tasks.set(task, request)
    void task.finally(() => this.tasks.delete(task))
    return true
  }

  private async dispatch(request: IncomingMessage, response: ServerResponse) {
    const body = await readBlobBody(request, request.url!.endsWith('/turns') ? DOUYIN_TURN_MAX_JSON_BYTES : 65536)
    if (this.closed) return reply(response, 503, { error: 'Server is closing' })
    if (!this.authorize(request, body)) return reply(response, 401, { error: 'Invalid service signature' })
    const input: unknown = JSON.parse(body.toString('utf8'))
    const value = request.url!.endsWith('/availability') ? await this.bridge!.availability(input)
      : request.url!.endsWith('/interactions') ? this.bridge!.pending(input)
      : request.url!.endsWith('/respond') ? this.bridge!.respond(input)
      : request.url!.endsWith('/cancel') ? await this.bridge!.cancel(input)
      : request.url!.endsWith('/status') ? this.bridge!.status(input) : await this.bridge!.submit(input)
    reply(response, 200, value)
  }

  private authorize(request: IncomingMessage, body: Buffer) {
    const header = (key: string) => typeof request.headers[key] === 'string' ? request.headers[key] as string : ''
    const timestamp = header('x-mon-service-timestamp'), nonce = header('x-mon-service-nonce')
    const signature = header('x-mon-service-signature')
    if (header('x-mon-service-id') !== 'douyinbot' || header('x-mon-service-scope') !== 'douyin:submit'
      || !/^\d{1,12}$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300
      || !nonce || nonce.length > 128 || !/^[0-9a-fA-F]{64}$/.test(signature)) return false
    const expected = serviceSignature(this.bridge!.identity.secret, 'douyinbot', 'douyin:submit', timestamp, nonce, request.url!, body)
    if (!timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expected, 'hex'))) return false
    try { this.bridge!.consumeNonce(nonce); return true } catch { return false }
  }

  async close() {
    this.closed = true
    for (const request of this.tasks.values()) request.destroy()
    await this.bridge?.close()
    await Promise.allSettled(this.tasks.keys())
  }
}
