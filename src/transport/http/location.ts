import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { serviceSignature } from '@eden/integrations'
import type { ServerConfig } from '../../bootstrap/config.ts'
import { LocationService } from '../../modules/location/index.ts'
import { readBlobBody } from './blob-body.ts'

export const locationPath = '/internal/location/query'
export class LocationHttp {
  private readonly service: LocationService | undefined
  private readonly seen = new Map<string, number>()
  constructor(private readonly config: ServerConfig) {
    if (config.origin === 'mon' && config.locationRoot) this.service = new LocationService(config.locationRoot)
  }

  async handle(req: IncomingMessage, res: ServerResponse) {
    const reply = (status: number, data: unknown = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(data))
    }
    const secret = this.config.monIdentity?.secret
    if (!this.service || !secret) return reply(503)
    if (req.method !== 'POST' || req.headers.origin || req.url !== locationPath) return reply(403)
    const body = await readBlobBody(req, 16384, 5000)
    if (!this.authorize(req, secret, body)) return reply(401)
    try { reply(200, await this.service.query(JSON.parse(body.toString('utf8')))) }
    catch { reply(503) }
  }

  private authorize(req: IncomingMessage, secret: string, body: Buffer) {
    const header = (field: string) => String(req.headers['x-mon-service-' + field] ?? '')
    const timestamp = header('timestamp'), nonce = header('nonce'), signature = header('signature')
    if (header('id') !== 'moncore' || header('scope') !== 'location:read' || !/^\d{1,12}$/.test(timestamp)
      || !/^[a-f0-9]{32}$/.test(nonce) || !/^[a-f0-9]{64}$/.test(signature)) return false
    const expected = serviceSignature(secret, 'moncore', 'location:read', timestamp, nonce, locationPath, body)
    const now = Date.now() / 1000
    if (Math.abs(now - Number(timestamp)) > 60 || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return false
    for (const [key, expiry] of this.seen) if (expiry < now) this.seen.delete(key)
    if (this.seen.has(nonce) || this.seen.size >= 8192) return false
    this.seen.set(nonce, Number(timestamp) + 60)
    return true
  }
}
