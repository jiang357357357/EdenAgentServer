import { join } from 'node:path'
import { acquireProcessLock } from '../../bootstrap/process-lock.ts'
import type { ServerConfig } from '../../bootstrap/config.ts'
import type { IdentityStore } from '../../modules/accounts/index.ts'
import { SharedWorkspaceWorker } from './shared-workspace-worker-runtime.ts'

/** Use the same exclusive lock as the worker launched by Django. */
export function coreShared(config:ServerConfig,store:IdentityStore) {
  if (!config.coreShared) return
  const root = config.monWorkspaceRoot
  if (!root) throw new Error('共享资料库缺少本机工作区')
  const release = acquireProcessLock(join(config.dataRoot,'shared-service'))
  try {
    const worker = new SharedWorkspaceWorker(store.source,root,config.dataRoot,store)
    return {root,worker,async close() {
      try { await worker.close() } finally { release() }
    }}
  } catch (error) { release(); throw error }
}
