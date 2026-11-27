export class DeadlineExceeded extends Error {}

export function createDeadline(milliseconds: number, message: string, parent?: AbortSignal) {
  const controller = new AbortController()
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal
  const timer = setTimeout(() => controller.abort(new DeadlineExceeded(message)), milliseconds)
  timer.unref()
  return { signal, clear: () => clearTimeout(timer) }
}

export async function waitForSignal<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort!: () => void
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
  })
  try {
    const result = await Promise.race([cancelled, work])
    signal.throwIfAborted()
    return result
  } finally {
    signal.removeEventListener('abort', abort)
  }
}
