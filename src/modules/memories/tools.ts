import { saveShared, type CharacterBank } from './character-bank.ts'
import { z } from 'zod'
import { memoryKindSchema, toJson, redactCredentialJson } from '@eden/api'
import type { JsonValue } from '@eden/api'
import type { RuntimeTool } from '@eden/runtime-pi'
import type { PermissionService } from '../permissions/index.ts'
import type { MemoryRepository } from './repository.ts'
import type { MemoryScopes } from './scope.ts'
import { selectMemories } from './recall.ts'
import { validUntil } from './retrieval.ts'
import { memoryContent } from './content.ts'
import { memoryModelResult, memoryApprovalRecord } from './safe-record.ts'
import { memoryToolDescription } from '../../model-prompts/tool-descriptions.ts'

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
const schemas = {
  remember_memory: z.object({ shared: z.boolean().optional().describe('单角色应用聊天默认写入聊天和电话共享库；用户明确要求仅本地时设为 false'), content: z.string().min(1).max(16000), kind: memoryKindSchema.default('fact') }).strict(),
  search_memories: z.object({ shared: z.boolean().optional(), recordId: id.optional(),
    offset: z.number().int().min(0).max(100000).default(0), query: z.string().max(1000).default(''), limit: z.number().int().min(1).max(100).default(20) }).strict(),
  update_memory: z.object({ shared: z.boolean().optional(), id, content: z.string().min(1).max(16000), kind: memoryKindSchema.optional() }).strict(),
  forget_memory: z.object({ shared: z.boolean().optional(), id }).strict(),
}
type Name = keyof typeof schemas
interface Owner { sessionId: string; turnId: string; actorId: string | number | undefined; agentPath?: string }

export function memoryTools(repository: MemoryRepository, scopes: MemoryScopes, permissions: PermissionService, owner: Owner, sharedBank?: CharacterBank): RuntimeTool[] {
  return (Object.keys(schemas) as Name[]).map(name => ({
    name, revision: 'eden.memory.v2', executionMode: 'sequential',
    auditInput: input => redactCredentialJson(toJson(input), repository.credentialValues()),
    description: memoryToolDescription(name),
    parameters: toJson(z.toJSONSchema(schemas[name], { io: 'input' })) as Record<string, JsonValue>,
    async execute(raw, context) {
      context.signal.throwIfAborted()
      const { scope, shared } = scopes.access(owner.sessionId, owner.turnId, owner.actorId)
      const bank = shared ? sharedBank : undefined
      const access = { repository, scopes, owner, scope, bank, context }
      if (name === 'search_memories') return search(access, raw)
      if (owner.agentPath && owner.agentPath !== '/root') throw new Error('子智能体只能搜索长期记忆')
      const change = await prepareWrite(access, name, raw)
      await approveWrite(access, permissions, change)
      return applyWrite(access, change)
    },
  }))
}

interface Access {
  repository: MemoryRepository
  scopes: MemoryScopes
  owner: Owner
  scope: ReturnType<MemoryScopes['current']>
  bank: CharacterBank | undefined
  context: Parameters<RuntimeTool['execute']>[1]
}

async function search({ owner, scope, scopes, bank, context, repository }: Access, raw: unknown) {
  const root = !owner.agentPath || owner.agentPath === '/root'
  const input = schemas.search_memories.parse(raw)
  if (input.offset && (input.recordId || input.query.trim())) throw new Error('仅浏览列表时支持翻页')
  if (input.shared ?? Boolean(bank && !input.recordId && root)) {
    if (!bank || !root) throw new Error('当前会话不可读取共享记忆')
    const result = await bank(owner.sessionId, owner.actorId, scope.scopeKey, {
      action: 'lookup', query: input.query, limit: Math.min(20, input.limit), offset: input.offset,
      ...(input.recordId ? { id: input.recordId } : {}),
    }, context.signal)
    context.signal.throwIfAborted()
    const current = scopes.access(owner.sessionId, owner.turnId, owner.actorId)
    if (!result || !current.shared || current.scope.scopeKey !== scope.scopeKey) {
      throw new Error('当前会话不可读取共享记忆')
    }
    const { items } = z.object({ items: z.array(z.object({
      id, kind: z.string(), content: z.string(), updated: z.string(), core: z.boolean(),
    })).max(20) }).parse(result)
    return redactCredentialJson(items.map(({ updated, ...item }) =>
      ({ ...item, shared: true, updatedAt: updated })), repository.credentialValues())
  }
  return searchLocal(repository, scope, input)
}

function searchLocal(repository: MemoryRepository, scope: Access['scope'], input: z.output<typeof schemas.search_memories>) {
  const rows = input.recordId ? [repository.read(scope, input.recordId)] :
    repository.search(scope, input.query, input.limit, input.offset)
  const valid = (row: (typeof rows)[number]) => (validUntil(row) ?? Infinity) > Date.now()
  const hits = rows.filter(valid)
  if (hits.length || !input.query.trim() || input.recordId) return hits.map(memoryModelResult)
  return selectMemories(repository.recallCandidates(scope).filter(valid), input.query)
    .slice(0, input.limit).map(memoryModelResult)
}

async function prepareWrite({ owner, scope, bank, context, repository }: Access, name: Exclude<Name, 'search_memories'>, raw: unknown) {
  const input = schemas[name].parse(raw)
  if (input.shared && !bank) throw new Error('当前会话不可共享角色记忆')
  const content = 'content' in input ? memoryContent(input.content, repository.credentialValues()) : undefined
  const shared = input.shared ?? (name === 'remember_memory' && !!bank)
  const previous = 'id' in input && !shared ? repository.read(scope, input.id) : undefined
  const target = 'id' in input ? input.id : 'new'
  const remote = shared && bank && 'id' in input ? z.object({
    items: z.array(z.object({ id, content: z.string(), kind: z.string(), updated: z.string() })).length(1),
  }).parse(await bank(owner.sessionId, owner.actorId, scope.scopeKey,
    { action: 'lookup', id: input.id }, context.signal)).items[0] : undefined
  return { name, input, content, shared, previous, target, remote }
}

type Change = Awaited<ReturnType<typeof prepareWrite>>

async function approveWrite({ owner, scope, scopes, context }: Access, permissions: PermissionService, change: Change) {
  const { name, input, content, shared, previous, target, remote } = change
  await permissions.request({ ...context, sessionId: owner.sessionId, turnId: owner.turnId }, 'memory.write',
    `character:${scope.scopeKey}:memory:${shared ? 'shared:' : ''}${target}`, toJson({ action: name, scope, input: { ...input, ...(shared ? { shared: true } : {}), ...(content ? { content } : {}) }, previous: previous ? memoryApprovalRecord(previous) : remote ?? null }))
  context.signal.throwIfAborted()
  const current = scopes.access(owner.sessionId, owner.turnId, owner.actorId)
  if ((shared && !current.shared) || current.scope.scopeKey !== scope.scopeKey) throw new Error('记忆范围在审批期间发生变化，请重新提交')
}

async function applyWrite(access: Access, change: Change) {
  const { repository, owner, scope, context, bank } = access
  const { name, input, content, shared, previous, remote } = change
  if (name === 'remember_memory') {
    const parsed = schemas.remember_memory.parse(input)
    if (shared && bank) {
      const ids = await saveShared(bank, owner.sessionId, owner.actorId, scope.scopeKey,
        [{ content: content!, kind: parsed.kind }], context.signal)
      return { id: ids[0]!, shared: true, content: content!, kind: parsed.kind }
    }
    return memoryModelResult(repository.create(scope, content!, parsed.kind, owner.sessionId, { source: 'explicit_tool', agentCharacterId: scope.scopeKey }))
  }
  if (remote && bank) return updateShared(access, change, bank, remote)
  if (name === 'forget_memory') { repository.forget(scope, previous!.id, previous!.updatedAt); return { deleted: true } }
  const parsed = schemas.update_memory.parse(input)
  return memoryModelResult(repository.update(scope, previous!.id, previous!.updatedAt, content!, parsed.kind))
}

async function updateShared({ repository, owner, scope, context }: Access, change: Change, bank: CharacterBank, remote: NonNullable<Change['remote']>) {
  const { name, input, content } = change
  const kind = 'kind' in input ? input.kind : undefined
  const result = await bank(owner.sessionId, owner.actorId, scope.scopeKey, {
    action: name === 'forget_memory' ? 'forget' : 'update', id: remote.id, updated: remote.updated,
    ...(content ? { content } : {}), ...(kind ? { kind: kind === 'decision' ? 'plan' : kind === 'procedure' ? 'fact' : kind } : {}),
  }, context.signal)
  if (!result) throw new Error('共享记忆更新失败')
  return redactCredentialJson(result, repository.credentialValues())
}
