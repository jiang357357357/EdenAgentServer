import { MonClient, acquireMonServiceToken, type MonServiceIdentity } from '@eden/integrations'
import type { MonBindingService } from './model-binding.ts'

/** A native credential rejection must never fall back to another deployment. */
export async function channelDirectory(mon:MonBindingService,identity:MonServiceIdentity,signal:AbortSignal) {
  if (mon.nativeChannel) return mon.nativeChannel(identity,signal)
  const token=await acquireMonServiceToken(identity,signal)
  return {token,client:new MonClient(identity.coreBaseUrl,token)}
}
