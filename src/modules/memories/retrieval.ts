import type { MemoryRecord } from '@eden/api'

export function validUntil(memory: MemoryRecord): number | undefined {
  const metadata = memory.metadata
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata) || metadata.validUntil === undefined) return undefined
  const value = metadata.validUntil
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(parsed) ? parsed : 0
}
