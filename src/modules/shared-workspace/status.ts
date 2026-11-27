import type { SharedStatus } from './contracts.ts'
import type { SharedDirectorySnapshot } from './directory-selection.ts'
import type { SharedInstallation } from './discovery.ts'

export function sharedErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : '共享资料库操作失败'
}

export async function readSharedStatus(publication: SharedInstallation, state: {
  root: SharedStatus['root']
  error: SharedStatus['error']
  current: (() => Promise<SharedDirectorySnapshot>) | undefined
  folder(): Promise<SharedStatus>
  acceptsSpace(id: string): Promise<boolean>
}) {
  const publishing = { canPublish: !!publication.entry, publishReason: publication.reason }
  const empty: SharedStatus = { bound: false, spaceId: null, paused: false, state: 'unbound', pending: 0,
    conflicts: 0, lastSync: null, error: state.error, root: state.root }
  if (state.current) {
    try {
      const selected = await state.current()
      return { ...empty, ...publishing, available: selected.status === 'unselected', reason: selected.error }
    } catch (error) {
      return { ...empty, ...publishing, available: false, reason: sharedErrorMessage(error) }
    }
  }
  try {
    const status = await state.folder()
    if (status.spaceId && !await state.acceptsSpace(status.spaceId))
      return { ...empty, ...publishing, available: true, reason: null, error: '当前目录属于另一共享姿态，请选择独立的同步目录' }
    return { ...status, ...publishing, available: true, reason: null }
  } catch (error) {
    const reason = sharedErrorMessage(error)
    return { ...empty, ...publishing, error: reason, available: false, reason }
  }
}
