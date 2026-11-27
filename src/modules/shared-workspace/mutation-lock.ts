import path from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { acquireProcessLock } from '../../foundation/process-lock.ts'

/** Agent tool writes and the independent sync worker share this kernel lock. */
export async function sharedMutation<T>(dataRoot: string, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)])
  const accountRoot = path.resolve(dataRoot, '..', '..')
  const ownerRoot = path.basename(accountRoot) === 'accounts' ? path.dirname(accountRoot) : dataRoot
  let release: () => void
  for (;;) {
    deadline.throwIfAborted()
    try {
      release = acquireProcessLock(path.join(ownerRoot, 'shared-service', 'mutations'))
      break
    } catch (error) {
      if (!((error as Error).cause instanceof Error) || !/locked|busy/i.test(String((error as Error).cause))) throw error
      await setTimeout(50, undefined, { signal: deadline })
    }
  }
  try { signal.throwIfAborted(); return await work() }
  finally { release() }
}
