import { constants, mkdirSync, lstatSync, openSync, closeSync, readSync, fstatSync, writeFileSync, fsyncSync, linkSync, unlinkSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { digest } from './files.ts'

/** Checkpoint commits are synchronous transactions; the same immutable Blob layout is used by async uploads. */
export class SynchronousBlobFiles {
  constructor(private readonly root: string, private readonly maximumBytes: number) {}
  private filename(hash: string) {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('Invalid blob hash')
    const parent = path.join(this.root, hash.slice(0, 2))
    for (const directory of [this.root, parent]) {
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      const stat = lstatSync(directory)
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe blob directory')
    }
    return path.join(parent, hash)
  }
  read(hash: string, length: number): Buffer {
    const filename = this.filename(hash), stat = lstatSync(filename)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== length || length > this.maximumBytes) throw new Error('Blob size integrity failure')
    const fd = openSync(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const opened = fstatSync(fd)
      if (!opened.isFile() || opened.size !== length) throw new Error('Blob size integrity failure')
      const bytes = Buffer.alloc(length + 1)
      let offset = 0
      while (offset < bytes.length) {
        const count = readSync(fd, bytes, offset, bytes.length - offset, offset)
        if (!count) break
        offset += count
      }
      const content = bytes.subarray(0, offset)
      if (offset !== length || digest(content) !== hash) throw new Error('Blob content integrity failure')
      return content
    } finally { closeSync(fd) }
  }
  put(hash: string, bytes: Buffer) {
    const filename = this.filename(hash), temporary = `${filename}.${randomUUID()}.tmp`
    const fd = openSync(temporary, 'wx', 0o600)
    try {
      try { writeFileSync(fd, bytes); fsyncSync(fd) } finally { closeSync(fd) }
      try { linkSync(temporary, filename) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        this.read(hash, bytes.length)
      }
      if (process.platform !== 'win32') {
        for (const directory of [path.dirname(filename), this.root, path.dirname(this.root)]) {
          const handle = openSync(directory, constants.O_RDONLY)
          try { fsyncSync(handle) } finally { closeSync(handle) }
        }
      }
    } finally { unlinkSync(temporary) }
  }
}
