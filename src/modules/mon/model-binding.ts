import { recentSharedTopics } from '../sessions/index.ts'
import { prepareLegacyIdentity } from './legacy-identity.ts'
import { readOwnerQqHistory } from './contact-history.ts'
import { fileTarget, type FriendSelection } from './qq-file-delivery.ts'
import { deliverOwnerQq, ownerQqTarget } from './qq-contact.ts'
import { qqChannelReadiness } from './qq-bot-readiness.ts'
import { deliverOwnerQqFile, type OwnerQqFile } from './qq-file-delivery.ts'
import { deliverOwnerEmail } from './email-contact.ts'
import { synthesizeMonSpeech } from './speech.ts'
import { NativeCatalog } from './native-catalog.ts'
import { prepareNativeSpeech, type Synthesize } from './native-speech.ts'
import type { VoiceSynthesizeInput } from '@eden/api'
import { MonClient, MonHttpError } from '@eden/integrations'
import { toJson } from '@eden/api'
import type { JsonValue, MonOperationQuery, ModelSelectionTarget, AssistantTarget } from '@eden/api'
import type { ModelService } from '../models/index.ts'
import type { SessionService } from '../sessions/index.ts'
import { loadMonCatalog, type CheckedModel } from './model-catalog.ts'
import { coreEntities, participantCharacterId, resolveCoreModel } from './model-schema.ts'
import { prepareModelSelection } from './model-selection.ts'
import { MonOperationRepository } from './operation-repository.ts'
import { sessionCatalog } from './binding-catalog.ts'
import { assistantCatalog, assistantSummary, resolveAssistantTarget } from './assistant-catalog.ts'
import { selectionTarget } from './selection-target.ts'
import { MonConnectionRepository } from './connection-repository.ts'
import { issueEsp32Command } from './esp32-command.ts'
import { MonClientFactory } from './client-factory.ts'
import type { MonServiceIdentity } from '@eden/integrations'
import { currentAccount, type Account } from '../accounts/index.ts'

interface CatalogRequest { coreBaseUrl: string; coreToken: string; sessionId?: string | null | undefined; serviceCredential?: boolean }

export class MonBindingService {
  private readonly controllers = new Set<AbortController>()
  private readonly tasks = new Set<Promise<JsonValue>>()
  private readonly bindingReads = new Map<string, { owner: string | undefined; params: CatalogRequest; task: Promise<JsonValue> }>()
  private readonly connections: MonConnectionRepository | undefined
  private closed = false
  private selectionTail: Promise<void> = Promise.resolve()
  private readonly operations: MonOperationRepository
  private readonly clients: MonClientFactory
  readonly nativeChannel?: MonClientFactory['channel']
  constructor(private readonly models: ModelService, private readonly sessions: SessionService, identity?: MonServiceIdentity, account?: Account,
    store?: import('../accounts/index.ts').IdentityStore) {
    sessions.repository.database.connection.prepare("UPDATE mon_contact_deliveries SET state='unknown',error='Host restarted before contact receipt confirmation' WHERE state='running'").run()
    this.operations = new MonOperationRepository(sessions.repository)
    this.connections = sessions.repository.origin === 'mon' ? new MonConnectionRepository(sessions.repository.database) : undefined
    this.clients = new MonClientFactory(sessions.repository, identity, account,
      (id, base, previous, next) => this.models.monChildProfiles().renewCredential(id, base, previous, next), store)
    if (store) this.nativeChannel=this.clients.channel.bind(this.clients)
  }

  async catalog(params: CatalogRequest): Promise<JsonValue> {
    const id = params.sessionId
    const load = () => this.run(params, signal => this.load(params, signal))
    if (!id || this.closed) return load()
    const owner = currentAccount()?.key
    const active = this.bindingReads.get(id)
    if (active) {
      if (active.owner === owner && active.params.coreBaseUrl === params.coreBaseUrl &&
          active.params.coreToken === params.coreToken && active.params.serviceCredential === params.serviceCredential)
        return active.task
      return load()
    }
    const task = load()
    this.bindingReads.set(id, { owner, params, task })
    try { return await task }
    finally { this.bindingReads.delete(id) }
  }

  async options(params: CatalogRequest): Promise<JsonValue> {
    return this.run(params, async signal => {
      const sessionId = params.sessionId ?? undefined
      if (sessionId && this.sessions.repository.read(sessionId).executionStatus !== 'idle')
        throw new Error('Wait for the session to become idle before configuration')
      await this.verify(params, signal)
      return sessionCatalog(this.clients.directory(params), signal, this.sessions.repository, this.models, sessionId)
    }, true)
  }

  /** Revalidate the source account connection before binding a newly created background context. */
  async backgroundCatalog(sourceId: string, targetId: string): Promise<JsonValue> {
    const source = this.sessions.repository.read(sourceId), target = this.sessions.repository.read(targetId)
    if (source.runtimeOrigin !== target.runtimeOrigin) throw new Error('Background model binding requires the same world')
    if (target.purpose !== 'self_awake' || this.sessions.repository.ownership.owner(sourceId) !== this.sessions.repository.ownership.owner(targetId))
      throw new Error('Background model binding requires the same account')
    const connection = this.connections?.read(sourceId)
    if (!connection) throw new Error('请先确认当前会话的 Core 模型连接，再设置角色自醒')
    const service = this.sessions.repository.database.connection.prepare('SELECT enabled FROM mon_service_credentials WHERE session_id=?').get(sourceId)?.enabled === 1
    return this.catalog({ ...connection, sessionId: targetId, serviceCredential: service })
  }
  listOperations(params: MonOperationQuery): JsonValue[] {
    if (this.closed) throw new Error('Mon integration is shutting down')
    if (this.sessions.repository.origin !== 'mon') throw new Error('Mon operations are only available in Mon')
    if (params.sessionId) this.sessions.repository.read(params.sessionId)
    return this.operations.list(params)
  }

  childProfiles(sessionId: string) {
    this.sessions.repository.read(sessionId)
    return this.models.monChildProfiles().list(sessionId)
  }
  removeChildProfile(sessionId: string, key: string, revision: string) {
    this.sessions.repository.read(sessionId)
    return this.models.monChildProfiles().remove(sessionId, key, revision)
  }
  async childCatalog(sessionId: string) {
    const connection = this.connections?.read(sessionId)
    if (!connection) throw new Error('Refresh the parent model catalogue to bind Mon Core first')
    return this.run({ ...connection, sessionId }, async signal => {
      const entities = coreEntities(await this.assistantClient(sessionId).getCollection('/api/ai/entities/', signal))
      return toJson(entities.filter(entity => entity.status === 'active').map(entity => ({ entityId: String(entity.id),
        key: `${entity.vendor}/${entity.ai_model}`, label: entity.ai_name || entity.ai_model })))
    })
  }
  async bindChildProfile(sessionId: string, entityId: string | number, expectedRevision: string | null) {
    const connection = this.connections?.read(sessionId)
    if (!connection) throw new Error('Refresh the parent model catalogue to bind Mon Core first')
    return this.run({ ...connection, sessionId }, async signal => {
      const profiles = this.models.monChildProfiles(), hash = profiles.captureConnection(sessionId)
      const binding = resolveCoreModel(await this.assistantClient(sessionId).get(`/api/ai/entities/${encodeURIComponent(String(entityId))}/`, signal, 'model'))
      signal.throwIfAborted()
      if (String(binding.entityId) !== String(entityId)) throw new Error('Mon child model detail identity mismatch')
      return toJson(profiles.save(sessionId, binding, expectedRevision, hash))
    })
  }

  async select(params: CatalogRequest & { aiEntityId: string | number; target?: ModelSelectionTarget | undefined }): Promise<JsonValue> {
    return this.run(params, signal => {
      const task = this.selectionTail.then(() => this.applySelection(params, signal))
      this.selectionTail = task.then(() => undefined, () => undefined)
      return task
    })
  }

  private async applySelection(params: CatalogRequest & { aiEntityId: string | number; target?: ModelSelectionTarget | undefined }, signal: AbortSignal): Promise<JsonValue> {
      signal.throwIfAborted()
      const reconcile = await this.verify(params, signal)
      const client = this.clients.directory(params)
      const participants = params.sessionId ? this.sessions.repository.read(params.sessionId).participants : []
      const target = selectionTarget(params.target, params.sessionId ?? undefined, participants)
      const { selection, checked } = await prepareModelSelection(client, params.aiEntityId, target.characterId, signal, target.forceCharacter)
      signal.throwIfAborted()
      const operationId = this.operations.begin(params.sessionId ?? undefined, selection.endpoint, toJson({ coreBaseUrl: params.coreBaseUrl, body: selection.body, target: params.target ?? null }))
      try { await client.patch(selection.endpoint, toJson(selection.body), signal, 'model') }
      catch (error) {
        const rejected = error instanceof MonHttpError && [400, 401, 403, 404, 422].includes(error.status)
        if (!rejected) this.models.bind(params.sessionId ?? undefined, undefined)
        this.operations.finish(operationId, rejected ? 'failed' : 'unknown', rejected ? 'Mon rejected the selection request' : 'Mon selection response was not confirmed; inspect remote state before retrying')
        throw new Error(`Mon selection ${rejected ? 'was rejected' : 'outcome is unknown'} (${operationId}); refresh the catalogue before retrying`)
      }
      this.models.bind(params.sessionId ?? undefined, undefined)
      this.operations.finish(operationId, 'applied')
      return this.load(params, signal, reconcile, checked)
  }

  private async run(params: CatalogRequest, work: (signal: AbortSignal) => Promise<JsonValue>, readOnly = false): Promise<JsonValue> {
    if (this.closed) throw new Error('Mon integration is shutting down')
    if (this.sessions.repository.origin !== 'mon') throw new Error('Model catalogue is only available in Mon')
    const controller = new AbortController()
    this.controllers.add(controller)
    const load = () => work(controller.signal)
    const task = params.sessionId && !readOnly ? this.sessions.configureWhileIdle(params.sessionId, load) : load()
    this.tasks.add(task)
    try {
      const result = await task
      if (!readOnly) this.sessions.resumePending()
      return result
    }
    finally { controller.abort(); this.controllers.delete(controller); this.tasks.delete(task) }
  }

  private async verify(params: CatalogRequest, signal: AbortSignal) {
    await this.clients.validateConnection(params, signal, params.serviceCredential === true)
    return prepareLegacyIdentity(this.sessions.repository.database, params.sessionId ?? undefined, params.coreBaseUrl,
      params.coreToken, signal, () => this.clients.directory(params))
  }

  private async load(params: CatalogRequest, signal: AbortSignal, verified?: () => void, checked?: CheckedModel): Promise<JsonValue> {
    const sessionId = params.sessionId ?? undefined
    const reconcileIdentity = verified ?? await this.verify(params, signal)
    const saveConnection = () => {
      reconcileIdentity()
      if (sessionId) {
        this.connections!.saveInTransaction(sessionId, { coreBaseUrl: params.coreBaseUrl, coreToken: params.coreToken })
        this.clients.bindService(sessionId, params, params.serviceCredential === true)
      }
    }
    return sessionCatalog(this.clients.directory(params), signal, this.sessions.repository, this.models, sessionId, saveConnection, checked)
  }

  private characterId(sessionId: string | undefined): string | number | undefined {
    const participants = sessionId ? this.sessions.repository.read(sessionId).participants : []
    if (participants.length > 1) throw new Error('Multi-actor model binding is not migrated yet')
    return participants.length ? participantCharacterId(participants[0]) : undefined
  }

  readContactHistory(sessionId: string, raw: unknown, signal: AbortSignal) {
    return readOwnerQqHistory(this.assistantClient(sessionId), raw, signal)
  }

  recentConversation(sessionId: string) {
    const session = this.sessions.repository.read(sessionId)
    const author = session.participants[0] ?? {}
    return toJson({ source: 'latest_conversation', rounds: recentSharedTopics(this.sessions.repository.database, sessionId, author) })
  }

  async contactChannels(sessionId: string, signal: AbortSignal) {
    const client = this.assistantClient(sessionId)
    const results = await Promise.allSettled([ownerQqTarget(client, signal), client.get('/api/agent/external-email/status/', signal)])
    signal.throwIfAborted()
    const email = results[1].status === 'fulfilled' && results[1].value && typeof results[1].value === 'object'
      && !Array.isArray(results[1].value) ? results[1].value as Record<string, unknown> : {}
    return toJson({ qq: qqChannelReadiness(results[0]),
      email: { statusAvailable: results[1].status === 'fulfilled', available: email.ready === true && Boolean(email.default_to), replyReadable: false },
      desktop: { available: true, availabilityMeaning: 'persistent_queue_requires_running_desktop', deliveryTool: 'show_desktop_reminder', statusTool: 'get_desktop_reminder' },
      device: { availability: 'requires_device_discovery', discoveryTool: 'list_esp32_devices', statusTool: 'get_esp32_command_status', replyReadable: false } })
  }

  contactOwnerByQq(sessionId: string, raw: unknown, signal: AbortSignal) {
    return deliverOwnerQq(this.sessions.repository.database, this.assistantClient(sessionId), sessionId, raw, signal)
  }

  ownerQqFileTarget(sessionId: string, signal: AbortSignal, friend?: FriendSelection) {
    return fileTarget(this.assistantClient(sessionId), signal, friend)
  }

  sendOwnerQqFile(sessionId: string, input: OwnerQqFile, signal: AbortSignal) {
    return deliverOwnerQqFile(this.sessions.repository.database, this.assistantClient(sessionId), sessionId, input, signal)
  }

  contactOwnerByEmail(sessionId: string, raw: unknown, signal: AbortSignal) {
    return deliverOwnerEmail(this.sessions.repository.database, this.assistantClient(sessionId), sessionId, raw, signal)
  }

  listEsp32Devices(sessionId: string, signal: AbortSignal) {
    return this.assistantClient(sessionId).getCollection('/api/agent/devices/esp32/', signal)
  }

  async issueEsp32Command(sessionId: string, raw: JsonValue, signal: AbortSignal) {
    return issueEsp32Command(() => this.assistantClient(sessionId), raw, () => this.characterId(sessionId), signal)
  }

  esp32CommandStatus(sessionId: string, commandId: string, signal: AbortSignal) {
    return this.assistantClient(sessionId).get(`/api/agent/devices/esp32/commands/${encodeURIComponent(commandId)}/`, signal)
  }

  async realtimeSttSource(sessionId: string) {
    const client = this.assistantClient(sessionId)
    return client instanceof NativeCatalog ? client.recognitionProfile.bind(client) : client.freshRealtimeSttUrl()
  }

  async prepareSpeech(input:VoiceSynthesizeInput,signal:AbortSignal,synthesize:Synthesize) {
    const client = this.speechClient(input.sessionId)
    if (client instanceof NativeCatalog) return prepareNativeSpeech(client,this.operations,input,signal,synthesize)
    return undefined
  }

  private speechClient(sessionId:string) {
    const client = this.assistantClient(sessionId)
    const environment = this.sessions.repository.read(sessionId).environment
    if (environment && typeof environment === 'object' && !Array.isArray(environment) && environment.sessionPurpose === 'self_awake') {
      throw new Error('Background sessions do not support conversational speech')
    }
    return client
  }

  async synthesizeSpeech(input: VoiceSynthesizeInput, signal: AbortSignal) {
    return synthesizeMonSpeech(this.speechClient(input.sessionId), this.operations, input, signal)
  }

  async listAssistants(sessionId: string, signal: AbortSignal) {
    const client = this.assistantClient(sessionId)
    return (await assistantCatalog(client, signal)).map(assistantSummary)
  }

  async resolveAssistant(sessionId: string, target: AssistantTarget, signal: AbortSignal) {
    return resolveAssistantTarget(this.assistantClient(sessionId), target, signal)
  }

  private assistantClient(sessionId: string, credentialUpdated?: (token: string) => void): MonClient {
    if (this.closed) throw new Error('Mon integration is shutting down')
    this.sessions.repository.read(sessionId)
    const connection = this.connections?.read(sessionId)
    if (!connection) throw new Error('Refresh this session model catalogue to bind Mon credentials')
    return this.clients.create(sessionId, connection, credentialUpdated)
  }

  characterContext(sessionId: string, actorId?: string | number) {
    let expectedToken: string | undefined
    const client = this.assistantClient(sessionId, token => { expectedToken = token })
    const select = () => {
      const session = this.sessions.repository.read(sessionId)
      if (session.status !== 'active') throw new Error('Sticker operations require an active session')
      return session.participants.find(value => value && typeof value === 'object' && !Array.isArray(value)
        && (actorId === undefined ? session.participants.length === 1 : String(value.actorId) === String(actorId)))
    }
    const actor = select()
    if (!actor || typeof actor !== 'object' || Array.isArray(actor) || !/^[1-9]\d*$/.test(String(actor.characterId)))
      throw new Error('Current acting character is not bound')
    const characterId = Number(actor.characterId), connection = this.connections!.read(sessionId)!
    expectedToken ??= connection.coreToken
    return { characterId, client, assertCurrent: () => {
      const current = select(), active = this.connections!.read(sessionId)
      if (this.closed || !current || typeof current !== 'object' || Array.isArray(current)
        || String(current.characterId) !== String(characterId) || active?.coreBaseUrl !== connection.coreBaseUrl
        || active?.coreToken !== expectedToken) throw new Error('Character or Core connection changed during sticker operation')
    } }
  }

  async prepareHandoff(sessionId: string, characterId: string | number, signal: AbortSignal) {
    if (this.closed) throw new Error('Mon integration is shutting down')
    const connection = this.connections?.read(sessionId)
    if (!connection) return undefined
    const result = await loadMonCatalog(this.clients.create(sessionId, connection), characterId, signal)
    if (!result.binding) throw new Error('Target assistant has no active model')
    return { binding: result.binding, visionBinding: result.visionBinding }
  }

  async close(): Promise<void> {
    this.closed = true
    this.clients.close()
    for (const controller of this.controllers) controller.abort()
    await Promise.allSettled(this.tasks)
  }
}
