import { constants, type Stats } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import path from 'node:path'
import type { z } from 'zod'
import type { rpcMethods } from '@eden/api'
import { resolveSharedFile } from '@eden/shared-workspace'
import { workspaceFile } from '@eden/execution'
import type { SharedClient } from './contracts.ts'
import type { SharedWorkspaceService } from './service.ts'

type Request = z.output<typeof rpcMethods['sharedWorkspace.fileView']['params']>
const textLimit = 1024 * 1024
const imageLimit = 4 * textLimit
const binary = { kind: 'binary', content: '', truncated: false }

function assertIndexed(client: SharedClient, input: Request) {
  const status = client.status()
  if (!status.bound || status.spaceId !== input.spaceId || status.root !== input.expectedWorkspacePath)
    throw new Error('共享资料库已切换，请刷新目录')
  if (!client.files().some(file => !file.deleted && file.fileId === input.fileId && file.path === input.relativePath))
    throw new Error('该文件已移除或改名，请刷新共享目录')
}

function decodePreview(buffer: Buffer, size: number, imageExtension: string) {
  if (imageExtension) {
    const mime = imageExtension === 'jpg' ? 'jpeg' : imageExtension
    return { kind: 'image', content: 'data:image/' + mime + ';base64,' + buffer.toString('base64'), truncated: false }
  }
  if (buffer.includes(0)) return binary
  const truncated = buffer.length < size
  try {
    const content = new TextDecoder('utf-8', { fatal: true }).decode(buffer, { stream: truncated })
    return { kind: 'text', content, truncated }
  } catch { return binary }
}

function assertSameFile(before: Stats, after: Stats) {
  if (!after.isFile() || after.nlink !== 1 || before.ino !== after.ino || before.dev !== after.dev ||
    before.size !== after.size || before.ctimeMs !== after.ctimeMs || before.mtimeMs !== after.mtimeMs)
    throw new Error('共享文件已改变，请重试')
}

async function readPreview(filename: string, initial: Stats) {
  const ext = path.extname(filename).slice(1).toLowerCase()
  const image = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'avif'].includes(ext)
  if (image && initial.size > imageLimit) return { ...binary, truncated: true }
  const handle = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const before = await handle.stat()
    assertSameFile(initial, before)
    const buffer = Buffer.alloc(Math.min(before.size, image ? imageLimit : textLimit))
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
      if (!bytesRead) throw new Error('共享文件已改变，请重试')
      offset += bytesRead
    }
    assertSameFile(before, await handle.stat())
    return decodePreview(buffer, before.size, image ? ext : '')
  } finally { await handle.close() }
}

// Never resolve an indexed library entry through the conversation's project or a caller-supplied root.
export async function sharedFileView(service: SharedWorkspaceService, input: Request) {
  const directory = service.directory(input.sessionId)
  const root = directory.path
  if (directory.status !== 'ready' || root !== input.expectedWorkspacePath || directory.revision !== input.directoryRevision)
    throw new Error('共享目录已变更，请刷新目录')
  const folder = service.forSession(input.sessionId)
  try {
    const result = await folder.perform(root, async client => {
      assertIndexed(client, input)
      const filename = await resolveSharedFile(root, input.relativePath)
      if (workspaceFile(root, input.relativePath) !== filename) throw new Error('共享文件已重定向')
      const info = await lstat(filename)
      if (!info.isFile() || info.nlink !== 1) throw new Error('仅支持资料库内的普通文件')
      const preview = input.preview ? await readPreview(filename, info) : { kind: 'location', content: '', truncated: false }
      if (await resolveSharedFile(root, input.relativePath) !== filename || workspaceFile(root, input.relativePath) !== filename)
        throw new Error('共享文件位置已改变，请重试')
      assertSameFile(info, await lstat(filename))
      assertIndexed(client, input)
      return { root, path: filename, size: info.size, ...preview }
    })
    service.assertDirectorySnapshot(directory, input.sessionId)
    return result
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('本机没有此文件，请同步后重试')
    throw error
  }
}
