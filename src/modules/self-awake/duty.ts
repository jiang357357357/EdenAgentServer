import { MonClient, MonHttpError, MonServiceCredentials, type MonServiceIdentity } from '@eden/integrations'
import type { EdenDatabase } from '@eden/store'
import { serviceCredentials, accountKey, type IdentityStore } from '../accounts/index.ts'
import { assistantParticipant, NativeCatalog } from '../mon/index.ts'
import { wakeRoleFromAuthor, type WakeRoleIdentity } from './role-identity.ts'

/** Core is authoritative; an unreadable current assistant grants no role an autonomous wake. */
export class SelfAwakeDuty {
  private readonly lifetime = new AbortController()
  private readonly credentials: MonServiceCredentials
  private readonly account: string
  private pending: Promise<{ role: WakeRoleIdentity; token: string }> | undefined
  private selected: string | null | undefined
  private checkedAt = 0
  private resumeInputs?: () => void

  constructor(private readonly database: EdenDatabase, private readonly identity: MonServiceIdentity, private readonly store?:IdentityStore) {
    this.credentials = serviceCredentials(identity, this.lifetime.signal, store)
    this.account = accountKey(identity.coreBaseUrl, identity.userId)
  }

  scope(): string | null { return this.selected ?? null }
  close(): void { this.lifetime.abort() }
  onDutyReady(resumeInputs: () => void): void { this.resumeInputs = resumeInputs }

  async allowsInput(sessionId: string): Promise<boolean> {
    const scope = this.database.connection.prepare(`SELECT r.scope_key,r.session_id FROM self_awake_role_members m
      JOIN self_awake_role_scopes r ON r.scope_key=m.scope_key WHERE m.session_id=?`).get(sessionId)
    if (!scope) return true
    if (scope.session_id !== sessionId) return false
    try { return (await this.refresh()).role.key === scope.scope_key }
    catch { return false }
  }

  refresh(): Promise<{ role: WakeRoleIdentity; token: string }> {
    return this.pending ??= this.read().finally(() => { this.checkedAt = Date.now(); this.pending = undefined })
  }

  async scheduledRole() {
    try { return await this.refresh() }
    catch (error) {
      // Newly registered accounts have no assistant until one is created.
      if (this.store && error instanceof MonHttpError && error.status === 404 &&
        !this.store.readOnly(db=>db.prepare('SELECT 1 FROM characters_character WHERE creator_id=? LIMIT 1').get(this.identity.userId)))
        return null
      throw error
    }
  }

  async refreshForClaim(now: number): Promise<void> {
    const due = this.selected && this.database.connection.prepare(`SELECT 1 FROM jobs j
      JOIN self_awake_role_scopes r ON r.session_id=j.session_id
      WHERE r.scope_key=? AND j.kind='self_awake' AND j.state='queued' AND j.due_at<=? LIMIT 1`).get(this.selected, now)
    if (!due && now - this.checkedAt < 10_000) return
    try { await this.refresh() }
    catch { /* The scope is cleared on lookup failure; unrelated jobs can still dispatch. */ }
  }

  private async read() {
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(3000)])
    try {
      const token = await this.credentials.token(signal)
      const {userId,coreBaseUrl} = this.identity
      const client = this.store
        ? new NativeCatalog(this.store,{userId,coreBaseUrl,key:this.account},token,this.credentials)
        : new MonClient(coreBaseUrl,token,this.credentials)
      const author = assistantParticipant(await client.get('/api/agent/characters/current/', signal))
      const role = wakeRoleFromAuthor('mon', this.account, author)
      if (!role) throw new Error('当前值日生缺少可识别的角色')
      this.select(role.key)
      return { role, token: await this.credentials.token(signal) }
    } catch (error) {
      if (!this.lifetime.signal.aborted) this.select(null)
      throw error
    }
  }

  private select(scope: string | null): void {
    if (scope === this.selected) return
    this.database.connection.prepare(`UPDATE self_awake_session_schedules SET revision=MAX(revision+1,?)
      WHERE session_id IN (SELECT m.session_id FROM self_awake_role_members m
        JOIN self_awake_role_scopes r ON r.scope_key=m.scope_key
        WHERE r.account_key=? AND (?=1 OR r.scope_key IN (?,?)))`)
      .run(Date.now(), this.account, Number(this.selected === undefined), this.selected ?? null, scope)
    this.selected = scope
    if (scope) this.resumeInputs?.()
  }
}
