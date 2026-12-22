import { constants } from 'node:fs'
import { open, realpath, type FileHandle } from 'node:fs/promises'
import path from 'node:path'

export async function readWorkspaceBinaryFile(root: string, requested: string, maximumBytes: number): Promise<Buffer> {
  return withWorkspaceFile(root, requested, maximumBytes, async (handle, size) => {
    const bytes = await handle.readFile()
    if (bytes.length !== size || bytes.length > maximumBytes) throw new Error('文件在读取期间发生变化')
    return bytes
  })
}

export async function withWorkspaceFile<T>(root: string, requested: string, maximumBytes: number,
  read: (handle: FileHandle, size: number) => Promise<T>): Promise<T> {
  if (path.isAbsolute(requested)) throw new Error('文件路径必须相对于当前工作目录')
  const target = path.resolve(root, requested)
  if (target === root || !target.startsWith(root + path.sep) || await realpath(target) !== target) throw new Error('文件不在当前工作目录或包含符号链接')
  const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    if (process.platform === 'linux' && !(await realpath(`/proc/self/fd/${handle.fd}`)).startsWith(root + path.sep)) throw new Error('文件离开了工作目录')
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size > maximumBytes) throw new Error('文件不是普通文件或超过发送大小上限')
    const result = await read(handle, stat.size)
    const after = await handle.stat()
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) throw new Error('文件在读取期间发生变化')
    return result
  } finally { await handle.close() }
}
