import { eventListSchema, sessionCreateSchema, sessionIdSchema, sessionListSchema, turnStartSchema, toJson } from '@eden/api'
import { readGroupRound } from '../../modules/director/group-round.ts'
import { sessionTitleSchema, sessionParticipantsSchema, messageListSchema, sessionCompactSchema, turnQueueSchema, turnSteerSchema } from '@eden/api'
import type { DurableEvent, JsonValue } from '@eden/api'
import type { SessionService, SessionSummary } from '../../modules/sessions/index.ts'
import { MessageDeletion } from '../../modules/sessions/index.ts'
import { channelPeer } from '../../modules/sessions/channel-peer.ts'
import { eventPayload } from './event-payload.ts'
import { rpcMethods } from '@eden/api'
import { contractHandler } from './contract-handler.ts'
import { inputRecoveryRoutes } from './input-recovery.routes.ts'
import { DirectorRunRepository } from '../../modules/director/index.ts'
import { withHistorySpeakers } from '../../modules/actors/index.ts'
import type { RpcRoute } from './router.ts'

export function wireEvent(event: DurableEvent): JsonValue {
  return { id: event.id, sessionId: event.sessionId, turnId: event.turnId, seq: event.seq,
    eventType: event.kind, payload: eventPayload(event.payload), createdAt: event.createdAt }
}

// The workbench needs only two fallback fields from the nested character profile.
function compactParticipant(value: JsonValue): JsonValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const { profile, ...participant } = value
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) return participant
  const character = profile.character
  if (character && typeof character === 'object' && !Array.isArray(character)) {
    if (participant.characterId == null && participant.characterID == null && character.id != null)
      participant.characterId = character.id
    if (participant.sttConfigId == null && character.stt_config_id != null)
      participant.sttConfigId = character.stt_config_id
  }
  return participant
}

export function sessionRoutes(service: SessionService, lifetime?: AbortSignal): Record<string, RpcRoute> {
  const repository = service.repository
  const summary = (value: SessionSummary) => ({
    ...peerFields(value),
    ...value, executionStatus: service.isExecutionBusy(value.id) ? 'busy' : value.executionStatus,
    activeTurnId: service.activeTurnId(value.id) ?? null,
  })
  function peerFields(value: SessionSummary) {
    const channelPeerInfo = channelPeer(repository.database, value)
    return channelPeerInfo ? { channelPeer: channelPeerInfo } : {}
  }
  const handlers: Record<string, RpcRoute> = {
    ping: () => ({ pong: true }),
    'tool.list': value => {
      const { sessionId } = rpcMethods['tool.list'].params.parse(value)
      if (sessionId) repository.readMetadata(sessionId)
      return toJson(service.toolCatalog(sessionId))
    },
    'session.create': value => {
      const params = sessionCreateSchema.parse(value)
      return toJson(summary(repository.create(params.title, params.participants, toJson(params.environment ?? null), undefined, undefined, params.projectId, params.groupAvatar)))
    },
    'session.list': async (value, signal) => {
      const params = sessionListSchema.parse(value)
      const sessions = await repository.listAsync(params.limit, params.includeClosed, params.includeBackground, params.purpose,
        params.sourceChannel, signal ?? lifetime, params.archived, params.offset)
      return toJson(sessions.map(session => {
        const result = summary(session)
        return params.compactParticipants ? { ...result, participants: session.participants.map(compactParticipant) } : result
      }))
    },
    'session.read': value => toJson(summary(repository.read(sessionIdSchema.parse(value).sessionId))),
    'session.group_round': contractHandler(rpcMethods['session.group_round'], ({ sessionId, number }) =>
      toJson(readGroupRound(repository, sessionId, number))),
    'session.timing.read': value => toJson(repository.replyTimer(sessionIdSchema.parse(value).sessionId)),
    'session.context': value => {
      const { sessionId } = sessionIdSchema.parse(value)
      repository.read(sessionId)
      return { requests: repository.events.latestContextRequests(sessionId).map(wireEvent) }
    },
    'session.rename': value => { const params = sessionTitleSchema.parse(value); return toJson(summary(repository.rename(params.sessionId, params.title))) },
    'session.set_archived': contractHandler(rpcMethods['session.set_archived'], input =>
      toJson(summary(repository.setArchived(input.sessionId, input.archived)))),
    'session.set_pinned': contractHandler(rpcMethods['session.set_pinned'], input =>
      toJson(summary(repository.setPinned(input.sessionId, input.pinned)))),
    'session.set_participants': async value => {
      const params = sessionParticipantsSchema.parse(value)
      return toJson(summary(await service.setParticipants(params.sessionId, params.participants, undefined,
        { title: params.title, groupAvatar: params.groupAvatar })))
    },
    'session.close': async (value, signal) => {
      const { sessionId } = sessionIdSchema.parse(value)
      await service.endSession(sessionId, 'closed', signal ?? lifetime)
      return { sessionId, closed: true }
    },
    'session.delete': async value => { const { sessionId } = sessionIdSchema.parse(value); await service.endSession(sessionId, 'deleted'); return { sessionId, deleted: true } },
    'session.compact': value => {
      const params = sessionCompactSchema.parse(value)
      return toJson(service.start(params.sessionId, params.instructions, undefined, undefined, 'compact'))
    },
    'turn.start': (value, signal) => {
      const params = turnStartSchema.parse(value)
      if (params.attachments.length) return service.startWithAttachments(params.sessionId, params.text, params.attachments,
        params.idempotencyKey, params.environment === undefined ? undefined : toJson(params.environment), undefined, undefined, signal).then(toJson)
      return toJson(service.start(params.sessionId, params.text, params.idempotencyKey, params.environment === undefined ? undefined : toJson(params.environment)))
    },
    'turn.cancel': async value => {
      const { sessionId } = sessionIdSchema.parse(value)
      return { sessionId, cancellationRequested: await service.cancel(sessionId) }
    },
    'turn.steer': async value => {
      const params = turnSteerSchema.parse(value)
      return toJson(await service.inject(params.sessionId, params.text, 'steer', params))
    },
    'turn.follow_up': async value => { const params = turnQueueSchema.parse(value); return toJson(await service.inject(params.sessionId, params.text, 'follow_up')) },
    'turn.queue.list': value => toJson(service.queuedMessages(sessionIdSchema.parse(value).sessionId)),
    'turn.queue.send_now': async value => {
      const { sessionId, inputId, expectedTurnId } = rpcMethods['turn.queue.send_now'].params.parse(value)
      return toJson(await service.sendQueuedNow(sessionId, inputId, expectedTurnId))
    },
    'turn.queue.remove': value => {
      const { sessionId, inputId } = rpcMethods['turn.queue.remove'].params.parse(value)
      return { removed: service.removeQueuedMessage(sessionId, inputId) }
    },
    'event.list': async (value, signal) => {
      const params = eventListSchema.parse(value)
      repository.read(params.sessionId)
      const items = await repository.events.listAsync(params.sessionId, String(params.afterSeq), params.limit + 1, signal ?? lifetime)
      const page = items.slice(0, params.limit)
      return { items: page.map(wireEvent), hasMore: items.length > params.limit, nextCursor: page.at(-1)?.seq ?? null }
    },
    'message.list': value => {
      const params = messageListSchema.parse(value)
      repository.readMetadata(params.sessionId)
      const page = repository.events.messages(params.sessionId, params.before ?? undefined, params.limit)
      const turnIds = page.items.flatMap(event => event.turnId ? [event.turnId] : [])
      const directorRuns = new DirectorRunRepository(repository).listForTurns(params.sessionId, turnIds)
      const items = withHistorySpeakers(repository.database, params.sessionId, page.items)
      return toJson({ ...page, items: items.map(wireEvent), directorRuns })
    },
    'message.delete': value => {
      const { sessionId, messageId, scope } = rpcMethods['message.delete'].params.parse(value)
      return service.configureWhileIdle(sessionId, async () => new MessageDeletion(repository).remove(sessionId, messageId, scope)).then(toJson)
    },
    'message.reply.read': value => {
      const { sessionId, messageId } = rpcMethods['message.reply.read'].params.parse(value)
      return toJson(new MessageDeletion(repository).readReply(sessionId, messageId))
    },
  }
  return { ...inputRecoveryRoutes(repository, service), ...Object.fromEntries(Object.entries(handlers).map(([method, handler]) => {
    if (!Object.hasOwn(rpcMethods, method)) throw new Error(`Missing session RPC contract: ${method}`)
    const contract = rpcMethods[method as keyof typeof rpcMethods]
    return [method, contractHandler(contract, (input, signal) => handler(toJson(input), signal))]
  })) }
}
