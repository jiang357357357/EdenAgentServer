import { rpcMethods, toJson } from '@eden/api'
import { contractHandler } from './contract-handler.ts'
import type { JsonValue } from '@eden/api'
import type { ModelService } from '../../modules/models/index.ts'
import type { SessionService } from '../../modules/sessions/index.ts'
import type { MonBindingService } from '../../modules/mon/index.ts'

export function modelRoutes(models: ModelService, sessions: SessionService, mon?: MonBindingService): Record<string, (value: JsonValue) => JsonValue | Promise<JsonValue>> {
  return {
    'model.effort.read': contractHandler(rpcMethods['model.effort.read'], input => {
      sessions.repository.readMetadata(input.sessionId)
      return models.effort(input.sessionId, input.actorId)
    }),
    'model.effort.set': contractHandler(rpcMethods['model.effort.set'], input => sessions.configureWhileIdle(input.sessionId, async () => {
      const session = sessions.repository.read(input.sessionId)
      if (session.status !== 'active' || session.executionStatus !== 'idle') throw new Error('请等待当前会话空闲后调整推理强度。')
      return models.effort(input.sessionId, input.actorId, input)!
    })),
    'model.context.read': contractHandler(rpcMethods['model.context.read'], input => {
      sessions.repository.read(input.sessionId)
      return models.contextInfo(input.sessionId)
    }),
    'model.context.set': contractHandler(rpcMethods['model.context.set'], input => sessions.configureWhileIdle(input.sessionId, async () => {
      const session = sessions.repository.read(input.sessionId)
      if (session.status !== 'active') throw new Error('请在活动会话中修改上下文上限。')
      if (session.executionStatus !== 'idle') throw new Error('请等待当前会话的回答及排队消息结束后再保存。')
      return models.setContextLimit(input.sessionId, input.contextWindow, input.expectedModelKey, input.expectedRevision)
    })),
    ...(mon ? {
      'model.mon.children.list': contractHandler(rpcMethods['model.mon.children.list'], input => mon.childProfiles(input.sessionId)),
      'model.mon.children.catalog': contractHandler(rpcMethods['model.mon.children.catalog'], input => mon.childCatalog(input.sessionId)),
      'model.mon.children.bind': contractHandler(rpcMethods['model.mon.children.bind'], input => mon.bindChildProfile(input.sessionId, input.entityId, input.expectedRevision)),
      'model.mon.children.remove': contractHandler(rpcMethods['model.mon.children.remove'], input => mon.removeChildProfile(input.sessionId, input.key, input.expectedRevision)),
    } : {}),
    'model.local.profiles.list': contractHandler(rpcMethods['model.local.profiles.list'], () => models.localProfiles().list()),
    'model.local.profiles.save': contractHandler(rpcMethods['model.local.profiles.save'], input => models.localProfiles().save(input.model, input.expectedRevision)),
    'model.local.profiles.remove': contractHandler(rpcMethods['model.local.profiles.remove'], input => models.localProfiles().remove(input.key, input.expectedRevision)),
    'model.pricing.read': contractHandler(rpcMethods['model.pricing.read'], input => {
      sessions.repository.read(input.sessionId)
      if (!models.pricing) throw new Error('Model pricing storage is unavailable')
      return models.pricing.read(models.pricingModel(input))
    }),
    'model.pricing.set': contractHandler(rpcMethods['model.pricing.set'], input => {
      sessions.repository.read(input.selection.sessionId)
      if (!models.pricing) throw new Error('Model pricing storage is unavailable')
      return models.pricing.set(models.pricingModel(input.selection), input.expectedModelKey, input.expectedRevision, input.rates, input.note)
    }),
    'model.read': contractHandler(rpcMethods['model.read'], params => {
      const participants = params.sessionId ? sessions.repository.read(params.sessionId).participants : undefined
      return toJson(models.read(params.sessionId ?? undefined, participants))
    }),
    ...(mon ? { 'model.catalog': contractHandler(rpcMethods['model.catalog'], input => mon.catalog(input)) } : {}),
    ...(mon ? { 'model.options': contractHandler(rpcMethods['model.options'], input => mon.options(input)) } : {}),
    ...(mon ? { 'model.select': contractHandler(rpcMethods['model.select'], input => mon.select(input)) } : {}),
    ...(mon ? { 'mon.operation.list': contractHandler(rpcMethods['mon.operation.list'], input => mon.listOperations(input)) } : {}),
  }
}
