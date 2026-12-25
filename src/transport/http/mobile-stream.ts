import { once } from 'node:events'
import type { ServerResponse } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import { activeMobileSession, streamConversation, type MobileRuntime } from './mobile-sessions.ts'

type Cursor = Parameters<typeof streamConversation>[2]

async function frame(res: ServerResponse, value: unknown, signal: AbortSignal) {
  if (!res.write('data: ' + JSON.stringify(value) + '\n\n')) await once(res, 'drain', { signal })
}

async function poll(res: ServerResponse, runtime: MobileRuntime, id: string, cursor: Cursor,
  paired: () => boolean, signal: AbortSignal) {
  let after = cursor.after
  while (!signal.aborted) {
    if (!paired()) return frame(res, { error_status: 401 }, signal)
    const session = activeMobileSession(runtime.services.sessions.repository, id)
    const result = session && streamConversation(runtime, id, { ...cursor, after })
    if (!result) return frame(res, { error_status: 404 }, signal)
    const done = !result.has_more && !['queued','running'].includes(result.state)
    await frame(res, { ...result, done }, signal)
    if (done) return
    // Yield between batches even while catching up, so revocations and disconnects can run.
    await sleep(result.has_more && after !== result.after ? 0 : 350, undefined, { signal })
    after = result.after
  }
}

const streams = new WeakMap<MobileRuntime,number>()

export async function streamMobileReply(res: ServerResponse, runtime: MobileRuntime, id: string,
  cursor: Cursor, paired: () => boolean) {
  if (res.destroyed) return
  const count = streams.get(runtime) ?? 0
  if (count >= 4) { res.writeHead(429).end(); return }
  streams.set(runtime, count + 1)
  const controller = new AbortController()
  const stop = () => controller.abort()
  const timeout = setTimeout(stop, 18_000)
  res.once('close', stop)
  try {
    res.writeHead(200, { 'Content-Type':'text/event-stream', 'X-Accel-Buffering':'no' })
    res.write(': connected\n\n')
    await poll(res, runtime, id, cursor, paired, controller.signal)
  } catch (error) {
    if (!controller.signal.aborted) {
      const missing = error instanceof Error && ['Session not found','会话不存在或不属于当前账号'].includes(error.message)
      res.write('data: ' + JSON.stringify({error_status: missing ? 404 : 503}) + '\n\n')
    }
  } finally {
    streams.set(runtime, streams.get(runtime)! - 1)
    clearTimeout(timeout)
    res.off('close', stop)
    res.end()
  }
}
