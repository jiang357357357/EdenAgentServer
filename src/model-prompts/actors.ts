import { parseStoredIdentity } from '@eden/store'
import type { DirectorPlan, JsonValue } from '@eden/api'
import { directorBeatSchema, directorExecutionSchema, directorSceneSchema } from '@eden/api'
import { ATTACHMENT_INPUT_CONTEXT_PREFIX } from './runtime-context.ts'

export { SESSION_SYSTEM_RULES as ACTOR_SYSTEM_RULES } from './session.ts'

const LEGACY_TURN_PREFIX = '你正在参与多人会话。正文直接开始说话，不用姓名报幕。自然承接前序公开回复。\n\n请参考以下导演计划和近期对话：\n\n'
const ACTOR_TURN_PREFIX = '你正在参与多人会话。以自己的身份自然接话，避免重复已经完成的工作。正文直接开始说话，不用姓名报幕。\n\n'
function turnPrefix(content: string) {
  return [ACTOR_TURN_PREFIX, LEGACY_TURN_PREFIX].find(prefix => content.startsWith(prefix))
}
const erasedConfidence = /("confidence"\s*:\s*)(?:0\.)?\[(?:宿主标识已隐藏|已隐藏宿主内部标识)\]/g
const confidenceSentinel = 'eden.actor.legacy-confidence'
const sceneIdentity = directorSceneSchema.omit({ confidence: true })
const jsonObject = (value: JsonValue | undefined) => value && typeof value === 'object' && !Array.isArray(value) ? value : undefined

export interface ActorTurnEvidence {
  userMessage: string
  scene: Omit<DirectorPlan['scene'], 'confidence'>
  execution: DirectorPlan['execution']
  beat: DirectorPlan['beats'][number]
}

export function actorTurnInstruction(userText: string, plan: DirectorPlan, beatIndex: number, conversation: JsonValue[]): string {
  return ACTOR_TURN_PREFIX + JSON.stringify({ userMessage: userText, scene: plan.scene, execution: plan.execution,
    beat: plan.beats[beatIndex], recentConversation: conversation })
}

/** Rewrite only our stored actor instruction; preserve its user text and director plan. */
export function projectActorTurnHistory(content: string, project: (history: JsonValue[]) => JsonValue[]): string {
  return projectActorTurnContent(content, value => ({ ...value, recentConversation: project(value.recentConversation as JsonValue[]) }))
}

/** The wrapper and director schema belong to the host; redact only the decoded payload. */
export function projectActorTurnContent(content: string, project: (value: Record<string, JsonValue>) => JsonValue): string {
  if (!turnPrefix(content)) return content
  const { json, suffix } = actorTurnSource(content)
  const value = parseActorTurn(json)
  const confidence = jsonObject(value.scene)?.confidence
  const projected = project(value)
  const next = jsonObject(projected), scene = jsonObject(next?.scene)
  const protectedValue = scene && typeof confidence === 'number' && scene.confidence !== confidence
    ? { ...next, scene: { ...scene, confidence } } : projected
  return JSON.stringify(protectedValue) === JSON.stringify(value) ? content : turnPrefix(content)! + JSON.stringify(protectedValue) + suffix
}

/** Match the known corrupt numeric field and restore only that token. */
export function repairActorTurnConfidence(content: string, resolve: (evidence: ActorTurnEvidence) => number | undefined): string {
  if (!turnPrefix(content)) return content
  const { json, suffix } = actorTurnSource(content)
  const matches = [...json.matchAll(erasedConfidence)]
  if (!matches.length) return content
  if (matches.length !== 1 || json.includes(confidenceSentinel)) throw new Error('导演上下文置信度损坏位置不明确')
  const value = parseActorTurn(json.replace(erasedConfidence, `$1"${confidenceSentinel}"`))
  const { confidence, ...scene } = jsonObject(value.scene) ?? {}
  if (confidence !== confidenceSentinel || typeof value.userMessage !== 'string')
    throw new Error('旧脱敏占位符位于未知的导演上下文字段')
  const original = resolve({ userMessage: value.userMessage, scene: sceneIdentity.parse(scene),
    execution: directorExecutionSchema.parse(value.execution), beat: directorBeatSchema.parse(value.beat) })
  if (original === undefined || !Number.isFinite(original) || original < 0 || original > 1)
    throw new Error('导演上下文置信度损坏，缺少唯一匹配的导演记录')
  if (matches[0]![0].slice(matches[0]![1]!.length).startsWith('0.') && (original <= 0 || original >= 1))
    throw new Error('导演记录与损坏的置信度小数字面量不一致')
  return turnPrefix(content)! + json.replace(erasedConfidence, (_, prefix: string) => prefix + JSON.stringify(original)) + suffix
}

function actorTurnSource(content: string) {
  const source = content.slice(turnPrefix(content)!.length)
  // Host JSON escapes user newlines. Only the separately appended attachment
  // wrapper contains this literal separator outside that JSON value.
  const boundary = source.indexOf('\n\n' + ATTACHMENT_INPUT_CONTEXT_PREFIX)
  return { json: boundary < 0 ? source : source.slice(0, boundary), suffix: boundary < 0 ? '' : source.slice(boundary) }
}

function parseActorTurn(json: string): Record<string, JsonValue> {
  const value = parseStoredIdentity(json) as Record<string, JsonValue>
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Array.isArray(value.recentConversation)) {
    throw new Error('Stored actor instruction has invalid conversation history')
  }
  return value
}
