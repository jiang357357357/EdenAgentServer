import { MonClient } from '@eden/integrations'
import type { IdentityStore } from './identity-store.ts'
import { accountKey, type Account } from './context.ts'

export class AccountAuthentication {
  constructor(readonly coreBaseUrl: string, private readonly store?: IdentityStore) {}
  acceptsHistory(source:string) {
    const active = new URL(this.coreBaseUrl).href, saved = new URL(source).href
    return active === saved || Boolean(this.store && active === 'http://127.0.0.1:40092/' && saved === 'http://127.0.0.1:40011/')
  }
  async verify(token: string, signal = AbortSignal.timeout(10000)): Promise<Account> {
    if (!token || token.length > 8192) throw new Error('请先登录 Core 账号')
    if (this.store) return this.store.verify(this.coreBaseUrl, token, signal)
    const raw = await new MonClient(this.coreBaseUrl, token).get('/api/users/me/profile/', signal)
    const profile = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    const nested = profile.user && typeof profile.user === 'object' && !Array.isArray(profile.user) ? profile.user : {}
    const id = profile.id ?? nested.id
    if (!((typeof id === 'string' && id.trim()) || (typeof id === 'number' && Number.isSafeInteger(id)))) throw new Error('Core 未返回有效账号身份')
    return { key: accountKey(this.coreBaseUrl, String(id)), userId: String(id), coreBaseUrl: this.coreBaseUrl }
  }
}
