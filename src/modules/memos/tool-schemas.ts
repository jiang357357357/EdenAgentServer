import { z } from 'zod'
import { goalPlan } from './goals.ts'
import { stepsSchema,advanceSchema } from './plans.ts'
import { memoCreateSchema, memoIdSchema, memoIntegerSchema, memoListSchema, memoUpdateSchema, memoPageRequestSchema } from '@eden/api'

const timestamp = z.union([memoIntegerSchema, z.string().refine(value => Number.isFinite(Date.parse(value)), 'Expected an ISO date').transform(value => Date.parse(value))])
const create = memoCreateSchema.omit({ relatedSessionId: true, metadata: true }).extend({ remindAt: timestamp.nullable().optional(), dueAt: timestamp.nullable().optional() })
const due = z.object({ before: timestamp.optional(), limit: memoListSchema.shape.limit }).strict()
export const memoToolSchemas = {
  create_memo: create.extend({ goal: goalPlan.optional(), steps:stepsSchema.optional(), advanceMinutes:advanceSchema.optional() }),
  create_reminder: create.omit({ kind: true }).extend({ remindAt: timestamp, advanceMinutes:advanceSchema.optional() }),
  list_memos: memoListSchema,
  list_memos_page: memoPageRequestSchema,
  list_due_memos: due,
  update_memo: memoUpdateSchema.omit({expectedUpdatedAt:true}).extend({ patch: memoUpdateSchema.shape.patch.omit({ metadata: true }),
    steps:stepsSchema.optional(),advanceMinutes:advanceSchema.optional(),
    checkInToday:z.boolean().optional(), pauseGoal:z.boolean().optional() }),
  complete_memo: memoIdSchema,
  archive_memo: memoIdSchema,
  snooze_memo: memoIdSchema.extend({ until: timestamp.optional(), minutes: z.number().int().min(1).max(525600).optional() })
    .refine(input => input.until !== undefined || input.minutes !== undefined, 'until or minutes is required'),
  get_next_memo_wake: z.object({ after: timestamp.optional() }).strict(),
}
export type MemoToolName = keyof typeof memoToolSchemas
