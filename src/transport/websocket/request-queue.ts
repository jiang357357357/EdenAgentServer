import { rpcMethods, type JsonValue, type rpcRequestSchema } from '@eden/api'
import type { z } from 'zod'
import { createDeadline, DeadlineExceeded, waitForSignal } from '../../foundation/deadline.ts'
import { logDiagnostic } from '../../modules/logging/index.ts'
import { requestScheduling } from './session-channel.ts'

type Request = z.output<typeof rpcRequestSchema> & { id: string | number | null }
type Context = {
  signal: AbortSignal
  activity?: { requests: number } | undefined
  capacity: { active: number }
  send(value: unknown): void
  delivered(value: JsonValue): void
  failed(): void
}

const executionLimits = new Map<string, number>([
  ['voice.tts.synthesize', 180_000], // The synthesis service allows 60 s to queue and 120 s to run.
  ['voice.gsv.preview', 310_000],
  ['plugin.ui.call', 120_000],
  ['plugin.install', 120_000],
  ['plugin.test', 120_000],
  ['plugin.market.inspect', 120_000],
  ['plugin.market.source.refresh', 120_000],
  ['sharedWorkspace.sshProbe', 120_000],
  ['sharedWorkspace.sync', 120_000],
  ['skill.refresh', 35_000],
])

export class RpcRequestQueue {
  private pending = Promise.resolve()
  private count = 0
  private unfinishedSerial = false

  constructor(private readonly context: Context) {}

  enqueue(request: Request, initialized: boolean, execute: (signal: AbortSignal) => Promise<JsonValue | undefined>): void {
    const schedule = requestScheduling(request, initialized)
    if (this.count >= schedule.limit) {
      this.error(request, -32029, 'Request queue is full; request was not started')
      return
    }
    const queuedAt = performance.now()
    const deadline = createDeadline(30_000, 'RPC queue wait timed out', this.context.signal)
    this.count++
    const task = (schedule.independent ? Promise.resolve() : this.pending).then(async () => {
      if (deadline.signal.aborted) return
      deadline.clear()
      if (!schedule.independent && this.unfinishedSerial) {
        this.error(request, -32029, 'A previous request is still running; request was not started')
        return
      }
      if (this.context.capacity.active >= (schedule.limit === 72 ? 264 : 256)) {
        this.error(request, -32029, 'Server is busy; request was not started')
        return
      }
      await this.execute(request, execute, !schedule.independent, queuedAt)
    }).finally(() => {
      deadline.clear()
      this.count--
    })
    deadline.signal.addEventListener('abort', () => {
      if (deadline.signal.reason instanceof DeadlineExceeded)
        this.error(request, -32008, 'RPC queue wait timed out; request was not started')
    }, { once: true })
    if (!schedule.independent) this.pending = task
    void task.catch(() => this.context.failed())
  }

  private async execute(request: Request, execute: (signal: AbortSignal) => Promise<JsonValue | undefined>, serial: boolean, queuedAt: number) {
    const { activity, capacity, signal, send } = this.context
    const startedAt = performance.now()
    const deadline = createDeadline(executionLimits.get(request.method) ?? 30_000, 'RPC execution timed out', signal)
    const diagnostic = (event: string, level: 'info' | 'warn') => logDiagnostic({
      event, message: 'RPC 请求执行状态',
      method: request.method === 'initialize' || Object.hasOwn(rpcMethods, request.method) ? request.method : 'unknown',
      queueMs: Math.round(startedAt - queuedAt), executionMs: Math.round(performance.now() - startedAt), pendingCount: this.count,
    }, level)
    const slow = setTimeout(() => diagnostic('rpc.execution.slow', 'warn'), 5_000)
    slow.unref()
    capacity.active++
    if (activity) activity.requests++
    let settled = false, detached = false
    const work = Promise.resolve().then(() => execute(deadline.signal)).finally(() => {
      settled = true
      capacity.active--
      if (activity) activity.requests--
      if (serial && detached) this.unfinishedSerial = false
      if (detached) diagnostic('rpc.execution.settled_after_wait', 'info')
    })
    let response: JsonValue | undefined
    try {
      response = await waitForSignal(work, deadline.signal)
    } catch (error) {
      detached = !settled
      if (serial && detached) this.unfinishedSerial = true
      if (error instanceof DeadlineExceeded && !signal.aborted) {
        diagnostic('rpc.execution.timeout', 'warn')
        this.error(request, -32008, 'RPC execution timed out; outcome is unconfirmed. Check task or operation history before retrying.')
        if (request.method === 'initialize') this.context.failed()
      } else if (!signal.aborted) {
        this.error(request, -32001, error instanceof Error ? error.message : 'Account authentication failed')
      }
    } finally {
      clearTimeout(slow)
      deadline.clear()
    }
    if (response !== undefined) {
      send(response)
      this.context.delivered(response)
    }
  }

  private error(request: Request, code: number, message: string): void {
    this.context.send({ jsonrpc: '2.0', id: request.id, result: null, error: { code, message } })
  }
}
