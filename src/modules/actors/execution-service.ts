import { createIsolatedRuntime as createRuntime, outputLimitMessage } from '@eden/runtime-pi'
import type { RuntimeModel, RuntimeTool, EdenRuntime, RuntimeImage } from '@eden/runtime-pi'
import { actorIdSchema, toJson } from '@eden/api'
import type { DirectorPlan, JsonValue } from '@eden/api'
import { runtimeCallbacks } from '../sessions/index.ts'
import type { SessionInput, SessionRepository } from '../sessions/index.ts'
import { ActorCheckpointRepository } from './checkpoint-repository.ts'
import { actorPrompt, actorSystemContent } from './actor-prompt.ts'
import { actorMessage } from './message-context.ts'
import type { MemoryRecall } from '../memories/index.ts'
import { AttachmentRepository, attachmentSessionContext } from '../attachments/index.ts'

export interface ActorExecutionRequest {
  input: SessionInput; plan: DirectorPlan; beatIndex: number; participant: Record<string, JsonValue>
  model: RuntimeModel; tools: RuntimeTool[]; conversation: JsonValue[]; signal: AbortSignal
  refreshTools?(): RuntimeTool[]
  images?: readonly RuntimeImage[]
}

export class ActorExecutionService {
  private readonly active = new Map<string, { controller: AbortController; task: Promise<JsonValue> }>()
  private closed = false
  private readonly runtimes = new Map<string, EdenRuntime>()
  private readonly checkpoints: ActorCheckpointRepository
  constructor(private readonly sessions: SessionRepository, private readonly memoryRecall?: MemoryRecall) { this.checkpoints = new ActorCheckpointRepository(sessions) }

  execute(request: ActorExecutionRequest): Promise<JsonValue> {
    if (this.closed) return Promise.reject(new Error('Actor execution is shutting down'))
    const id = request.input.sessionId
    if (this.active.has(id)) return Promise.reject(new Error('An actor is already executing in this session'))
    const controller = new AbortController()
    const signal = AbortSignal.any([request.signal, controller.signal])
    const task = Promise.resolve().then(() => this.run(request, signal)).finally(() => this.active.delete(id))
    this.active.set(id, { controller, task })
    return task
  }

  private async run(request: ActorExecutionRequest, signal: AbortSignal): Promise<JsonValue> {
    signal.throwIfAborted()
    const { input, plan, beatIndex } = request
    const actorId = actorIdSchema.parse(request.participant.actorId)
    if (String(plan.beats[beatIndex]?.actorId) !== String(actorId)) throw new Error('Director beat does not match the executing actor')
    const actor = { actorId, planID: plan.planID, beatIndex }
    const callbacks = runtimeCallbacks(this.sessions, input, { actor, privateNonAssistantMessages: true,
      checkpoint: async snapshot => this.checkpoints.save(input.sessionId, actorId, input.turnId, snapshot) })
    const checkpoint = this.checkpoints.read(input.sessionId, actorId)
    const context = actorSystemContent(request.participant, attachmentSessionContext(new AttachmentRepository(this.sessions.database),
      input.sessionId, input.turnId, input.metadata, actorId))
    const memory = await this.memoryRecall?.prompt(input.sessionId, input.turnId, input.text, actorId, signal) ?? ''
    signal.throwIfAborted()
    const runtime = createRuntime({ sessionId: input.sessionId, model: request.model, tools: request.tools, ...(request.refreshTools ? { refreshTools: request.refreshTools } : {}),
      systemPrompt: context.prompt, turnContext: memory,
      runtimeContext: context.runtimeContext, inputContext: context.inputContext,
      ...(context.systemPromptSuffix ? { systemPromptSuffix: context.systemPromptSuffix } : {}),
      ...(context.trailingSystemPrompt ? { trailingSystemPrompt: context.trailingSystemPrompt } : {}),
      contextSources: toJson([...context.sources, { kind: 'memory', title: '召回记忆', content: memory }]) as JsonValue[],
      toolCallPrefix: `${plan.planID}:${beatIndex}:`, ...(checkpoint ? { checkpoint } : {}),
      callbacks: { ...callbacks, event: async (kind, payload, delivery) => callbacks.event(kind, actorMessage(payload, request.participant, plan, beatIndex), delivery) },
    })
    this.runtimes.set(input.sessionId, runtime)
    let aborting: Promise<void> | undefined
    const abort = () => { aborting = runtime.abort(); void aborting.catch(() => undefined) }
    signal.addEventListener('abort', abort, { once: true })
    try {
      signal.throwIfAborted()
      const response = await runtime.prompt(actorPrompt(input.text, plan, beatIndex, request.conversation), request.images)
      signal.throwIfAborted()
      const value = response && typeof response === 'object' && !Array.isArray(response) ? response : {}
      if (value.stopReason === 'length' || value.errorMessage === outputLimitMessage) throw new Error(outputLimitMessage)
      if (value.stopReason === 'error' || value.stopReason === 'aborted') throw new Error('Actor model response did not complete')
      return response
    } finally {
      this.runtimes.delete(input.sessionId); signal.removeEventListener('abort', abort)
      try { await aborting } finally { await runtime.dispose() }
    }
  }

  async inject(sessionId: string, text: string, kind: 'steer' | 'follow_up', inputId: string, afterSentence?: boolean): Promise<boolean> {
    if (this.closed || this.active.get(sessionId)?.controller.signal.aborted) throw new Error('Actor execution is closing')
    const runtime = this.runtimes.get(sessionId)
    if (!runtime) return false
    if (kind === 'steer') await runtime.steer(text, undefined, inputId, afterSentence)
    else await runtime.followUp(text, undefined, inputId)
    return true
  }

  async close(): Promise<void> {
    this.closed = true
    const active = [...this.active.values()]
    for (const item of active) item.controller.abort()
    await Promise.allSettled(active.map(item => item.task))
  }
}
