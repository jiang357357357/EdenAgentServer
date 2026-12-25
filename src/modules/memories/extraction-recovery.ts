import { setImmediate } from 'node:timers/promises'
import type { MemoryExtractionRepository } from './extraction-repository.ts'

/** Reconcile abandoned claims before scanning the history. */
export async function recoverMemoryExtractions(jobs: Pick<MemoryExtractionRepository, 'recover' | 'completedInputs' | 'scheduleInput'>,
  signal: AbortSignal, pageSize = 50) {
  assertScanBounds(signal, pageSize)
  const interrupted = jobs.recover()
  return { interrupted, ...await scanCompletedMemoryInputs(jobs, signal, pageSize) }
}

function assertScanBounds(signal: AbortSignal, pageSize: number): void {
  signal.throwIfAborted()
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) throw new Error('Invalid extraction recovery page size')
}

/** The existing unique input-and-actor key keeps live scheduling and historical backfill idempotent. */
export async function scanCompletedMemoryInputs(jobs: Pick<MemoryExtractionRepository, 'completedInputs' | 'scheduleInput'> &
  Partial<Pick<MemoryExtractionRepository, 'recoverInput'>>,
  signal: AbortSignal, pageSize: number) {
  assertScanBounds(signal, pageSize)
  let cursor: string | null = '0'
  let inputs = 0
  let tasks = 0
  while (cursor !== null) {
    signal.throwIfAborted()
    let sliceStart = performance.now()
    const page = jobs.completedInputs(cursor, pageSize)
    for (const inputId of page.ids) {
      if (performance.now() - sliceStart >= 8) {
        await setImmediate(undefined, { signal })
        sliceStart = performance.now()
      }
      signal.throwIfAborted()
      tasks += jobs.recoverInput?.(inputId) ?? jobs.scheduleInput(inputId).length
      inputs++
    }
    cursor = page.nextCursor
    if (cursor !== null) await setImmediate(undefined, { signal })
  }
  return { inputs, tasks }
}
