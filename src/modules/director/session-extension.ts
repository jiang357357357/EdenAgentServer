import { z } from 'zod'
import { jsonValue } from '@eden/api'
import type { JsonValue } from '@eden/api'
import type { RuntimeModel, RuntimeTool } from '@eden/runtime-pi'
import { modelDescriptor, assertModelSnapshot } from '../sessions/index.ts'
import type { SessionInput, SessionTurnExtension } from '../sessions/index.ts'
import type { ModelService } from '../models/index.ts'
import { CompanionTurnCoordinator } from './turn-coordinator.ts'
import { directorRoster } from './roster.ts'

const metadataSchema = z.object({ participants: z.array(z.record(z.string(), jsonValue)),
  companion: z.object({ actors: z.array(z.object({ actorId: z.string(), model: jsonValue })) }) })

export class CompanionSessionExtension implements SessionTurnExtension {
  constructor(private readonly coordinator: CompanionTurnCoordinator, private readonly models: ModelService,
    private readonly tools: (sessionId: string, turnId: string, actorId?: string | number) => RuntimeTool[]) {}

  private capture(sessionId: string, participants: JsonValue[]): Map<string, RuntimeModel> | undefined {
    const result = new Map<string, RuntimeModel>()
    for (const actor of directorRoster(participants)) {
      const model = this.models.resolveActorModel(sessionId, actor.actorId)
      if (!model) return undefined
      result.set(String(actor.actorId), structuredClone(model))
    }
    return result
  }

  snapshot(sessionId: string, participants: JsonValue[]): JsonValue | undefined {
    const models = this.capture(sessionId, participants)
    return models ? { actors: [...models].map(([actorId, model]) => ({ actorId, model: modelDescriptor(model) })) } : undefined
  }

  validateCheckpoints(sessionId: string): void { this.coordinator.validateCheckpoints(sessionId) }

  async execute(input: SessionInput, signal: AbortSignal, hasQueuedInput = () => false): Promise<void> {
    const metadata = metadataSchema.parse(input.metadata)
    const actorModels = this.capture(input.sessionId, metadata.participants)
    if (!actorModels || actorModels.size !== metadata.companion.actors.length) throw new Error('Queued actor model configuration changed; review and resubmit')
    for (const saved of metadata.companion.actors) {
      const model = actorModels.get(saved.actorId)
      if (!model) throw new Error('Queued actor binding changed; review and resubmit')
      assertModelSnapshot({ model: saved.model }, model)
    }
    if (input.kind === 'compact') { await this.coordinator.compact(input, actorModels, signal); return }
    await this.coordinator.execute({ input, participants: metadata.participants, actorModels, hasQueuedInput,
      tools: actorId => this.tools(input.sessionId, input.turnId, actorId), signal })
  }

  inject(sessionId: string, text: string, kind: 'steer' | 'follow_up', inputId: string, afterSentence?: boolean): Promise<boolean> {
    return this.coordinator.inject(sessionId, text, kind, inputId, afterSentence)
  }
}
