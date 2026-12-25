import { z } from 'zod'
import type { JsonValue, MemoInput } from '@eden/api'
import { nextMemoOccurrence } from './repeat.ts'

export const stepsSchema = z
  .array(z.object({ title: z.string().trim().min(1).max(200), done: z.boolean().default(false) }).strict())
  .max(60)
export const advanceSchema = z.array(z.number().int().min(1).max(10080)).max(6)
const scheduleSchema = z
  .object({ anchor: z.number().int().positive().max(8640000000000000), minutes: advanceSchema.min(1) })
  .strict()
function metadata(input: MemoInput) {
  const value = input.metadata
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}
export function advanced(input: MemoInput) {
  const schedule = metadata(input).edenSchedule
  return schedule === undefined ? undefined : scheduleSchema.parse(schedule)
}

// Compute each lead from the event's own calendar, so month-end events and overlapping leads stay aligned.
export function nextAlert(plan: z.infer<typeof scheduleSchema>, rule: string, after: number) {
  let result = Infinity
  for (const lead of [0, ...plan.minutes]) {
    const ms = lead * 60000
    const event = plan.anchor > after + ms ? plan.anchor : nextMemoOccurrence(rule, plan.anchor, after + ms)
    if (event !== null) result = Math.min(result, event - ms)
  }
  return Number.isFinite(result) ? result : null
}
export function preparePlan(input: MemoInput, current?: MemoInput) {
  const meta = metadata(input)
  if (meta.edenSteps !== undefined) meta.edenSteps = stepsSchema.parse(meta.edenSteps)
  const plan = advanced(input)
  if (!plan) return
  if (meta.edenGoal || new Set(plan.minutes).size !== plan.minutes.length) throw Error('提前提醒设置无效')
  const old = current && advanced(current)
  if (
    old &&
    old.anchor === plan.anchor &&
    input.repeatRule === current?.repeatRule &&
    String(old.minutes) === String(plan.minutes)
  ) {
    input.remindAt = current.remindAt
    return
  }
  input.snoozedUntil = null
  input.remindAt = nextAlert(plan, input.repeatRule, Date.now() - 1) ?? plan.anchor
}
export function toolPlan(input: MemoInput, steps?: z.infer<typeof stepsSchema>, minutes?: number[]) {
  const meta: Record<string, JsonValue> = { ...metadata(input) }
  if (steps) {
    if (input.kind !== 'todo' || meta.edenGoal) throw Error('子任务仅适用于普通待办')
    meta.edenSteps = steps
  }
  if (minutes?.length) {
    const anchor = input.remindAt ?? input.dueAt
    if (!anchor) throw Error('请设置事件时间或截止时间')
    meta.edenSchedule = { anchor, minutes }
  }
  return meta
}

function eventAnchor(previous: MemoInput, patch: import('@eden/api').MemoPatch) {
  if (patch.remindAt !== undefined) return patch.remindAt ?? patch.dueAt ?? previous.dueAt
  if (patch.dueAt !== undefined) return patch.dueAt
  return advanced(previous)?.anchor ?? previous.remindAt ?? previous.dueAt
}
export function toolPatch(
  previous: import('@eden/api').MemoInfo,
  patch: import('@eden/api').MemoPatch,
  steps?: z.infer<typeof stepsSchema>,
  minutes?: number[],
) {
  const old = advanced(previous)
  const changed = patch.remindAt !== undefined || patch.dueAt !== undefined
  if (!steps && !minutes && !(old && changed)) return patch
  if (goalMetadata(previous)) throw Error('长期目标不支持待办子任务')
  const anchor = eventAnchor(previous, patch)
  const input = { ...previous, kind: patch.kind ?? previous.kind, remindAt: anchor, dueAt: null }
  const leads = minutes ?? old?.minutes
  const meta = toolPlan(input, steps, leads)
  if (!leads?.length) delete meta.edenSchedule
  return { ...patch, metadata: meta, ...(old && !leads?.length ? { remindAt: anchor } : {}) }
}
function goalMetadata(input: MemoInput) {
  return metadata(input).edenGoal
}
