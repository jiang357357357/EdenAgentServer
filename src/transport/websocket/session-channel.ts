import { isRpcRecoveryMethod, rpcMethods, type JsonValue } from '@eden/api'

/** A bound channel cannot perform account-wide operations or target another session. */
export function assertSessionChannel(sessionId: string | undefined, method: string, params: JsonValue): void {
  if (!sessionId || method === 'ping') return
  const contract = Object.hasOwn(rpcMethods, method) ? rpcMethods[method as keyof typeof rpcMethods] : undefined
  const parsed = contract?.params.safeParse(params)
  const value = parsed?.success ? parsed.data : undefined
  if (!value || typeof value !== 'object' || Array.isArray(value) || !('sessionId' in value) || value.sessionId !== sessionId)
    throw new Error('RPC must target the session bound to this connection')
  if (method.startsWith('agent.roles.import.')) throw new Error('Role imports require the control connection')
  const reading = ['skill.list', 'skill.read', 'skill.file', 'skill.catalog_status', 'agent.roles', 'agent.roles.edit'].includes(method)
  if (!reading && 'scope' in value && (value.scope === 'user' || value.scope === 'system'))
    throw new Error('Account-wide changes require the control connection')
}

export function priorityRequest(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || !('method' in raw)) return false
  return typeof raw.method === 'string' && isRpcRecoveryMethod(raw.method)
}

const snapshotRequests = new Set([
  'ping', 'session.list', 'session.read', 'session.timing.read', 'session.group_round', 'message.list', 'event.list', 'turn.queue.list',
  'agent.list', 'operation.list', 'mcp.status', 'skill.list', 'skill.catalog_status',
  'permission.list', 'question.list', 'media.list', 'model.options', 'model.read',
])

/** Read-side status and history remain available while serial work is pending. */
export function snapshotRequest(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || !('method' in raw)) return false
  return typeof raw.method === 'string' && snapshotRequests.has(raw.method)
}

export function requestScheduling(raw: unknown, initialized: boolean): { independent: boolean; limit: number } {
  if (!initialized) return { independent: false, limit: 64 }
  const urgent = priorityRequest(raw)
  const independent = urgent || snapshotRequest(raw) || (typeof raw === 'object' && raw !== null && 'method' in raw &&
    (raw.method === 'voice.tts.synthesize' || raw.method === 'plugin.ui.call' || raw.method === 'workspace.save'))
  // Only operations that can unblock other work use the eight reserved slots.
  return { independent, limit: urgent ? 72 : 64 }
}
