import { logDiagnostic } from '../logging/index.ts'
import { SessionIdleActions } from './idle-actions.ts'
import { SessionQueuedActions } from './queued-actions.ts'
import { UiPreferenceRepository } from "../ui-preferences/index.ts"
import { PromptModeRepository } from '../prompt-mode/index.ts'
import { createPromptModeSnapshot } from '../../model-prompts/prompt-mode.ts'
import { withAccount } from '../accounts/index.ts'
import { waitForInput } from './input/wait.ts'
import { randomUUID } from 'node:crypto'
import { toJson, QQ_FILE_MAX_INPUT_BYTES, DOUYIN_VIDEO_MAX_BYTES } from '@eden/api'
import type { JsonValue, AttachmentRef, AttachmentSnapshot } from '@eden/api'
import { createIsolatedRuntime as createRuntime, RuntimeCancellationError } from '@eden/runtime-pi'
import type { EdenRuntime, RuntimeModel, RuntimeTool } from '@eden/runtime-pi'
import type { AcceptedInput, SessionInput, SessionTurnExtension, SessionBoundary } from './contracts.ts'
import { SessionRepository } from './session-repository.ts'
import { InputRepository } from './input/input-repository.ts'
import { runtimeCallbacks } from './turn/runtime-callbacks.ts'
import { sessionPromptContent } from './turn/session-prompt.ts'
import { describeTools } from './turn/tool-catalog.ts'
import { channelTaskState } from './turn/channel-task-state.ts'
import { SignalRepository } from './input/signal-repository.ts'
import { injectInputSignal, type InputSignalTarget } from './input/inject-signal.ts'
import { modelDescriptor, assertModelSnapshot } from './turn/model-snapshot.ts'
import { inputAttachments, AttachmentRepository, attachmentSessionContext, type AttachmentService } from '../attachments/index.ts'
import { InputAdmissions } from './input/admissions.ts'
import { InputResubmissionRepository } from './input/resubmission-repository.ts'
import type { MemoryRecall } from '../memories/index.ts'
import { SessionTitleService } from './session-title-service.ts'
import { isCompanionInput, isStandaloneSelfAwakeTurn, runtimeStopReason, transientTurnInput, turnRecallQuery } from './turn/single-turn-context.ts'
import { SessionFaults, sessionFailureReason, userCancelledExecution, explicitlyCancelledExecution } from './session-faults.ts'
import { recoverSessionStorage } from './session-storage-recovery.ts'
import { sharedGroupRuntime, copySharedInput, assertQqGroupRoom } from '../qq-channel/index.ts'
import { waitForSignal } from '../../foundation/deadline.ts'
import { turnInputMetadata, type TurnInputContext } from '../../foundation/turn-input-context.ts'

export class SessionService {
  private readonly inputs: InputRepository
  private readonly signals: SignalRepository
  private readonly turns = new Map<string, string>()
  private readonly tasks = new Map<string, Promise<void>>()
  private readonly runtimes = new Map<string, EdenRuntime>()
  private readonly controllers = new Map<string, AbortController>()
  private readonly stopping = new Set<string>()
  private readonly cancellations = new Map<string, Promise<boolean>>()
  private readonly editing = new Set<string>()
  private readonly idleActions = new SessionIdleActions()
  private readonly queuedActions = new SessionQueuedActions()
  private readonly boundaryWaiting = new Set<string>()
  private descendantStop: ((sessionId: string) => Promise<void>) | undefined
  private endCleanup: ((sessionId: string) => Promise<void>) | undefined
  private closed = false
  private admission: () => boolean = () => true
  setAdmissionGuard(admission: () => boolean): void { this.admission = admission }
  private selfAwakeInputGuard?: (sessionId: string) => Promise<boolean>
  setSelfAwakeInputGuard(guard: (sessionId: string) => Promise<boolean>): void { this.selfAwakeInputGuard = guard }
  private readonly faults: SessionFaults
  private readonly admissions = new InputAdmissions()
  private readonly titles: SessionTitleService

  constructor(readonly repository: SessionRepository, private readonly model: RuntimeModel | ((sessionId: string) => RuntimeModel | undefined) | undefined,
    private readonly tools: (sessionId: string, turnId: string) => RuntimeTool[] = () => [],
    private readonly participantsChanged: (sessionId: string) => void = () => { },
    private readonly extension?: SessionTurnExtension, private readonly boundary?: SessionBoundary,
    private readonly attachments?: AttachmentService, private readonly memoryRecall?: MemoryRecall) {
    this.inputs = new InputRepository(repository.database, repository.events)
    this.signals = new SignalRepository(repository.database, repository.events)
    this.faults = new SessionFaults((sessionId, reason) => recoverSessionStorage(repository, this.inputs, this.signals, sessionId, reason,
      () => this.extension?.validateCheckpoints?.(sessionId)))
    this.titles = new SessionTitleService(repository, sessionId => this.resolveModel(sessionId))
    this.signals.interrupt()
    for (const sessionId of this.inputs.interruptedSessions()) {
      if (!this.repository.database.connection.prepare('SELECT 1 FROM qq_shared_rooms WHERE session_id=?').get(sessionId)) this.stopping.add(sessionId)
    }
    this.inputs.recoverInterrupted()
  }

  resumePending(): void {
    if (this.closed || !this.admission()) return
    for (const sessionId of new Set([...this.inputs.pendingSessions(), ...this.boundary?.pendingSessions() ?? []])) {
      if (this.stopping.has(sessionId) || this.faults.has(sessionId) || !this.repository.ownership.visible(sessionId)) continue
      const participants = this.repository.read(sessionId).participants
      const available = participants.length > 1 ? this.extension?.snapshot(sessionId, participants) : this.resolveModel(sessionId)
      if (available) { this.boundaryWaiting.delete(sessionId); this.wake(sessionId) }
    }
  }

  private resolveModel(sessionId: string): RuntimeModel | undefined { return typeof this.model === 'function' ? this.model(sessionId) : this.model }

  readInputState(sessionId: string, inputId: string) {
    this.repository.ownership.assert(sessionId)
    return this.inputs.stateForInput(sessionId, inputId)
  }

  start(sessionId: string, text: string, idempotencyKey: string = randomUUID(), environment?: JsonValue, kind: 'prompt' | 'compact' = 'prompt', inputContext?: TurnInputContext, onCommit?: (input: AcceptedInput) => void): AcceptedInput {
    return this.accept(sessionId, text, idempotencyKey, environment, kind, [], onCommit, inputContext)
  }
  resubmissionPreview(sessionId: string, sourceId: string) {
    const { snapshots: _snapshots, inputContext: _context, ...source } = new InputResubmissionRepository(this.repository).source(sessionId, sourceId)
    return source
  }
  resubmit(sessionId: string, sourceId: string, fingerprint: string, note: string): Promise<AcceptedInput> {
    const recovery = new InputResubmissionRepository(this.repository)
    const previous = recovery.existing(sessionId, sourceId, fingerprint, note)
    if (previous) return Promise.resolve(previous)
    const source = recovery.source(sessionId, sourceId)
    if (source.fingerprint !== fingerprint) return Promise.reject(new Error('Source input changed; preview again'))
    this.repository.assertContextReady(sessionId)
    const captured = JSON.stringify(this.inputMetadata(sessionId, source.environment))
    return this.admissions.submit(sessionId, async signal => {
      if (source.attachments.length && !this.attachments) throw new Error('Attachment service unavailable')
      const snapshots = source.attachments.length ? await this.attachments!.snapshot(source.attachments, this.attachmentBudget(sessionId)) : []
      if (source.snapshots.length && JSON.stringify(snapshots) !== JSON.stringify(source.snapshots)) throw new Error('Original attachment snapshots no longer match')
      signal.throwIfAborted()
      const existing = recovery.existing(sessionId, sourceId, fingerprint, note)
      if (existing) return existing
      if (JSON.stringify(this.inputMetadata(sessionId, source.environment)) !== captured) throw new Error('Current session configuration changed; preview again')
      return this.accept(sessionId, source.text, `resubmit:${sourceId}`, source.environment, source.kind, snapshots,
        accepted => { recovery.record(sessionId, sourceId, fingerprint, note, accepted)
          copySharedInput(this.repository.database, sourceId, accepted.inputId, accepted.turnId) }, source.inputContext)
    })
  }

  submitJob(sessionId: string, text: string, jobId: string, jobKind: string, onCommit: (input: AcceptedInput) => void, recallQuery?: string): AcceptedInput {
    const reminder = ['memo.reminder', 'memo.reminder.redelivery'].includes(jobKind)
    const metadata = { ...this.inputMetadata(sessionId, undefined, false, reminder), job: { id: jobId, kind: jobKind }, ...(recallQuery === undefined ? {} : { recallQuery }) }
    const accepted = this.inputs.enqueue(sessionId, text, `job:${jobId}`, metadata, 'prompt', undefined, onCommit)
    this.stopping.delete(sessionId)
    this.boundaryWaiting.delete(sessionId)
    this.wake(sessionId)
    return accepted
  }

  startWithAttachments(sessionId: string, text: string, references: readonly AttachmentRef[], idempotencyKey: string = randomUUID(), environment?: JsonValue,
    onCommit?: (input: AcceptedInput) => void, inputContext?: TurnInputContext, signal?: AbortSignal): Promise<AcceptedInput> {
    const captured = structuredClone(this.inputMetadata(sessionId, environment))
    if (!this.attachments) return Promise.reject(new Error('Attachment service unavailable'))
    const refs = structuredClone(references)
    const savedEnvironment = environment === undefined ? undefined : structuredClone(environment)
    const savedContext = inputContext === undefined ? undefined : structuredClone(inputContext)
    return this.admissions.submit(sessionId, async signal => {
      const snapshots = await this.attachments!.snapshot(refs, this.attachmentBudget(sessionId))
      signal.throwIfAborted()
      if (JSON.stringify(this.inputMetadata(sessionId, savedEnvironment)) !== JSON.stringify(captured)) throw new Error('Session configuration changed during attachment validation; resubmit')
      return this.accept(sessionId, text, idempotencyKey, savedEnvironment, 'prompt', snapshots, onCommit, savedContext)
    }, signal)
  }

  private inputMetadata(sessionId: string, environment?: JsonValue, allowRecovery = true, allowClosed = false) {
    if (!this.admission()) throw new Error('当前安装正在维护，暂不接收新任务')
    if (this.closed) throw new Error('Server is shutting down')
    if (this.editing.has(sessionId)) throw new Error('Session is being closed or deleted')
    if (this.cancellations.has(sessionId) || this.stopping.has(sessionId) && this.tasks.has(sessionId))
      throw new Error('Session is stopping; wait for the current turn to finish')
    this.repository.ownership.assert(sessionId)
    this.faults.assertCanSubmit(sessionId, allowRecovery)
    const session = this.repository.read(sessionId)
    if (session.sourceChannel === 'qq') assertQqGroupRoom(this.repository.database, sessionId)
    if (session.status !== 'active' && !allowClosed) throw new Error('Session is closed')
    const preferences = new UiPreferenceRepository(this.repository.database)
    const replyLengths = ['qq', 'douyin'].includes(session.sourceChannel) ? {} : Object.fromEntries(session.participants.map(participant => {
      const value = participant && typeof participant === 'object' && !Array.isArray(participant) ? participant : {}
      const id = String(value.characterId ?? value.characterID ?? '')
      return [id, preferences.replyLength(id).length]
    }))
    return { replyLengths, promptMode: session.sourceChannel === 'qq' ? createPromptModeSnapshot({ enabled: false })
      : new PromptModeRepository(this.repository.database).snapshot(),
      participants: session.participants, environment: environment === undefined ? session.environment : environment,
      ...(['qq', 'douyin', 'esp32', 'core_call'].includes(session.sourceChannel) ? { sourceChannel: session.sourceChannel } : {}), ...this.executionSnapshot(sessionId, session.participants) }
  }

  private accept(sessionId: string, text: string, idempotencyKey: string, environment: JsonValue | undefined, kind: 'prompt' | 'compact', attachments: AttachmentSnapshot[] = [], onCommit?: (input: AcceptedInput) => void, inputContext?: TurnInputContext): AcceptedInput {
    const snapshot = this.inputMetadata(sessionId, environment)
    const contextMetadata = inputContext ? turnInputMetadata(this.repository.read(sessionId).sourceChannel, snapshot.environment, inputContext) : {}
    const metadata = { ...snapshot, ...(attachments.length ? { attachments: toJson(attachments) } : {}), ...contextMetadata }
    if (metadata.sourceChannel === 'qq') {
      const enabled = inputContext && 'payload' in inputContext && 'prompt_mode_enabled' in inputContext.payload
        && inputContext.payload.prompt_mode_enabled === true
      metadata.promptMode = createPromptModeSnapshot({ enabled: enabled === true })
    }
    const result = this.inputs.enqueue(sessionId, text, idempotencyKey, metadata, kind,
      environment === undefined ? undefined : { participants: metadata.participants, environment,
        ...(metadata.participants.length > 1 ? { groupAvatar: this.repository.readMetadata(sessionId).groupAvatar ?? null } : {}) }, onCommit)
    if (kind === 'prompt') this.titles.schedule(sessionId, result.turnId, text)
    this.stopping.delete(sessionId)
    this.boundaryWaiting.delete(sessionId)
    this.wake(sessionId)
    return result
  }

  private executionSnapshot(sessionId: string, participants: JsonValue[]) {
    if (participants.length > 1) {
      const companion = this.extension?.snapshot(sessionId, participants)
      if (!companion) throw new Error('No model configured for all session actors')
      return { companion }
    }
    const model = this.resolveModel(sessionId)
    if (!model) throw new Error('No model configured for this session')
    return { model: modelDescriptor(model) }
  }

  private wake(sessionId: string): void {
    if (this.closed || this.editing.has(sessionId) || this.tasks.has(sessionId) || this.idleActions.has(sessionId)) return
    if (this.queuedActions.start(sessionId, (signal, action) => this.runIdleAction(sessionId, signal, action))) return
    let account: ReturnType<SessionRepository['ownership']['account']>
    const task = Promise.resolve().then(() => {
      account = this.repository.ownership.account(sessionId)
      if (this.repository.origin === 'mon' && !account) throw new Error('会话账号归属尚未确认，已暂停执行')
      return withAccount(account, () => this.drain(sessionId))
    }).catch(error => {
      this.stopping.add(sessionId)
      let failure = error
      try { withAccount(account, () => { this.repository.ownership.assert(sessionId); this.inputs.holdQueued(sessionId, sessionFailureReason(error)) }) }
      catch (storageError) { failure = new AggregateError([error, storageError], '会话暂停失败', { cause: storageError }) }
      const storage = this.faults.record(sessionId, failure)
      logDiagnostic({ event: storage ? 'session.halted' : 'session.execution.failed',
        message: storage ? '会话因存储故障暂停。' : '本轮执行失败，允许提交新输入。', origin: this.repository.origin, sessionId, error: failure }, 'error')
    }).finally(() => {
      this.tasks.delete(sessionId)
      if (this.queuedActions.has(sessionId) || !this.closed && !this.stopping.has(sessionId) && !this.boundaryWaiting.has(sessionId) && !this.faults.has(sessionId) && this.inputs.hasPending(sessionId)) this.wake(sessionId)
    })
    this.tasks.set(sessionId, task)
  }

  private stopped(sessionId: string) { return this.closed || this.stopping.has(sessionId) }

  private async drain(sessionId: string): Promise<void> {
    while (!this.stopped(sessionId)) {
      if (this.queuedActions.has(sessionId)) return
      const delay = this.extension && this.inputs.batchDelay(sessionId)
      if (!await waitForInput(sessionId, this.controllers, this.boundary, this.boundaryWaiting, delay || 0)) return
      if (delay) continue
      if (this.stopped(sessionId)) return
      const guard = this.selfAwakeInputGuard
      const job = guard && this.inputs.pendingJob(sessionId)
      if (guard && job?.kind === 'self_awake' && !await guard(sessionId)) {
        this.boundaryWaiting.add(sessionId)
        return
      }
      if (this.stopped(sessionId)) return
      const input = this.inputs.claim(sessionId, job?.id, Boolean(this.extension))
      if (!input) break
      await this.execute(input)
    }
  }

  private async execute(input: SessionInput): Promise<void> {
    let reason: string | undefined
    let failure: unknown
    const controller = new AbortController()
    this.controllers.set(input.sessionId, controller)
    try {
      assertQqGroupRoom(this.repository.database, input.sessionId, input)
      if (isCompanionInput(input)) {
        if (!this.extension) throw new Error('Multi-actor execution is unavailable')
        this.turns.set(input.sessionId, input.turnId)
        await this.extension.execute(input, controller.signal, () => this.inputs.hasPending(input.sessionId))
      } else reason = await this.executeSingle(input)
    } catch (error) {
      reason = sessionFailureReason(error)
      if (!userCancelledExecution(error, controller.signal)) failure = error
    } finally {
      try { await this.runtimes.get(input.sessionId)?.dispose?.() }
      catch (error) {
        failure = failure ? new AggregateError([failure, error], '会话执行与运行时清理失败', { cause: error }) : error
        reason ??= sessionFailureReason(error)
      }
      finally { this.runtimes.delete(input.sessionId); this.turns.delete(input.sessionId); this.controllers.delete(input.sessionId) }
    }
    try { this.signals.interrupt(input.turnId); this.inputs.finish(input, reason, explicitlyCancelledExecution(controller.signal, failure)) }
    catch (error) {
      if (failure) logDiagnostic({ event: 'session.turn.failed', origin: this.repository.origin,
        sessionId: input.sessionId, turnId: input.turnId, error: failure }, 'error')
      throw error
    }
    if (reason && !this.repository.database.connection.prepare('SELECT 1 FROM qq_shared_rooms WHERE session_id=?').get(input.sessionId)) this.stopping.add(input.sessionId)
    if (failure) throw failure
  }

  private async executeSingle(input: SessionInput): Promise<string | undefined> {
    const model = this.resolveModel(input.sessionId)
    if (!model) throw new Error('No model configured for this session')
    assertModelSnapshot(input.metadata, model)
    const transientInput = transientTurnInput(input.metadata)
    const checkpoint = isStandaloneSelfAwakeTurn(input) ? undefined : this.repository.checkpoint(input.sessionId)
    const images = await this.imagesFor(input)
    this.controllers.get(input.sessionId)?.signal.throwIfAborted()
    const context = sessionPromptContent(attachmentSessionContext(new AttachmentRepository(this.repository.database),
      input.sessionId, input.turnId, channelTaskState(this.repository.database, input)))
    const shared = sharedGroupRuntime(this.repository.database, input, context.inputContext)
    const recallQuery = turnRecallQuery(input)
    const memory = input.kind === 'compact' ? '' : await this.memoryRecall?.prompt(input.sessionId, input.turnId, recallQuery, undefined, this.controllers.get(input.sessionId)?.signal) ?? ''
    this.controllers.get(input.sessionId)?.signal.throwIfAborted()
    const runtime = createRuntime({
      sessionId: input.sessionId, systemPrompt: context.prompt, turnContext: [context.turnContext, memory].filter(Boolean).join('\n\n'),
      runtimeContext: context.runtimeContext, inputContext: shared ? '' : context.inputContext,
      ...(shared ? { history: shared.history } : {}),
      ...(context.systemPromptSuffix ? { systemPromptSuffix: context.systemPromptSuffix } : {}),
      ...(context.trailingSystemPrompt ? { trailingSystemPrompt: context.trailingSystemPrompt } : {}),
      contextSources: toJson([...context.sources, { kind: 'memory', title: '召回记忆', content: memory }]) as JsonValue[],
      model, tools: this.tools(input.sessionId, input.turnId), refreshTools: () => this.tools(input.sessionId, input.turnId), transientInput,
      callbacks: runtimeCallbacks(this.repository, input, { privateUserInput: transientInput }),
      ...(checkpoint ? { checkpoint } : {}),
    })
    this.runtimes.set(input.sessionId, runtime)
    this.turns.set(input.sessionId, input.turnId)
    const response = input.kind === 'compact' ? await runtime.compact(input.text) : await runtime.prompt(shared?.text ?? input.text, images)
    return runtimeStopReason(response)
  }

  private async imagesFor(input: SessionInput) {
    const snapshots = inputAttachments(input.metadata)
    if (!snapshots.length) return []
    if (!this.attachments) throw new Error('Attachment service unavailable')
    return this.attachments.images(snapshots, this.attachmentBudget(input.sessionId))
  }

  private attachmentBudget(sessionId: string): number | undefined {
    const channel = this.repository.read(sessionId).sourceChannel
    return channel === 'qq' ? QQ_FILE_MAX_INPUT_BYTES : channel === 'douyin' ? DOUYIN_VIDEO_MAX_BYTES : undefined
  }

  setDescendantStop(handler: (sessionId: string) => Promise<void>): void { this.descendantStop = handler }
  setEndCleanup(handler: (sessionId: string) => Promise<void>): void { this.endCleanup = handler }

  private releaseEndedScope(sessionId: string): void {
    if (!this.endCleanup) return
    void Promise.resolve(this.tasks.get(sessionId)).then(() => this.endCleanup!(sessionId)).catch(error =>
      logDiagnostic({ event: 'session.cleanup.failed', message: '会话资源清理失败。', origin: this.repository.origin, sessionId, error }, 'error'))
  }

  async cancel(sessionId: string): Promise<boolean> {
    this.repository.read(sessionId)
    const pending = this.cancellations.get(sessionId)
    if (pending) return pending
    const cancellation = this.cancelActive(sessionId).finally(() => this.cancellations.delete(sessionId))
    this.cancellations.set(sessionId, cancellation)
    return cancellation
  }

  private async cancelActive(sessionId: string): Promise<boolean> {
    this.stopping.add(sessionId)
    this.titles.cancel(sessionId)
    const admissionCancelled = this.admissions.cancel(sessionId)
    const running = this.tasks.has(sessionId)
    const idleActionCancelled = this.idleActions.cancel(sessionId)
    const waitingActionCancelled = this.queuedActions.cancel(sessionId)
    this.controllers.get(sessionId)?.abort(new RuntimeCancellationError())
    const abortRuntime = this.runtimes.get(sessionId)?.abort()
    const stopDescendants = this.descendantStop?.(sessionId)
    let queuedCancelled = 0
    let queueFailure: unknown
    try { queuedCancelled = this.inputs.cancelQueued(sessionId) }
    catch (error) { queueFailure = error }
    const results = await Promise.allSettled([abortRuntime, stopDescendants])
    const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
    if (queueFailure) failures.push(queueFailure)
    if (failures.length) throw new AggregateError(failures, 'Session cancellation failed')
    return running || idleActionCancelled || waitingActionCancelled || admissionCancelled || queuedCancelled > 0
  }

  async cancelInput(sessionId: string, inputId: string): Promise<boolean> {
    this.repository.read(sessionId)
    const turn = this.inputs.cancelInput(sessionId, inputId)
    if (!turn) return false
    if (this.turns.get(sessionId) === turn) {
      this.controllers.get(sessionId)?.abort(new RuntimeCancellationError())
      await this.runtimes.get(sessionId)?.abort()
    }
    return true
  }

  async endSession(sessionId: string, state: 'closed' | 'deleted', signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    if (this.editing.has(sessionId)) throw new Error('Session mutation already running')
    this.editing.add(sessionId)
    try {
      if (state === 'deleted') {
        this.repository.read(sessionId)
        this.stopping.add(sessionId)
        this.titles.cancel(sessionId)
        this.admissions.cancel(sessionId)
        this.controllers.get(sessionId)?.abort(new Error('Session deleted'))
        const turnId = this.turns.get(sessionId)
        if (turnId) this.signals.interrupt(turnId)
        this.repository.setStatus(sessionId, state)
        this.releaseEndedScope(sessionId)
        // An unresponsive model or child must not hold the delete RPC open.
        const runtime = this.runtimes.get(sessionId)
        if (runtime) void runtime.abort().catch(error => logDiagnostic({ event: 'session.abort.failed', message: '会话执行中止失败。', origin: this.repository.origin, sessionId, error }, 'error'))
        if (this.descendantStop) void this.descendantStop(sessionId).catch(error => logDiagnostic({ event: 'session.children.stop_failed', message: '会话的子任务停止失败。', origin: this.repository.origin, sessionId, error }, 'error'))
        return
      }
      const cancellation = this.cancel(sessionId)
      await (signal ? waitForSignal(cancellation, signal) : cancellation)
      signal?.throwIfAborted()
      await this.waitForIdle(sessionId, signal)
      signal?.throwIfAborted()
      this.repository.setStatus(sessionId, state)
      this.releaseEndedScope(sessionId)
    } finally { this.editing.delete(sessionId) }
  }

  async configureWhileIdle<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    this.repository.read(sessionId)
    if (this.closed || this.tasks.has(sessionId) || this.admissions.has(sessionId) || this.editing.has(sessionId)) throw new Error('Wait for the session to become idle before configuration')
    this.editing.add(sessionId)
    try { return await work() }
    finally { this.editing.delete(sessionId); if (this.queuedActions.has(sessionId)) this.wake(sessionId) }
  }

  async setParticipants(sessionId: string, participants: JsonValue[], configure?: () => Promise<unknown>,
    profile?: { title?: string | undefined; groupAvatar?: string | null | undefined }) {
    return this.configureWhileIdle(sessionId, async () => {
      const previous = this.repository.read(sessionId)
      if (profile && (previous.sourceChannel !== 'app' || previous.purpose !== 'user_chat')) throw new Error('只能管理应用内聊天的成员')
      const session = this.repository.setMetadata(sessionId, this.repository.rosterForChange(sessionId, participants), undefined, profile)
      try { this.participantsChanged(sessionId); await configure?.(); return session }
      catch (error) { this.repository.setMetadata(sessionId, previous.participants, undefined, { title: previous.title, groupAvatar: previous.groupAvatar ?? null }); this.participantsChanged(sessionId); throw error }
    })
  }

  activeTurnId(sessionId: string): string | undefined { return this.turns.get(sessionId) }

  queuedMessages(sessionId: string) {
    this.repository.readMetadata(sessionId)
    const turnId = this.activeTurnId(sessionId)
    return { activeTurnId: turnId && this.inputs.isRunningPrompt(sessionId, turnId) ? turnId : null,
      items: this.inputs.queuedMessages(sessionId) }
  }

  removeQueuedMessage(sessionId: string, inputId: string): boolean {
    this.repository.readMetadata(sessionId)
    return this.inputs.cancelInput(sessionId, inputId, 'queued-chat') !== undefined
  }

  async sendQueuedNow(sessionId: string, inputId: string, expectedTurnId: string): Promise<AcceptedInput> {
    this.repository.ownership.assert(sessionId)
    if (!this.admission()) throw new Error('当前安装正在维护，暂不能立即发送。')
    const text = this.inputs.queuedText(sessionId, inputId)
    if (text === undefined) throw new Error('该消息已离开队列或暂不支持立即发送。')
    return this.inject(sessionId, text, 'steer', { expectedTurnId, clientUserMessageId: inputId, fromQueue: true })
  }

  async inject(sessionId: string, text: string, kind: 'steer' | 'follow_up', target: InputSignalTarget = {}): Promise<AcceptedInput> {
    this.repository.ownership.assert(sessionId)
    return injectInputSignal({ sessionId, text, kind, target, signals: this.signals, inputs: this.inputs,
      turnId: this.activeTurnId(sessionId), runtime: this.runtimes.get(sessionId), extension: this.extension,
      closing: this.closed || this.editing.has(sessionId) || this.cancellations.has(sessionId) || (this.stopping.has(sessionId) && this.tasks.has(sessionId)),
      enqueue: () => this.start(sessionId, text) })
  }

  async waitForIdle(sessionId: string, signal?: AbortSignal): Promise<void> {
    const wait = (work: Promise<void>) => signal ? waitForSignal(work, signal) : work
    await wait(this.admissions.wait(sessionId))
    while (this.tasks.has(sessionId) || this.idleActions.has(sessionId) || this.queuedActions.has(sessionId)) {
      await wait(this.queuedActions.wait(sessionId))
      await wait(this.idleActions.wait(sessionId))
      const task = this.tasks.get(sessionId)
      if (task) await wait(task)
    }
  }
  runIdleAction<T>(sessionId: string, signal: AbortSignal, action: (signal: AbortSignal) => Promise<T>,
    { reportBusy = true } = {}): Promise<T> {
    this.repository.read(sessionId)
    if (this.closed || this.tasks.has(sessionId) || this.editing.has(sessionId)) throw new Error('Wait for the conversation to become idle')
    return this.idleActions.run(sessionId, signal, action, () => {
      if (this.queuedActions.has(sessionId) || !this.closed && !this.stopping.has(sessionId) && !this.faults.has(sessionId) && this.inputs.hasPending(sessionId)) this.wake(sessionId)
    }, reportBusy)
  }
  queueIdleAction<T>(sessionId: string, signal: AbortSignal, action: (signal: AbortSignal) => Promise<T>): Promise<T> {
    this.repository.read(sessionId)
    return this.queuedActions.enqueue(sessionId, signal, action, () => this.wake(sessionId))
  }
  isRunning(sessionId: string): boolean { return this.tasks.has(sessionId) || this.idleActions.has(sessionId) }
  isExecutionBusy(sessionId: string): boolean { return this.tasks.has(sessionId) || this.idleActions.reportsBusy(sessionId) }
  runningCount(): number { return this.tasks.size + this.idleActions.size + this.cancellations.size }
  faultCount(): number { return this.faults.size }
  toolCatalog(sessionId = '00000000-0000-4000-8000-000000000000') {
    return describeTools(this.tools(sessionId, '00000000-0000-4000-8000-000000000000'))
  }
  async close(): Promise<void> {
    this.closed = true
    this.queuedActions.close()
    const titles = this.titles.close()
    const admissions = this.admissions.close()
    const idleActions = this.idleActions.close()
    for (const controller of this.controllers.values()) controller.abort()
    const aborts = await Promise.allSettled([...this.runtimes.values()].map(runtime => runtime.abort()))
    await Promise.all(this.tasks.values())
    await titles
    await admissions
    await idleActions
    const failures = aborts.filter(result => result.status === 'rejected')
    if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'Runtime abort reported persistence failures')
  }
}
