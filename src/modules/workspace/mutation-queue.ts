import path from 'node:path'
import { createDeadline, DeadlineExceeded } from '../../foundation/deadline.ts'

export interface WorkspaceMutationTarget { path: string; kind: 'file' | 'directory' }
type Mutation = { target: WorkspaceMutationTarget | undefined; completed: Set<() => void> }

/** Only overlapping host mutations wait; external editors and arbitrary shell side effects remain outside this contract. */
export class WorkspaceMutationQueue {
  private readonly pending = new Set<Mutation>()

  async run<T>(signal: AbortSignal, work: () => Promise<T>, target?: WorkspaceMutationTarget): Promise<T> {
    signal.throwIfAborted()
    const previous = [...this.pending].filter(item => overlaps(item.target, target))
    const entry: Mutation = { target, completed: new Set() }
    this.pending.add(entry)
    try {
      await waitForPrevious(previous, signal)
      signal.throwIfAborted()
      return await work()
    } finally {
      this.pending.delete(entry)
      for (const completed of entry.completed) completed()
    }
  }
}

function overlaps(left?: WorkspaceMutationTarget, right?: WorkspaceMutationTarget): boolean {
  if (!left || !right) return true
  const normalize = (value: string) => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value)
  const first = normalize(left.path), second = normalize(right.path)
  if (first === second) return true
  const contains = (root: string, file: string) => {
    const relative = path.relative(root, file)
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
  }
  return (left.kind === 'directory' && contains(first, second)) || (right.kind === 'directory' && contains(second, first))
}

async function waitForPrevious(previous: Mutation[], signal: AbortSignal): Promise<void> {
  if (previous.length === 0) return
  const deadline = createDeadline(30_000, '等待之前的工作区写入超时，本次写入未开始', signal)
  await new Promise<void>((resolve, reject) => {
    let remaining = previous.length
    const cleanup = () => {
      deadline.clear()
      deadline.signal.removeEventListener('abort', abort)
      for (const item of previous) item.completed.delete(completed)
    }
    const completed = () => {
      if (--remaining !== 0) return
      cleanup()
      resolve()
    }
    const abort = () => {
      cleanup()
      const reason: unknown = deadline.signal.reason
      reject(reason instanceof DeadlineExceeded ? reason : new Error('Workspace operation cancelled while queued'))
    }
    for (const item of previous) item.completed.add(completed)
    deadline.signal.addEventListener('abort', abort, { once: true })
    if (deadline.signal.aborted) abort()
  })
}
