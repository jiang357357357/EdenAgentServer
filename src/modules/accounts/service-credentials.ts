import { MonServiceCredentials, type MonServiceIdentity } from '@eden/integrations'
import { IdentitySession } from './identity-session.ts'
import type { IdentityStore } from './identity-store.ts'

export const agentPolicy = {
  client_id:'monagent-self-awake-service', client_type:'monagent_service', scope:'self_awake:user_context',
}

// Only the configured service identity may acquire a lease. Never use the caller's user ID.
export function serviceCredentials(identity:MonServiceIdentity, lifetime:AbortSignal, store?:IdentityStore) {
  if (!store) return new MonServiceCredentials(identity,lifetime)
  return new MonServiceCredentials(identity,lifetime,async (configured, signal) => {
    signal.throwIfAborted()
    const {userId,coreBaseUrl,secret} = configured
    if (!secret.trim() || new URL(store.source).href !== new URL(coreBaseUrl).href)
      throw new Error('后台服务账号来源不匹配')
    const lease = new IdentitySession(store).serviceLease(userId,agentPolicy.client_id,agentPolicy.client_type)
    if (!lease || String(lease.user_id) !== userId) throw new Error('后台服务账号不存在')
    return {token:lease.token, expiresAt:Date.parse(lease.expires_at)}
  })
}
