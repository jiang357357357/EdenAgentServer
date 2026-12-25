import type { JsonValue, DirectorRun } from '@eden/api'
import type { RuntimeModel, RuntimeTool } from '@eden/runtime-pi'
import { ActorExecutionService, ActorCompactionService, ActorCheckpointRepository } from '../actors/index.ts'
import type { SessionInput, SessionRepository } from '../sessions/index.ts'
import { Attention } from './attention.ts'
import { candidates } from './addressing.ts'
import { autonomousPlan, participation, speakerBeat } from './participation.ts'
import { DirectorRunRepository } from './run-repository.ts'
import { directorRoster } from './roster.ts'
import { conversationWindow } from '../sessions/index.ts'
import { inputAttachments, attachmentMessage, type AttachmentService } from '../attachments/index.ts'
import type { MemoryRecall } from '../memories/index.ts'
import { voiceCallInstruction } from '../../model-prompts/voice-call.ts'

export interface CompanionTurnRequest {
  input: SessionInput; participants: Record<string, JsonValue>[]
  hasQueuedInput?(): boolean
  actorModels: Map<string, RuntimeModel>; tools(actorId: string | number): RuntimeTool[]; signal: AbortSignal
}

export class CompanionTurnCoordinator {
  private readonly actors: ActorExecutionService
  private readonly compactor: ActorCompactionService
  private readonly active = new Map<string, { controller: AbortController; task: Promise<unknown> }>()
  private closed = false
  constructor(private readonly sessions: SessionRepository, private readonly runs: DirectorRunRepository, private readonly attachments?: AttachmentService, memoryRecall?: MemoryRecall,
    private readonly random = Math.random) {
    this.actors = new ActorExecutionService(sessions, memoryRecall)
    this.compactor = new ActorCompactionService(sessions)
  }

  execute(request: CompanionTurnRequest): Promise<DirectorRun | undefined> {
    return this.schedule(request.input.sessionId, request.signal, signal => this.run(request, signal))
  }

  compact(input: SessionInput, models: Map<string, RuntimeModel>, signal: AbortSignal): Promise<void> {
    return this.schedule(input.sessionId, signal, combined => this.compactor.compact(input, models, combined))
  }

  validateCheckpoints(sessionId: string): void { new ActorCheckpointRepository(this.sessions).assertRecoverable(sessionId) }

  private schedule<T>(id: string, parentSignal: AbortSignal, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new Error('Companion coordinator is shutting down'))
    if (this.active.has(id)) return Promise.reject(new Error('Companion turn is already running'))
    const controller = new AbortController()
    const signal = AbortSignal.any([parentSignal, controller.signal])
    const task = Promise.resolve().then(() => work(signal)).finally(() => this.active.delete(id))
    this.active.set(id, { controller, task })
    return task
  }

  private async prepareInput(request: CompanionTurnRequest) {
    const original = request.input
    const input = original.batchPrefix ? { ...original, text: [...original.batchPrefix, original.text].join('\n') } : original
    const snapshots = inputAttachments(input.metadata)
    if (snapshots.length && !this.attachments) throw new Error('Attachment service unavailable')
    const images = snapshots.length ? await this.attachments!.images(snapshots) : []
    return { input, images, snapshots }
  }

  private async run(request: CompanionTurnRequest, signal: AbortSignal): Promise<DirectorRun | undefined> {
    signal.throwIfAborted()
    const original = request.input
    const { input, images, snapshots } = await this.prepareInput(request)
    signal.throwIfAborted()
    const roster = directorRoster(request.participants)
    const models = new Map(roster.map(actor => {
      const model = request.actorModels.get(String(actor.actorId))
      if (!model) throw new Error(`No model bound for actor ${actor.actorId}`)
      return [String(actor.actorId), structuredClone(model)] as const
    }))
    const history = () => conversationWindow(this.sessions.modelHistory(
      this.sessions.events.messages(input.sessionId, undefined, 100).items.map(event => event.payload), input.sessionId))
    // Earlier fragments are already present in the joined prompt for the first speaker.
    const previous = history()
    let conversation = original.batchPrefix ? previous.slice(0, -original.batchPrefix.length) : previous
    this.sessions.events.append(input.sessionId, input.turnId, 'agent.message_end', attachmentMessage({
      type: 'message_end', messageId: input.id, message: { role: 'user', content: [{ type: 'text', text: original.text }], timestamp: Date.now() },
    }, input.metadata))
    this.sessions.events.append(input.sessionId, input.turnId, 'companion.round.started', { preview: input.text.slice(0, 160) })
    const selection = candidates(roster, input.text, conversation)
    const direct = selection.required || snapshots.length > 0 || Boolean(voiceCallInstruction(input.metadata))
    const remaining = direct && !selection.required ? selection.actors.slice(0, 1) : selection.actors
    const attention = new Attention(direct ? [] : remaining, conversation, this.random)
    const queued = request.hasQueuedInput ?? (() => false)
    const members = roster.map(actor => ({ actorId: actor.actorId, name: actor.actorName || actor.characterName }))
    const resolve = (actor: typeof roster[number], count: number) => ({
      actor, participant: request.participants.find(item => String(item.actorId) === String(actor.actorId))!,
      model: models.get(String(actor.actorId))!, beat: speakerBeat(actor, count > 0),
    })
    const nextSpeaker = async (count: number) => {
      if (count > 0 && selection.singleReply) return
      if (direct) return remaining.length ? resolve(remaining.shift()!, count) : undefined
      for (;;) {
        const candidate = await attention.next(signal, queued, count)
        if (!candidate) return
        const { actor, trigger, ownReplies } = candidate
        const speaker = resolve(actor, count)
        const choice = await participation(this.sessions, input, actor, speaker.participant, speaker.model,
          conversation, count, signal, { members, trigger, ownReplies })
        if ((count > 0 || trigger === 'timer') && queued()) return
        if (typeof choice === 'number') attention.defer(actor, choice)
        else if (choice === 'reply_follow') {
          attention.follow(actor)
          return speaker
        } else if (shouldReply(choice, count, trigger)) return speaker
      }
    }
    let speaker = await nextSpeaker(0)
    if (!speaker) return undefined
    let run = this.runs.create(input.sessionId, input.turnId, autonomousPlan(speaker.beat), roster.length, input.id, request.participants)
    try {
      while (speaker) {
        signal.throwIfAborted()
        const { beat, model, participant } = speaker
        const beatIndex = run.completedBeatIndexes.length
        this.runs.startBeat(run.planID, beatIndex)
        const tools = () => direct || beatIndex === 0 ? request.tools(beat.actorId) : []
        await this.actors.execute({ input, plan: run, beatIndex, participant, model,
          tools: tools(), refreshTools: tools, conversation, signal, images })
        signal.throwIfAborted()
        this.sessions.events.append(input.sessionId, input.turnId, 'companion.speaker.generated', { actorId: beat.actorId })
        conversation = history()
        if (!direct) attention.afterReply(speaker.actor, conversation)
        speaker = await nextSpeaker(beatIndex + 1)
        signal.throwIfAborted()
        run = this.runs.completeBeat(run.planID, beatIndex, speaker?.beat)
      }
      return run
    } catch (error) {
      this.runs.fail(run.planID, signal.aborted ? 'Companion turn was cancelled' : 'Companion actor execution failed')
      throw error
    }
  }

  async close(): Promise<void> {
    this.closed = true
    const active = [...this.active.values()]
    for (const item of active) item.controller.abort()
    await Promise.allSettled(active.map(item => item.task))
    await this.actors.close()
  }

  async inject(sessionId: string, text: string, kind: 'steer' | 'follow_up', inputId: string, afterSentence?: boolean): Promise<boolean> {
    if (this.closed || this.active.get(sessionId)?.controller.signal.aborted) throw new Error('Companion turn is closing')
    return this.actors.inject(sessionId, text, kind, inputId, afterSentence)
  }
}

function shouldReply(choice: Awaited<ReturnType<typeof participation>>, count: number, trigger: string) {
  return choice === 'reply' || (choice !== 'wait' && !count && trigger === 'user')
}
