import { z } from 'zod'
import { toJson, type MemoInput } from '@eden/api'

export const goalPlan = z
  .object({
    start: z.iso.date(),
    end: z.union([z.iso.date(), z.literal('')]).default(''),
    days: z.array(z.number().int().min(0).max(6)).min(1).max(7).default([1, 2, 3, 4, 5, 6, 0]),
    target: z.string().trim().max(600).default(''),
  })
  .strict()
const goalSchema = goalPlan.extend({
  // Retain historical stages when editing or checking in on a legacy goal.
  stages: z.array(z.object({ title: z.string(), done: z.boolean().default(false), date: z.string().optional() })).optional(),
  checks: z.array(z.iso.date()).max(3660).default([]),
  taskDay: z.union([z.literal(''), z.iso.date()]).default(''),
  tasksDone: z.array(z.number().int().min(0).max(599)).max(300).default([]),
  paused: z.boolean().default(false),
  draft: z.boolean().default(false),
})
function storedGoal(input: MemoInput) {
  const meta = input.metadata
  if (!meta || typeof meta !== 'object' || Array.isArray(meta) || !Object.hasOwn(meta, 'edenGoal')) return
  // Read older plans without reintroducing the retired notification settings.
  const raw = meta.edenGoal
  const plan = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? Object.fromEntries(Object.entries(raw).filter(([key]) => !['times', 'mode', 'review'].includes(key)))
    : raw
  return goalSchema.parse(plan)
}

export function goalOf(input: MemoInput) {
  const g = storedGoal(input)
  if (!g) return
  if (g.end && g.end < g.start) throw Error('结束日期不能早于开始日期')
  if (new Set(g.days).size !== g.days.length)
    throw Error('执行日重复')
  if (new Set(g.checks).size !== g.checks.length || g.checks.some((day) => day > localDay(new Date())))
    throw Error('打卡日期无效')
  return g
}
export function localDay(date: Date) {
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-')
}
export function prepareGoal(input: MemoInput, current?: MemoInput) {
  const g = goalOf(input)
  if (!g) return
  if (input.kind !== 'todo') throw Error('长期目标必须保留待办类型')
  const today = localDay(new Date())
  const prior = current && goalOf(current)
  if (prior?.stages?.length) g.stages = prior.stages
  else if (g.stages?.length) throw Error('长期目标不再支持新增阶段')
  else delete g.stages
  if (g.checks.includes(today)) {
    g.taskDay = today
    g.tasksDone = g.target.split('\n').filter(line => line.trim()).map((_, index) => index)
  } else if (prior?.checks.includes(today) && g.tasksDone.length === prior.tasksDone.length) {
    g.tasksDone = []
  }
  normalizeGoal(input, g)
}

// On reads, remove obsolete reminder fields without recalculating today's check-in.
export function normalizeGoal(input: MemoInput, g = storedGoal(input)) {
  if (!g) return
  input.metadata = { ...(input.metadata as Record<string, import('@eden/api').JsonValue>), edenGoal: toJson(g) }
  input.repeatRule = ''
  input.dueAt = null
  input.priority = 'normal'
  input.remindAt = null
  input.snoozedUntil = null
}
export function inboxOnly(input: MemoInput) {
  const meta = input.metadata
  const inbox = meta && typeof meta === 'object' && !Array.isArray(meta) && meta.edenInboxOnly === true
  return (!input.relatedSessionId || !!inbox) && input.delivery?.channel === 'app'
}
