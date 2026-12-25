import type { JsonValue, RuntimeOrigin, SessionPurpose, SessionSourceChannel } from '@eden/api'

export interface SessionSummary {
  groupAvatar?: string
  id: string
  projectId?: string
  projectRevision?: string
  title: string
  archived: boolean
  pinned: boolean
  pinUpdatedAt: number
  contextTokens?: number
  tokenBreakdown?: JsonValue
  titleSource: string
  status: 'active' | 'closed'
  executionStatus: 'idle' | 'busy'
  activeTurnId?: string | null
  runtimeOrigin: RuntimeOrigin
  purpose: SessionPurpose
  sourceChannel: SessionSourceChannel
  participants: JsonValue[]
  environment: JsonValue
  createdAt: number
  updatedAt: number
}

export interface SessionInput {
  id: string
  sessionId: string
  turnId: string
  text: string
  state: string
  metadata?: JsonValue
  batchPrefix?: string[]
  kind?: 'prompt' | 'compact'
}

export interface AcceptedInput {
  sessionId: string
  turnId: string
  inputId: string
  state: string
}

export interface SessionTurnExtension {
  snapshot(sessionId: string, participants: JsonValue[]): JsonValue | undefined
  validateCheckpoints?(sessionId: string): void
  execute(input: SessionInput, signal: AbortSignal, hasQueuedInput?: () => boolean): Promise<void>
  inject?(sessionId: string, text: string, kind: 'steer' | 'follow_up', inputId: string, afterSentence?: boolean): Promise<boolean>
}

export interface SessionBoundary {
  pendingSessions(): string[]
  run(sessionId: string, signal: AbortSignal): Promise<boolean>
}
