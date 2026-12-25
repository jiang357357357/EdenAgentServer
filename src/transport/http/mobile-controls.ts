import { createHash } from 'node:crypto'
import { modelSelectionTargetSchema, permissionModeSchema, sessionTitleSchema } from '@eden/api'
import { MonClient, MonHttpError, MonServiceCredentials, type MonServiceIdentity } from '@eden/integrations'
import { z } from 'zod'
import type { AccountRuntimes } from '../../bootstrap/account-runtimes.ts'
import { serviceCredentials, accountKey, type IdentityStore } from '../../modules/accounts/index.ts'
import { NativeCatalog, assistantCatalog, assistantParticipant, assistantSummary, parseCoreAssistant, resolveAssistantTarget } from '../../modules/mon/index.ts'
import type { SessionService, SessionSummary } from '../../modules/sessions/index.ts'
import { BodyError } from './blob-body.ts'
import { record } from './mobile-messages.ts'

export const mobileControlsScope = 'mobile:sessions:controls'
const entityId = z.string().min(1).max(200)
const sessionManagementSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('rename'), title: sessionTitleSchema.shape.title.trim().min(1) }).strict(),
  z.object({ action: z.literal('set_pinned'), pinned: z.boolean() }).strict(),
  z.object({ action: z.literal('set_archived'), archived: z.boolean() }).strict(),
  z.object({ action: z.literal('delete') }).strict(),
])
export const mobileControlsSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('assistants') }).strict(),
  z.object({ action: z.literal('set_duty'), character_id: entityId }).strict(),
  z.object({ action: z.literal('create'), request_id: z.uuid(), character_id: entityId.optional() }).strict(),
  z.object({ action: z.literal('permission'), mode: permissionModeSchema.optional() }).strict(),
  z.object({ action: z.literal('models') }).strict(),
  z.object({ action: z.literal('select_model'), entity_id: entityId, target: modelSelectionTargetSchema.optional() }).strict(),
  ...sessionManagementSchema.options,
])
type Control = z.infer<typeof mobileControlsSchema>
type SessionManagement = z.infer<typeof sessionManagementSchema>
type Runtime = Awaited<ReturnType<AccountRuntimes['get']>>
const accountActions = new Set<Control['action']>(['assistants', 'set_duty', 'create', 'permission'])

export function mobileSessionSummary({ id, title, pinned, archived }: SessionSummary) {
  return { id, title, pinned, archived }
}

function isSessionManagement(request: Control): request is SessionManagement {
  return request.action === 'rename' || request.action === 'set_pinned'
    || request.action === 'set_archived' || request.action === 'delete'
}

function visibleAppSession(service: SessionService, id: string, includeArchived = false) {
  const { repository } = service
  if (!repository.ownership.visible(id)) return null
  let session: SessionSummary
  try { session = repository.read(id) }
  catch (error) {
    if (error instanceof Error && error.message === 'Session not found') return null
    throw error
  }
  if (session.status !== 'active' || session.purpose !== 'user_chat' || session.sourceChannel !== 'app'
    || (!includeArchived && session.archived)) return null
  return session
}

async function manageSession(service: SessionService, session: SessionSummary, request: SessionManagement) {
  const { id } = session
  const { repository } = service
  switch (request.action) {
    case 'rename': return mobileSessionSummary(repository.rename(id, request.title))
    case 'set_pinned': return mobileSessionSummary(repository.setPinned(id, request.pinned))
    case 'set_archived': return mobileSessionSummary(repository.setArchived(id, request.archived))
    case 'delete':
      try { await service.endSession(id, 'deleted') }
      catch (error) {
        if (error instanceof Error && error.message === 'Session mutation already running')
          throw new BodyError(409, '会话正在保存，请稍后重试')
        throw error
      }
      return { id, deleted: true }
  }
}

function creationId(userId: string, requestId: string) {
  const hex = createHash('sha256').update(`eden.mobile.session:${userId}:${requestId}`).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

async function currentDuty(client: MonClient, signal: AbortSignal) {
  try { return parseCoreAssistant(await client.get('/api/agent/characters/current/', signal)) }
  catch (error) {
    if (error instanceof MonHttpError && error.status === 404) return null
    throw error
  }
}

async function dutyRoster(client: MonClient, signal: AbortSignal) {
  const [list, current] = await Promise.all([assistantCatalog(client, signal), currentDuty(client, signal)])
  return { assistants: list.map(assistantSummary).filter(item => item.character), duty_id: current?.id ?? null }
}

async function setDuty(client: MonClient, characterId: string, signal: AbortSignal) {
  const { detail } = await resolveAssistantTarget(client, { characterId }, signal)
  await client.patch('/api/agent/settings/my/', { current_character: detail.id }, signal)
  const roster = await dutyRoster(client, signal)
  if (String(roster.duty_id) !== String(detail.id)) throw new BodyError(409, '值日生设置已更新，请重新打开名单确认')
  return roster
}

function modelControl({ sessions, mon }: Runtime['services'], id: string,
  connection: { coreBaseUrl: string; coreToken: string; serviceCredential: true },
  request: Extract<Control, { action: 'models' | 'select_model' }>) {
  const session = visibleAppSession(sessions, id)
  if (!session) return null
  if (session.executionStatus !== 'idle' || sessions.isRunning(id)) throw new BodyError(409, '请等待本轮回复结束')
  const input = { ...connection, sessionId: id }
  return request.action === 'models' ? mon.catalog(input)
    : mon.select({ ...input, aiEntityId: request.entity_id, target: request.target })
}

export class MobileControls {
  private readonly credentials: MonServiceCredentials
  private readonly creations = new Map<string, { characterId: string | undefined; task: Promise<ReturnType<typeof mobileSessionSummary>> }>()
  constructor(private readonly identity: MonServiceIdentity, private readonly store?:IdentityStore) {
    this.credentials = serviceCredentials(identity, new AbortController().signal,store)
  }

  async handle(runtime: Runtime, userId: string, sessionId: string | undefined, request: Control) {
    const { permissions, sessions } = runtime.services
    const sessionAction = !accountActions.has(request.action)
    if (sessionAction !== Boolean(sessionId)) throw new BodyError(400, '会话设置参数无效')
    if (request.action === 'permission')
      return { mode: request.mode === undefined ? permissions.mode() : permissions.setMode(request.mode) }
    if (userId !== this.identity.userId) throw new BodyError(403, '配对账号尚未配置桌面服务身份')
    if (isSessionManagement(request)) {
      const session = visibleAppSession(sessions, sessionId!, request.action === 'set_archived')
      return session ? manageSession(sessions, session, request) : null
    }
    const signal = AbortSignal.timeout(24_000)
    const connection = { coreBaseUrl: this.identity.coreBaseUrl, coreToken: await this.credentials.token(signal), serviceCredential: true } as const
    const coreBaseUrl = connection.coreBaseUrl
    const client = this.store
      ? new NativeCatalog(this.store,{userId,coreBaseUrl,key:accountKey(coreBaseUrl,userId)},connection.coreToken,this.credentials)
      : new MonClient(coreBaseUrl,connection.coreToken)
    switch (request.action) {
      case 'assistants':
        return dutyRoster(client, signal)
      case 'set_duty':
        return setDuty(client, request.character_id, signal)
      case 'create':
        return this.create(runtime, client, connection, request, creationId(userId, request.request_id), signal)
      case 'models':
      case 'select_model':
        return modelControl(runtime.services, sessionId!, connection, request)
    }
  }

  private create(runtime: Runtime, client: MonClient, connection: { coreBaseUrl: string; coreToken: string; serviceCredential: true },
    request: Extract<Control, { action: 'create' }>, id: string, signal: AbortSignal) {
    const pending = this.creations.get(id)
    if (pending) {
      if (pending.characterId !== request.character_id) throw new BodyError(409, '这次新建请求已用于另一位角色')
      return pending.task
    }
    const task = this.prepareSession(runtime, client, connection, request.character_id, id, signal)
    this.creations.set(id, { characterId: request.character_id, task })
    void task.finally(() => this.creations.delete(id)).catch(() => {})
    return task
  }

  private async prepareSession(runtime: Runtime, client: MonClient,
    connection: { coreBaseUrl: string; coreToken: string; serviceCredential: true }, characterId: string | undefined,
    id: string, signal: AbortSignal) {
    const { sessions, mon, models } = runtime.services
    const repo = sessions.repository
    const existing = Boolean(repo.ownership.owner(id))
    if (existing) {
      let previous
      try { previous = repo.read(id) }
      catch { throw new BodyError(409, '这次新建请求已结束，请再点一次「新建会话」') }
      if (previous.status !== 'active' || previous.archived)
        throw new BodyError(409, '这次新建的会话已关闭或归档')
      if (characterId !== undefined && String(record(previous.participants[0]).characterId) !== characterId)
        throw new BodyError(409, '这次新建请求已用于另一位角色')
      if (models.read(id, previous.participants).available) return mobileSessionSummary(previous)
    } else {
      const assistant = await currentDuty(client, signal)
      if (!assistant) throw new BodyError(409, '请先从右上角「更多」菜单设置值日生')
      if (characterId !== undefined && String(assistant.id) !== characterId)
        throw new BodyError(409, '桌面值日生已变化，请确认后新建')
      signal.throwIfAborted()
      repo.create('', [assistantParticipant(assistant)], null, undefined, id)
    }
    try {
      const bound = record(await mon.catalog({ ...connection, sessionId: id }))
      if (!bound.current) throw new BodyError(409, '当前值日生还没有可用模型')
      return mobileSessionSummary(repo.read(id))
    } catch (error) {
      if (!existing) await sessions.endSession(id, 'deleted')
      throw error
    }
  }
}
