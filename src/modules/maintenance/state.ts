import { existsSync, readFileSync, lstatSync, mkdirSync, openSync, writeSync, fsyncSync, closeSync, renameSync } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'

export const markerSchema = z.object({ schemaVersion: z.literal(1), root: z.string(), manifestHash: z.string().regex(/^[a-f0-9]{64}$/), version: z.string().regex(/^\d+\.\d+\.\d+$/), nonce: z.string().regex(/^[a-f0-9]{64}$/) }).strict()
export type MaintenanceMarker = z.infer<typeof markerSchema>
export function markerPath(root: string) { return path.join(root, '.run', 'update', 'maintenance.json') }
const journalCache = new Map<string, { until: number; pending: boolean }>()
function pendingJournal(root: string, fresh = false): boolean {
  const cached = journalCache.get(root)
  if (!fresh && cached && cached.until > Date.now()) return cached.pending
  const file = path.join(root, '.run', 'update', 'journal.json')
  let pending = false
  try {
    if (existsSync(file)) { assertLocalPath(file); const journal = JSON.parse(readFileSync(file, 'utf8'))
      pending = !['complete', 'restored', 'committed', 'start_failed', 'restoring_services'].includes(journal.phase) }
  } catch { pending = true }
  journalCache.set(root, { until: Date.now() + 100, pending }); return pending
}
export function maintenanceActive(root?: string): boolean { return Boolean(root && (existsSync(markerPath(root)) || pendingJournal(root))) }
export function assertLocalPath(file: string): void {
  for (let current = file; current !== path.dirname(current); current = path.dirname(current)) {
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) throw new Error('维护路径不得重定向')
  }
}
export function readMaintenance(root?: string): MaintenanceMarker | undefined {
  if (!root) return undefined
  if (!existsSync(markerPath(root))) {
    if (pendingJournal(root, true)) throw new Error('安装事务未完成且维护标记缺失，请在配置管理器中恢复升级')
    return undefined
  }
  const file = markerPath(root)
  assertLocalPath(file)
  const marker = markerSchema.parse(JSON.parse(readFileSync(file, 'utf8')))
  if (path.resolve(marker.root).toLowerCase() !== path.resolve(root).toLowerCase()) throw new Error('维护标记不属于当前安装')
  return marker
}
export function writeMaintenance(root: string, input: unknown): MaintenanceMarker {
  const marker = markerSchema.parse(input)
  if (path.resolve(marker.root).toLowerCase() !== path.resolve(root).toLowerCase()) throw new Error('维护标记不属于当前安装')
  const file = markerPath(root), temporary = file + '.pending'
  assertLocalPath(file); assertLocalPath(temporary)
  if (existsSync(file)) {
    const current = readMaintenance(root)!
    if (current.nonce !== marker.nonce || current.manifestHash !== marker.manifestHash) throw new Error('已有其他安装维护事务')
    return current
  }
  mkdirSync(path.dirname(file), { recursive: true })
  const handle = openSync(temporary, 'w', 0o600)
  try { writeSync(handle, JSON.stringify(marker)); fsyncSync(handle) } finally { closeSync(handle) }
  renameSync(temporary, file)
  return marker
}
