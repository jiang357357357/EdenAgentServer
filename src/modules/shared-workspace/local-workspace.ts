import { workspaceRoot } from '@eden/execution'
import { WorkspaceMutationQueue, type WorkspaceService } from '../workspace/index.ts'
import { sharedMutation } from './mutation-lock.ts'
import path from 'node:path'

const mutations = new WorkspaceMutationQueue()

/** The shared service only works with explicitly selected local directories. */
export function sharedLocalWorkspace(dataRoot: string): Pick<WorkspaceService, 'info' | 'root' | 'mutate' | 'restorePinned'> {
  const pin = (root: string): ReturnType<WorkspaceService['restorePinned']> => {
    const check = () => {
      if (!root || workspaceRoot(root, []) !== root) throw new Error('共享目录不存在或已重定向')
      return root
    }
    return {
      info: () => ({ status: root ? 'ready' : 'unselected', kind: root ? 'external' : 'none',
        path: root, name: path.basename(root), defaultPath: null, error: null }),
      root: check,
      mutate: <T>(expected: string, signal: AbortSignal, work: () => Promise<T>) =>
        mutations.run(signal, () => {
          if (expected !== check()) throw new Error('共享目录已切换')
          return sharedMutation(dataRoot, signal, work)
        }, { path: root, kind: 'directory' }),
    }
  }
  return { ...pin(''), restorePinned: ({ root }) => { const result = pin(root); result.root(); return result } }
}
