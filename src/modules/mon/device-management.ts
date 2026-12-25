import { publicRelayProof } from './public-relay.ts'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { MonClient } from '@eden/integrations'
import { NativeCatalog } from './native-catalog.ts'
import type { SchemaRpcMethodMap } from '@eden/api'
import { currentAccount, MobilePairings, type IdentityStore } from '../accounts/index.ts'

const mobile = '/api/devices/mobile/'
const relay = mobile + 'relay-settings/'
const esp = '/api/devices/esp32/devices/'

async function proof(origin: string, challenge: string, signal?: AbortSignal) {
  const url = new URL(mobile + 'relay-proof/', origin)
  url.searchParams.set('challenge', challenge)
  const deadline = AbortSignal.timeout(6000)
  const response = await fetch(url, {
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
  })
  const reader = response.body?.getReader()
  if (!response.ok || !reader) throw new Error('手机接入验证不可用')
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.length
      if (size > 512) throw new Error('手机接入验证响应过大')
      chunks.push(part.value)
    }
  } finally {
    await reader.cancel()
  }
  const value = JSON.parse(Buffer.concat(chunks).toString()).proof
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new Error('手机接入验证失败')
  return Buffer.from(value, 'hex')
}

export class DeviceManagement {
  private readonly paired?: MobilePairings
  constructor(private readonly token: string, private readonly store?: IdentityStore) {
    if (store) this.paired = new MobilePairings(store, token)
  }

  private connection() {
    const account = currentAccount()
    if (!account) throw new Error('请先登录伊甸园')
    const client = this.store ? new NativeCatalog(this.store,account,this.token) : new MonClient(account.coreBaseUrl,this.token)
    return { client, base: account.coreBaseUrl }
  }

  hardware(signal?: AbortSignal) {
    return this.connection().client.getCollection(esp, signal)
  }
  claim(code: string, signal?: AbortSignal) {
    return this.connection().client.post(esp + 'claim/', { code }, signal)
  }
  create(input: SchemaRpcMethodMap['devices.hardware.create']['params'], signal?: AbortSignal) {
    return this.connection().client.post(esp, input, signal)
  }
  async unclaim(id: number, signal?: AbortSignal) {
    await this.connection().client.post(esp + id + '/unclaim/', {}, signal)
    return null
  }
  async phones(signal?: AbortSignal) {
    if (this.paired) return this.paired.list(signal)
    return this.connection().client.get(mobile, signal)
  }
  async revoke(id: string, signal?: AbortSignal) {
    if (this.paired) return this.paired.revoke(id,signal)
    return this.connection().client.delete(mobile + id + '/', signal)
  }
  relay(signal?: AbortSignal) {
    return this.connection().client.get(relay, signal)
  }
  configure(enabled: boolean, signal?: AbortSignal) {
    return this.connection().client.post(relay, { enabled }, signal)
  }

  private async verifiedRelay(origin: string, signal?: AbortSignal, custom = false) {
    const { client, base } = this.connection()
    if (!custom) {
      const state = await client.get(relay, signal)
      if (
        !state ||
        typeof state !== 'object' ||
        Array.isArray(state) ||
        state.phase !== 'ready' ||
        typeof state.origin !== 'string' ||
        state.origin !== origin ||
        !origin.startsWith('https://') ||
        new URL(origin).origin !== origin
      )
        throw new Error('请先启用并等待手机接入服务就绪')
    }
    const challenge = randomBytes(32).toString('base64url')
    const [local, cloud] = await Promise.all([
      proof(base, challenge, signal),
      custom ? publicRelayProof(origin, challenge, signal) : proof(origin, challenge, signal),
    ])
    if (!timingSafeEqual(local, cloud)) throw new Error('手机接入地址未连接到当前 Core')
    return client
  }

  async invite(origin: string, signal?: AbortSignal, custom = false) {
    const client = await this.verifiedRelay(origin, signal, custom)
    const issued = this.paired ? this.paired.invite(signal) : await client.post(mobile, {}, signal)
    if (!issued || typeof issued !== 'object' || Array.isArray(issued)) throw new Error('配对码生成失败')
    return { ...issued, server: origin }
  }
}
