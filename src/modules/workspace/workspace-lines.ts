import { z } from 'zod'
import { localFile } from './local-file-target.ts'
import type { WorkspaceService } from './workspace-service.ts'

export const lineRequest = z.object({
  path: z.string().min(1).max(4096),
  startLine: z.number().int().positive().optional(),
  endLine: z.number().int().positive().optional(),
}).strict()
export const batchRequest = z.object({ files: z.array(lineRequest).min(1).max(20) }).strict()
type Range = z.infer<typeof lineRequest>
type Item = { range: Range; index: number }
type Result = { path: string; error?: string; content?: string; startLine?: number; endLine?: number
  totalLines?: number; nextLine?: number | null; truncated?: boolean }
const budget = 128 * 1024
const snapshotLimit = 8 * 1024 * 1024

// Keep only requested starting offsets, even for millions of empty lines.
function lineIndex(text: string, items: Item[]) {
  const starts = new Map(items.map(({ range }) => [range.startLine ?? 1, 0] as [number, number]))
  let total = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code !== 10 && code !== 13) continue
    if (code === 13 && text.charCodeAt(i + 1) === 10) i++
    total++
    if (starts.has(total + 1)) starts.set(total + 1, i + 1)
  }
  if (text && !/[\r\n]$/.test(text)) total++
  return { text, starts, total }
}

function extract(item: Range, lines: ReturnType<typeof lineIndex>, bytes: number): Result {
  const start = item.startLine ?? 1
  const last = item.endLine ?? start + 199
  if (last < start || start > Math.max(1, lines.total)) return { path: item.path, error: 'invalid_line_range', totalLines: lines.total }
  const selected: string[] = []
  const newline = /\r\n|[\r\n]/g
  let offset = lines.starts.get(start) ?? 0
  for (let i = start; i <= Math.min(last, lines.total); i++) {
    newline.lastIndex = offset
    const end = newline.exec(lines.text)?.index ?? lines.text.length
    if (end - offset > bytes) break
    const line = lines.text.slice(offset, end)
    offset = newline.lastIndex
    bytes -= Buffer.byteLength(JSON.stringify(line)) + 2
    if (bytes < 0) break
    selected.push(line)
  }
  const end = start + selected.length - 1
  if (end < start && lines.total) return { path: item.path, error: 'line_exceeds_budget', startLine: start, truncated: true }
  return { path: item.path, startLine: start, endLine: end, totalLines: lines.total, content: selected.join('\n'),
    nextLine: end < lines.total ? end + 1 : null, truncated: end < Math.min(last, lines.total) }
}

function groupFiles(files: Range[], root: string, results: Result[]) {
  const groups = new Map<string, Item[]>()
  files.forEach((range, index) => {
    try {
      const filename = localFile(root, range.path)
      const items = groups.get(filename) ?? []
      items.push({ range, index })
      groups.set(filename, items)
    } catch (error) {
      results[index] = { path: range.path, error: (error as NodeJS.ErrnoException).code ?? 'invalid_path' }
    }
  })
  return [...groups.entries()]
}

async function readGroup(workspace: WorkspaceService, scope: string, filename: string, items: Item[],
  results: Result[], bytes: number, signal: AbortSignal, commits: (() => void)[]) {
  try {
    let commit: (() => void) | undefined
    const page = await workspace.readForModel(scope, filename, 0, snapshotLimit, save => { commit = save })
    signal.throwIfAborted()
    if (page.binary || page.truncated) {
      for (const { index, range } of items) results[index] = { path: range.path, error: page.binary ? 'binary' : 'use_byte_paging' }
      return
    }
    const lines = lineIndex(page.content, items)
    for (const { index, range } of items) results[index] = extract(range, lines, bytes)
    if (commit && items.some(({ index }) => !results[index]?.error)) commits.push(commit)
  } catch (error) {
    signal.throwIfAborted()
    for (const { index, range } of items) results[index] = { path: range.path, error: (error as NodeJS.ErrnoException).code ?? 'read_failed' }
  }
}

export async function readRanges(workspace: WorkspaceService, scope: string, files: Range[], signal: AbortSignal) {
  signal.throwIfAborted()
  const snapshot = workspace.snapshot()
  const results: Result[] = []
  const commits: (() => void)[] = []
  const queue = groupFiles(files, snapshot.root, results)
  const bytes = Math.floor((budget - Buffer.byteLength(JSON.stringify(files)) - 256 * files.length) / files.length)
  if (bytes <= 0) throw new Error('File paths exceed output budget')
  const worker = async () => {
    while (queue.length) {
      signal.throwIfAborted()
      workspace.assertSnapshot(snapshot)
      const [filename, items] = queue.shift()!
      await readGroup(workspace, scope, filename, items, results, bytes, signal, commits)
    }
  }
  const settled = await Promise.allSettled(Array.from({ length: Math.min(queue.length, 6) }, worker))
  for (const result of settled) if (result.status === 'rejected') throw result.reason
  signal.throwIfAborted()
  workspace.assertSnapshot(snapshot)
  if (Buffer.byteLength(JSON.stringify({ files: results })) > budget) throw new Error('Read output exceeds budget')
  for (const commit of commits) commit()
  return results
}
