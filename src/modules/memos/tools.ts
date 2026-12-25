import { z } from 'zod'
import { goalOf,localDay } from './goals.ts'
import { toolPlan,toolPatch } from './plans.ts'
import { memoCreateSchema, toJson } from '@eden/api'
import type { JsonValue, MemoInfo } from '@eden/api'
import type { RuntimeTool } from '@eden/runtime-pi'
import type { PermissionService } from '../permissions/index.ts'
import type { MemoRepository } from './repository.ts'
import { memoToolSchemas as schemas } from './tool-schemas.ts'
import type { MemoToolName } from './tool-schemas.ts'
import { memoToolDescription } from '../../model-prompts/tool-descriptions.ts'

export function memoTools(repository: MemoRepository, permissions: PermissionService, sessionId: string, turnId: string): RuntimeTool[] {
  return (Object.keys(schemas) as MemoToolName[]).map(name => ({
    name, revision: 'eden.memo.v1', executionMode: 'sequential',
    description: memoToolDescription(name),
    parameters: toJson(z.toJSONSchema(schemas[name], { io: 'input' })) as Record<string, JsonValue>,
    async execute(raw, context) {
      context.signal.throwIfAborted()
      const input = schemas[name].parse(raw)
      if (name === 'list_memos_page') return toJson(repository.page(schemas.list_memos_page.parse(input)))
      if (name === 'list_memos') {
        const value = schemas.list_memos.parse(input)
        return toJson(repository.list(value.limit, value.query))
      }
      if (name === 'list_due_memos') {
        const value = schemas.list_due_memos.parse(input)
        return toJson(repository.due(value.before, value.limit))
      }
      if (name === 'get_next_memo_wake') {
        const value = schemas.get_next_memo_wake.parse(input)
        const memo = repository.next(value.after)
        return toJson({ nextWakeAt: memoWakeAt(memo), memo })
      }
      const previous = 'id' in input ? repository.read(input.id) : undefined
      await permissions.request({ ...context, sessionId, turnId }, 'memo.write', String(previous?.id ?? 'new'),
        toJson({ action: name, input, previous: previous ?? null }))
      context.signal.throwIfAborted()
      return toJson(mutate(repository, name, input, previous, sessionId, `${sessionId}:${turnId}:${context.callId}`, turnId))
    },
  }))
}

function mutate(repository: MemoRepository, name: MemoToolName, input: unknown, previous: MemoInfo | undefined, sessionId: string, operationKey: string, turnId: string): MemoInfo {
  if (name === 'create_memo' || name === 'create_reminder') {
    const {goal,steps,advanceMinutes,...value} = schemas.create_memo.parse(input)
    if (goal) return repository.create(memoCreateSchema.parse({...value,kind:'todo',status:'active',relatedSessionId:sessionId,
      metadata:{edenGoal:{...goal,checks:[],paused:false,draft:true}}}),operationKey,turnId)
    const item=memoCreateSchema.parse({ ...value, relatedSessionId: sessionId, ...(name === 'create_reminder' ? { kind: 'reminder' } : {}) })
    item.metadata=toolPlan(item,steps,advanceMinutes)
    return repository.create(item,operationKey,turnId)
  }
  if (!previous) throw new Error('修改备忘需要一个现有备忘')
  if (name === 'snooze_memo') {
    const value = schemas.snooze_memo.parse(input)
    return repository.update(previous.id, { snoozedUntil: value.until ?? Date.now() + value.minutes! * 60000, status: 'active' }, previous.updatedAt)
  }
  if (name === 'update_memo') return updatePlan(repository,previous,input)
  return repository.update(previous.id, { status: name === 'complete_memo' ? 'done' : 'archived' }, previous.updatedAt)
}

function updatePlan(repository:MemoRepository,previous:MemoInfo,input:unknown) {
  const {patch,checkInToday,pauseGoal,steps,advanceMinutes}=schemas.update_memo.parse(input)
  if (checkInToday===undefined&&pauseGoal===undefined) return repository.update(previous.id,toolPatch(previous,patch,steps,advanceMinutes),previous.updatedAt)
  const goal=goalOf(previous)
  if (!goal||goal.draft||previous.status!=='active') throw Error('需要进行中的长期目标')
  if (checkInToday!==undefined) {
    const today=localDay(new Date())
    if (goal.paused||today<goal.start||goal.end&&today>goal.end) throw Error('当前不能打卡')
    goal.checks=goal.checks.filter(d=>d!==today)
    if (checkInToday) goal.checks.push(today)
  }
  if (pauseGoal!==undefined) goal.paused=pauseGoal
  const metadata=toJson({...previous.metadata as Record<string,JsonValue>,edenGoal:goal})
  return repository.update(previous.id,{...patch,metadata},previous.updatedAt)
}
function memoWakeAt(memo: MemoInfo | null | undefined) { return memo?.snoozedUntil ?? memo?.remindAt ?? memo?.dueAt ?? null }
