import path from 'node:path'
import { constants } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { isWorkspaceBackupPath, workspaceFile } from './workspace-path.ts'
import type { WorkspaceService } from './workspace-service.ts'

// Linked content is untrusted. Resolve against the source conversation, never the host's cwd.
function localPath(input: string) {
  if (!input.trim() || /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(input) || /^[\\/]{2}/.test(input))
    throw new Error('链接不是有效的本地路径')
  const drive = /^[a-z]:[\\/]/i.test(input)
  if ((drive && process.platform !== 'win32') || input.slice(drive ? 2 : 0).includes(':'))
    throw new Error('不支持此文件路径')
  const parts = input.split(/[\\/]/)
  if (process.platform === 'win32' && parts.some(part =>
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:[ .]|$)/i.test(part) || (part !== '.' && part !== '..' && /[. ]$/.test(part))))
    throw new Error('不支持此文件路径')
  return input.replace(/[\\/]/g, path.sep)
}

const binaryExtension = /\.(?:zip|7z|rar|tar|tgz|gz|bz2|xz|zst|bin|exe|dll|msi|apk|dmg|iso|lnk|url|pdf|docx?|xlsx?|pptx?|png|jpe?g|gif|webp|bmp|ico|avif|mp[34]|mov|mkv|wav|ogg|flac|webm|wasm|woff2?|ttf)$/i

async function isBinary(filename: string) {
  if (binaryExtension.test(filename)) return true
  const file = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const info = await file.stat()
    if (!info.isFile()) throw new Error('仅支持普通文件或文件夹')
    const buffer = Buffer.alloc(8192)
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
    const sample = buffer.subarray(0, bytesRead)
    if (sample.includes(0)) return true
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(sample, { stream: info.size > bytesRead })
      return false
    } catch { return true }
  } finally { await file.close() }
}

function linkError(error: unknown) {
  if (error instanceof Error && error.message.includes('escapes the workspace')) return new Error('链接超出当前会话的工作区')
  if (error instanceof Error && error.message.includes('workspace changed')) return new Error('工作区已变更，请重新打开')
  const code = (error as NodeJS.ErrnoException)?.code
  if (code === 'ENOENT' || code === 'ENOTDIR') return new Error('找不到此文件或文件夹')
  return code ? new Error('无法访问此文件或文件夹') : error
}

export async function resolveWorkspaceLink(workspace: WorkspaceService, input: string) {
  const requested = localPath(input)
  if (workspace.info().status === 'unselected') throw new Error('请先为当前会话选择工作区')
  const snapshot = workspace.snapshot()
  const { root } = snapshot
  try {
    const filename = workspaceFile(root, requested)
    if (isWorkspaceBackupPath(path.relative(root, filename)) || isWorkspaceBackupPath(path.relative(root, path.resolve(root, requested))))
      throw new Error('恢复目录不参与工作区浏览')
    const info = await stat(filename)
    if (!info.isFile() && !info.isDirectory()) throw new Error('仅支持普通文件或文件夹')
    const binary = info.isFile() && await isBinary(filename)
    workspace.assertSnapshot(snapshot)
    if (workspaceFile(root, requested) !== filename) throw new Error('文件位置已变更，请重新打开')
    return { root, path: filename, name: path.basename(filename) || filename, binary,
      type: info.isDirectory() ? 'directory' : 'file', size: info.isFile() ? info.size : null }
  } catch (error) {
    throw linkError(error)
  }
}
