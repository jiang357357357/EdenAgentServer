import { currentAccount, accountKey } from '../accounts/index.ts'
import { createHash } from 'node:crypto'
import { MonClient } from '@eden/integrations'
import type { EdenDatabase } from '@eden/store'

function base(value: string): string { return new URL(value.trim().replace(/\/+$/, '') + '/').href }
function scalar(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : undefined
}

function historicalSource(database:EdenDatabase,sessionId:string,active:string,saved:string) {
  if (active === saved) return saved
  const owner = currentAccount()
  if (owner && active === 'http://127.0.0.1:40092/' && saved === 'http://127.0.0.1:40011/' &&
      base(owner.coreBaseUrl) === active && owner.key === accountKey(saved,owner.userId) &&
      database.connection.prepare('SELECT 1 FROM session_owners WHERE session_id=? AND account_key=?').get(sessionId,owner.key))
    return saved
  throw new Error('Imported session belongs to a different Core endpoint')
}

/** Verify the old account before loading models or committing replacement credentials. */
export async function prepareLegacyIdentity(database: EdenDatabase, sessionId: string | undefined,
  coreBaseUrl: string, token: string, signal: AbortSignal,
  directory = () => new MonClient(coreBaseUrl, token)): Promise<() => void> {
  if (!sessionId) return () => { }
  const row = database.connection.prepare('SELECT * FROM legacy_core_identities WHERE session_id=?').get(sessionId)
  if (!row) return () => { }
  const normalized = historicalSource(database,sessionId,base(coreBaseUrl),base(String(row.core_base_url)))
  const principal = String(row.principal_key)
  if (principal.startsWith('user:')) {
    await verifyAccountPrincipal(directory(), signal, principal)
  } else if (principal.startsWith('credential:')) {
    const secret = token.trim().replace(/^(Token |Bearer )/, '').trim()
    const reference = `core:${createHash('sha256').update(normalized).update('\0').update(secret).digest('hex')}`
    if (reference !== row.credential_ref || principal !== `credential:${reference.slice(0, 16)}`) throw new Error('Historical credential-only identity requires its original credential or explicit account reconciliation')
  } else throw new Error('Unsupported historical Core principal identity')
  signal.throwIfAborted()
  return () => {
    if (!database.inTransaction) throw new Error('Core identity reconciliation requires the binding transaction')
    const updated = database.connection.prepare(`UPDATE legacy_core_identities SET state='rebound'
      WHERE session_id=? AND core_base_url=? AND principal_key=? AND credential_ref=? AND state=?`)
      .run(sessionId, row.core_base_url!, row.principal_key!, row.credential_ref!, row.state!)
    if (updated.changes !== 1) throw new Error('Historical Core identity changed during verification')
  }
}

async function verifyAccountPrincipal(client: MonClient, signal: AbortSignal, principal: string) {
  const raw = await client.get('/api/users/me/profile/', signal)
  const profile = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const user = profile.user && typeof profile.user === 'object' && !Array.isArray(profile.user) ? profile.user : {}
  const id = scalar(profile.id) ?? scalar(user.id) ?? scalar(profile.username)
  if (!id || `user:${id}` !== principal) throw new Error('Core credential does not match the imported session principal')
}
