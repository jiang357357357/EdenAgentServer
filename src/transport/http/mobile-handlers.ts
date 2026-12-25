import type { AccountRuntimes } from '../../bootstrap/account-runtimes.ts'
import { MobileCallSpeech } from './mobile-call.ts'
import { MobileControls } from './mobile-controls.ts'

// A phone can resume a call through either listener. Keep the same jobs and creation locks.
const instances = new WeakMap<AccountRuntimes, { voice:MobileCallSpeech; controls:MobileControls|undefined }>()

export function mobileHandlers(runtimes:AccountRuntimes) {
  const existing = instances.get(runtimes)
  if (existing) return existing
  const identity = runtimes.config.monIdentity
  const handlers = { voice:new MobileCallSpeech(), controls:identity ? new MobileControls(identity,runtimes.config.identityStore) : undefined }
  instances.set(runtimes,handlers)
  return handlers
}
