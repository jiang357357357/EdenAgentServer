import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { JsonValue } from '@eden/api'
import type { CredentialLease } from './contracts.ts'
import { logDiagnostic } from '../logging/index.ts'

export class CoreSharedWorkspaceClient {
  private readonly leases = new Set<CredentialLease>()

  constructor(private readonly root: string) {}

  attach(lease: CredentialLease) {
    const first = this.leases.size === 0
    this.leases.add(lease)
    if (first) void this.request('sharedWorkspace.status', {}).catch(error => {
      if (this.leases.has(lease)) logDiagnostic({ event: 'shared_workspace.core_unavailable', error: String(error) }, 'warn')
    })
    return () => { this.leases.delete(lease) }
  }

  async request(method: string, params: JsonValue, signal?: AbortSignal): Promise<JsonValue> {
    const lease = [...this.leases].at(-1)
    if (!lease) throw new Error('共享资料库需要已登录的伊甸园账号')
    const { coreBaseUrl, token } = await lease()
    if (!this.leases.has(lease)) throw new Error('伊甸园账号连接已关闭')
    const url = new URL('/api/devices/shared-workspace/' + method.slice('sharedWorkspace.'.length) + '/', coreBaseUrl)
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('共享资料库需要本机 Core')
    const args = params && typeof params === 'object' && !Array.isArray(params) ? { ...params } : {}
    delete args.sessionId
    const deadline = AbortSignal.timeout(135_000)
    const response = await fetch(url, { method: 'POST', redirect: 'error',
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      headers: { Authorization: `Token ${token}`, 'Content-Type': 'application/json', 'X-Eden-Shared-Desktop': this.desktopKey() },
      body: JSON.stringify(args),
    })
    const result = await response.json().catch(() => null)
    if (!response.ok) throw new Error(result?.detail || result?.error?.message || 'Core 共享资料库接口不可用')
    return result as JsonValue
  }

  private desktopKey() {
    const directory = path.join(this.root, 'Data', 'SharedWorkspace')
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const filename = path.join(directory, 'desktop.key')
    try { writeFileSync(filename, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    const key = readFileSync(filename, 'utf8').trim()
    if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('共享资料库桌面授权不可用')
    return key
  }
}
