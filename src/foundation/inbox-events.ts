import type { EdenDatabase } from '@eden/store'

// Content stays behind authenticated RPC. Coalesce invalidations until after the transaction.
const listeners = new WeakMap<EdenDatabase, Set<() => void>>()
const pending = new WeakSet<EdenDatabase>()
export function observeInbox(db: EdenDatabase, listener: () => void) {
  const group = listeners.get(db) ?? new Set<() => void>()
  listeners.set(db, group)
  group.add(listener)
  return () => group.delete(listener)
}
export function invalidateInbox(db: EdenDatabase) {
  if (pending.has(db)) return
  pending.add(db)
  queueMicrotask(() => {
    pending.delete(db)
    for (const listener of listeners.get(db) ?? []) listener()
  })
}
