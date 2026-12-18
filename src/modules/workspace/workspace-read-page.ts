import { open, type FileHandle } from 'node:fs/promises'
import { constants, type BigIntStats } from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { workspaceFile } from './workspace-path.ts'

type PageVersion = { scope: string; expected: string | undefined }
function pageRevision(stat: BigIntStats, filename: string, scope: string) {
  return createHash('sha256').update(JSON.stringify([scope, filename, ...[
    stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs,
  ].map(String)])).digest('hex')
}

async function assertPageRevision(file: FileHandle, root: string, requested: string, filename: string,
  scope: string, revision: string | undefined) {
  if (revision !== pageRevision(await file.stat({ bigint: true }), filename, scope) ||
    workspaceFile(root, requested) !== filename) throw new Error('文件已变化，请重新读取。')
}

function decodePage(available: Buffer, limit: number, offset: number, size: number, editorPreview: boolean) {
  let length = Math.min(limit, available.length)
  const maxTrim = editorPreview && offset + length === size ? 0 : 4
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: offset !== 0 })
  for (let trim = 0; trim <= maxTrim; trim++, length--) {
    try { return { content: decoder.decode(available.subarray(0, length)), length } }
    catch { if (length === 0) break }
  }
  throw new Error(editorPreview ? '当前文件无法作为 UTF-8 文本打开。' : 'File page is not valid UTF-8 text')
}

/** Byte offsets keep paging stable even when a file contains multibyte text. */
export async function readWorkspacePage(root: string, requested: string, offset: number, limit: number,
  remember?: (sha256: string) => void, version?: PageVersion) {
  const filename = workspaceFile(root, requested)
  const file = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const stat = await file.stat({ bigint: true })
    if (!stat.isFile()) throw new Error('Workspace path is not a regular file')
    const size = Number(stat.size)
    const revision = version && pageRevision(stat, filename, version.scope)
    if (version?.expected && revision !== version.expected) throw new Error('文件已变化，请重新读取。')
    if (!Number.isSafeInteger(size)) throw new Error('Workspace file exceeds supported byte offsets')
    if (offset > size) throw new Error('Read offset exceeds file size')
    const available = await pageBytes(file, size, offset, limit, remember)
    if (version) await assertPageRevision(file, root, requested, filename, version.scope, revision)
    const metadata = { name: path.basename(filename), path: filename, size, offset, offsetUnit: 'bytes', ...(revision ? { revision } : {}) }
    if (available.includes(0)) return { ...metadata, binary: true, truncated: size > offset, content: '', nextOffset: null }
    const { content, length } = decodePage(available, limit, offset, size, !!version)
    if (length === 0 && offset < size) throw new Error('Read offset cuts through a UTF-8 character or the file contains invalid text')
    const nextOffset = offset + length < size ? offset + length : null
    return { ...metadata, binary: false, truncated: nextOffset !== null, content, nextOffset }
  } finally { await file.close() }
}

async function pageBytes(file: FileHandle, size: number, offset: number, limit: number, remember?: (sha256: string) => void) {
  const capture = Boolean(remember) && size <= 1024 * 1024
  const buffer = Buffer.alloc(capture ? size : Math.min(size - offset, limit + 4))
  const read = await file.read(buffer, 0, buffer.length, capture ? 0 : offset)
  if (!capture) return buffer.subarray(0, read.bytesRead)
  if (read.bytesRead !== size) throw new Error('File changed while reading its snapshot; read it again')
  remember!(createHash('sha256').update(buffer).digest('hex'))
  return buffer.subarray(offset, Math.min(buffer.length, offset + limit + 4))
}
