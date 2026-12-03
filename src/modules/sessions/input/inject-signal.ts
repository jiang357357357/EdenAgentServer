import type { EdenRuntime } from '@eden/runtime-pi'
import type { AcceptedInput, SessionTurnExtension } from '../contracts.ts'
import type { InputRepository } from './input-repository.ts'
import type { SignalRepository } from './signal-repository.ts'

export interface InputSignalTarget {
  expectedTurnId?: string | undefined
  clientUserMessageId?: string | undefined
  fromQueue?: boolean
}

interface Injection {
  sessionId: string
  text: string
  kind: 'steer' | 'follow_up'
  target: InputSignalTarget
  signals: SignalRepository
  inputs: InputRepository
  turnId: string | undefined
  runtime: EdenRuntime | undefined
  extension: SessionTurnExtension | undefined
  closing: boolean
  enqueue(): AcceptedInput
}

function assertSteerTarget(inputs: InputRepository, sessionId: string, turnId: string | undefined, target: InputSignalTarget): void {
  if (!turnId || (target.expectedTurnId !== undefined && turnId !== target.expectedTurnId))
    throw new Error(target.fromQueue ? '当前回合已结束，这条消息仍将按队列发送。' : '目标回合已结束或切换，插话未送达。')
  if (!inputs.isRunningPrompt(sessionId, turnId)) throw new Error('当前回合暂不接收额外输入。')
}

export async function injectInputSignal({ sessionId, text, kind, target, signals, inputs, turnId, runtime,
  extension, closing, enqueue }: Injection): Promise<AcceptedInput> {
  const { expectedTurnId, clientUserMessageId, fromQueue } = target
  const signalKind = fromQueue ? 'queued_steer' : kind
  const previous = signals.existing(clientUserMessageId, sessionId, expectedTurnId, signalKind, text)
  if (previous) return previous
  if (closing) throw new Error('Session is closing')
  if (kind === 'steer') assertSteerTarget(inputs, sessionId, turnId, target)
  if (!turnId) return enqueue()

  const inputId = signals.create(sessionId, turnId, signalKind, text, clientUserMessageId)
  try {
    if (runtime) {
      if (kind === 'steer') await runtime.steer(text, undefined, inputId, fromQueue)
      else await runtime.followUp(text, undefined, inputId)
    } else if (!await extension?.inject?.(sessionId, text, kind, inputId, fromQueue)) {
      if (kind === 'steer') throw new Error('当前角色暂时无法接收额外输入，请重试。')
      signals.setState(inputId, turnId, 'rejected')
      return enqueue()
    }
    signals.setState(inputId, turnId, 'injected')
    return { sessionId, turnId, inputId, state: 'queued' }
  } catch (error) {
    signals.setState(inputId, turnId, 'rejected')
    throw error
  }
}
