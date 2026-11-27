import type { JsonValue } from '@eden/api'
import { voiceCallInteraction } from '../foundation/turn-input-context.ts'

export const VOICE_CALL_GREETING = [
  '用户打来电话',
  '以自己的角色身份接起电话。结合最近聊天自然开口，用一两句简短口语回应来电，然后给用户留出说话的机会。',
  '只输出可以直接朗读的话，不写动作、旁白、角色名、Markdown 或通话状态。',
].join('\n')

export function voiceCallInstruction(metadata: JsonValue | undefined): string {
  const value = voiceCallInteraction(metadata)
  if (!value) return ''
  const spoken = '现在正在和用户进行实时语音通话。用户本轮的文字来自刚说完的话。用自然口语接话，优先用短句，避免朗读格式和动作旁白。'
  return typeof value.greeting === 'string' && value.greeting ? `${spoken}\n接通时的开场白是 ${JSON.stringify(value.greeting)}。` : spoken
}
