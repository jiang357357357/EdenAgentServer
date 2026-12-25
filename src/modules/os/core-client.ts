import { serviceCredentials } from '../accounts/index.ts'
import type { MonServiceIdentity } from '@eden/integrations'
import type { State } from './contracts.ts'
import { nativeReminderRequest } from './identity-reminders.ts'
import type { IdentityStore } from '../accounts/index.ts'
import { mailRequest } from '../external-mail/index.ts'

async function localRequest(store:IdentityStore, token:string, owner:string, method:string, pathname:string, payload:unknown) {
  if ((method === 'GET' && pathname === '/api/agent/external-email/status/') ||
    (method === 'POST' && pathname === '/api/agent/external-email/send/')) {
    const result = await mailRequest(store,token,method,pathname,payload,undefined,owner)
    if (result.status === 401) return null
    if (result.status >= 400) throw new Error('邮件操作失败，状态码 ' + result.status)
    return result.data as State
  }
  const result = method === 'POST' ? nativeReminderRequest(store,token,owner,pathname,payload) : undefined
  if (result === undefined) throw new Error('不支持的本地业务操作')
  return result
}

/** Use Agent's verified service lease; do not create a second account identity. */
export class OsCoreClient {
  private readonly credentials: ReturnType<typeof serviceCredentials> | undefined
  private readonly abort = new AbortController()
  constructor(private readonly identity: MonServiceIdentity | undefined, private readonly store?: IdentityStore) {
    this.credentials = identity ? serviceCredentials(identity,this.abort.signal,store) : undefined
  }
  async request(method: string, pathname: string, payload?: unknown): Promise<State> {
    if (!this.identity || !this.credentials) throw new Error('请先在配置工具中绑定后台服务账号')
    let rejected: string | undefined
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.credentials.token(this.abort.signal,rejected)
      if (this.store) {
        this.abort.signal.throwIfAborted()
        const result = await localRequest(this.store,token,this.identity.userId,method,pathname,payload)
        if (result === null) { rejected = token; continue }
        return result
      }
      const response = await fetch(`${this.identity.coreBaseUrl.replace(/\/$/, '')}${pathname}`, { method, redirect: 'error',
        signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(30000)]),
        headers: { Authorization: `Token ${token}`, 'content-type': 'application/json', Accept: 'application/json' },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) })
      if (response.status === 401 && attempt === 0) { await response.body?.cancel(); rejected = token; continue }
      if (!response.ok) { await response.body?.cancel(); throw new Error(`Core ${pathname} 返回 HTTP ${response.status}`) }
      return await response.json() as State
    }
    throw new Error('Core 服务账号认证失败')
  }
  close() { this.abort.abort() }
}
