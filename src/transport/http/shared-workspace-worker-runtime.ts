import { createHash } from 'node:crypto'
import path from 'node:path'
import { AccountAuthentication } from '../../modules/accounts/authentication.ts'
import type { IdentityStore } from '../../modules/accounts/index.ts'
import type { Account } from '../../modules/accounts/context.ts'
import { sharedWorkspaceRoutes } from '../rpc/shared-workspace.routes.ts'
import { discoverSharedWorkspace } from '../../modules/shared-workspace/discovery.ts'
import { sharedLocalWorkspace } from '../../modules/shared-workspace/local-workspace.ts'
import { SharedWorkspaceService } from '../../modules/shared-workspace/service.ts'

/** Credentials stay in memory; one worker owns each account's existing state. */
export class SharedWorkspaceWorker {
  private readonly accounts = new Map<string, ReturnType<SharedWorkspaceWorker['open']>>()
  private readonly retiring = new Map<string, Promise<void>>()
  private readonly auth: AccountAuthentication
  private readonly timer: ReturnType<typeof setInterval>
  private expiring = false
  private closed = false

  constructor(coreBaseUrl: string, private readonly root: string, private readonly dataRoot: string, store?:IdentityStore) {
    this.auth = new AccountAuthentication(coreBaseUrl, store)
    this.timer = setInterval(() => {
      if (this.expiring || this.closed) return
      this.expiring = true
      void this.expireAccounts().finally(() => { this.expiring = false })
    }, 30_000)
    this.timer.unref()
  }

  async forToken(token: string) {
    const account = await this.auth.verify(token)
    await this.retiring.get(account.key)
    if (this.closed) throw new Error('共享资料库进程正在停止')
    let state = this.accounts.get(account.key)
    if (!state) {
      state = this.open(account)
      this.accounts.set(account.key, state)
    }
    if (!state.credentials.has(token)) {
      const release = state.service.attach(async () => {
        const current = await this.auth.verify(token)
        return { accountKey: current.key, coreBaseUrl: current.coreBaseUrl, token }
      })
      state.credentials.set(token, release)
    }
    return state
  }

  async close() {
    this.closed = true
    clearInterval(this.timer)
    await Promise.all([...this.accounts.values()].map(state => state.service.close()))
    await Promise.allSettled(this.retiring.values())
    this.accounts.clear()
  }

  private open(account: Account) {
    const key = createHash('sha256').update(account.key).digest('hex')
    const dataRoot = path.join(this.dataRoot, 'accounts', key, 'storage')
    const service = new SharedWorkspaceService({
      account, dataRoot,
      workspace: sharedLocalWorkspace(dataRoot), discover: () => discoverSharedWorkspace([this.root], undefined, this.root),
    })
    return { service, credentials: new Map<string, () => void>(), routes: sharedWorkspaceRoutes(service) }
  }

  private async expireAccounts() {
    for (const [key, state] of this.accounts) {
      for (const [token, release] of state.credentials) {
        try { await this.auth.verify(token) }
        catch { state.credentials.delete(token); release() }
      }
      if (!state.credentials.size && this.accounts.get(key) === state) {
        this.accounts.delete(key)
        const closing = state.service.close().catch((error: unknown) => {
          process.stderr.write(`共享资料库账号停止失败：${String(error)}\n`)
        })
        this.retiring.set(key, closing)
        await closing
        this.retiring.delete(key)
      }
    }
  }
}
