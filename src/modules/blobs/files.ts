import { constants } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { mkdir, lstat, open, link, unlink } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'

export function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

async function directory(dirname: string): Promise<void> {
  await mkdir(dirname, { recursive: true, mode: 0o700 })
  const stat = await lstat(dirname)
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe blob directory')
}

async function syncDirectory(dirname: string): Promise<void> {
  if (process.platform === 'win32') return
  const handle = await open(dirname, constants.O_RDONLY)
  try { await handle.sync() } finally { await handle.close() }
}

export class BlobFiles {
  constructor(private readonly root: string, private readonly maxBytes: number) {}

  private async filename(hash: string): Promise<string> {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('Invalid blob hash')
    await directory(this.root)
    await syncDirectory(path.dirname(this.root))
    const parent = path.join(this.root, hash.slice(0, 2))
    await directory(parent)
    await syncDirectory(this.root)
    return path.join(parent, hash)
  }

  async chunk(hash: string, size: number, offset: number, length: number) {
    if (size > this.maxBytes || offset < 0 || length < 0 || length > 1024 * 1024 || offset + length > size)
      throw new Error('Invalid attachment range')
    const filename = await this.filename(hash)
    const before = await lstat(filename)
    if (!before.isFile()) throw new Error('Unsafe blob file')
    const handle = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const info = await handle.stat()
      if (!info.isFile() || info.size !== size || info.ino !== before.ino) throw new Error('Blob changed')
      const buffer = Buffer.alloc(length)
      for (let n = 0; n < length;) {
        const { bytesRead } = await handle.read(buffer, n, length - n, offset + n)
        if (!bytesRead) throw new Error('Incomplete attachment')
        n += bytesRead
      }
      return buffer
    } finally { await handle.close() }
  }

  async snapshot(source: FileHandle, size: number, signal: AbortSignal) {
    if (size > this.maxBytes) throw new Error('Blob exceeds size limit')
    await directory(this.root)
    const temp = path.join(this.root, randomUUID() + '.tmp')
    const output = await open(temp, 'wx', 0o600)
    const digest = createHash('sha256')
    try {
      try {
        const buffer = Buffer.alloc(256 * 1024)
        for (let pos = 0; pos < size;) {
          signal.throwIfAborted()
          const { bytesRead } = await source.read(buffer, 0, Math.min(buffer.length, size - pos), pos)
          if (!bytesRead) throw new Error('附件读取不完整')
          const data = buffer.subarray(0, bytesRead)
          digest.update(data)
          await output.writeFile(data)
          pos += bytesRead
        }
        await output.sync()
      } finally { await output.close() }
      const hash = digest.digest('hex')
      await this.publishSnapshot(temp, hash, size)
      return hash
    } finally { await unlink(temp) }
  }

  private async publishSnapshot(temp: string, hash: string, size: number) {
    const filename = await this.filename(hash)
    try { await link(temp, filename) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const existing = createHash('sha256')
      for (let pos = 0; pos < size; pos += 1048576)
        existing.update(await this.chunk(hash, size, pos, Math.min(1048576, size - pos)))
      if (existing.digest('hex') !== hash) throw new Error('Blob content integrity failure')
    }
    await syncDirectory(path.dirname(filename))
  }

  async read(hash: string, expectedBytes: number): Promise<Buffer> {
    const filename = await this.filename(hash)
    const stat = await lstat(filename)
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Unsafe blob file')
    const handle = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const opened = await handle.stat()
      if (!opened.isFile() || opened.size !== expectedBytes || opened.size > this.maxBytes) throw new Error('Blob size integrity failure')
      const bytes = Buffer.alloc(expectedBytes + 1)
      let offset = 0
      while (offset < bytes.length) {
        const result = await handle.read(bytes, offset, bytes.length - offset, offset)
        if (!result.bytesRead) break
        offset += result.bytesRead
      }
      const content = bytes.subarray(0, offset)
      if (offset !== expectedBytes || digest(content) !== hash) throw new Error('Blob content integrity failure')
      return content
    } finally { await handle.close() }
  }

  async put(hash: string, bytes: Buffer): Promise<void> {
    const filename = await this.filename(hash)
    const temporary = `${filename}.${randomUUID()}.tmp`
    const handle = await open(temporary, 'wx', 0o600)
    try {
      try { await handle.writeFile(bytes); await handle.sync() } finally { await handle.close() }
      try { await link(temporary, filename) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        await this.read(hash, bytes.length)
      }
      await syncDirectory(path.dirname(filename))
    } finally { await unlink(temporary) }
  }
}
