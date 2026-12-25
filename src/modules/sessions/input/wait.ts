import { setTimeout as pause } from 'node:timers/promises'
import type { SessionBoundary } from '../contracts.ts'

// Register both waits in the same cancellation map used by active turns.
export async function waitForInput(sessionId: string, controllers: Map<string, AbortController>,
  boundary: SessionBoundary | undefined, waiting: Set<string>, delay: number) {
  if (!delay && !boundary) return true
  const controller = new AbortController()
  controllers.set(sessionId, controller)
  try {
    if (delay) {
      try { await pause(delay, undefined, { signal: controller.signal }) }
      catch (error) { if (!controller.signal.aborted) throw error; return false }
      return true
    }
    const ready = await boundary!.run(sessionId, controller.signal)
    if (!ready) waiting.add(sessionId)
    return ready
  } finally { controllers.delete(sessionId) }
}
