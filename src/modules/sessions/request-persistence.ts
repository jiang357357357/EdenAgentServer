import type { JsonValue } from '@eden/api'
import type { EdenDatabase } from '@eden/store'
import { eventContentFormat, eventContentHash, restoreEventContent } from '@eden/store'
import { isObject } from './message-delta.ts'

const requestKinds = new Set(['model.request', 'director.model.request', 'companion.participation.request', 'memory.extraction.model_request'])
const messageKinds = new Set(['agent.message_start', 'agent.message_end', 'actor.runtime.message_start', 'actor.runtime.message_end'])
const contentRoots = new Map([
  ['agent.agent_end', 'messages'], ['actor.runtime.agent_end', 'messages'],
  ['agent.turn_end', 'toolResults'], ['actor.runtime.turn_end', 'toolResults'],
  ['agent.tool_execution_end', 'result'], ['actor.runtime.tool_execution_end', 'result'],
])
export const toolContentEventKinds = [...messageKinds, ...contentRoots.keys()]
type Reference = { path: (string | number)[]; hash: string }
type Payload = Record<string, JsonValue>
type Visit = (value: JsonValue, path: Reference['path']) => JsonValue

function encodeFields(payload: Payload, request: boolean, root: string | undefined, toolMessage: Payload | undefined, visit: Visit): Payload {
  const stored = { ...payload }
  if (request) for (const key of ['payload', 'tools', 'snapshot', 'contextSources']) if (Object.hasOwn(stored, key)) stored[key] = visit(stored[key]!, [key])
  if (root && Object.hasOwn(stored, root)) stored[root] = visit(stored[root]!, [root])
  if (toolMessage) {
    const message = { ...toolMessage }
    for (const key of ['content', 'details']) if (Object.hasOwn(message, key)) message[key] = visit(message[key]!, ['message', key])
    stored.message = message
  }
  return stored
}

/** Reference large values while leaving fields queried by SQLite in the event. */
export class RequestPersistence {
  constructor(private readonly database: EdenDatabase) {}

  encode(kind: string, payload: JsonValue): JsonValue {
    if (!isObject(payload) || isObject(payload.requestStorage)) return payload
    const request = requestKinds.has(kind), root = contentRoots.get(kind)
    const toolMessage = messageKinds.has(kind) && isObject(payload.message) && payload.message.role === 'toolResult' ? payload.message : undefined
    if (!request && !root && !toolMessage) return payload
    if (!this.database.inTransaction) throw new Error('Event content requires the event transaction')
    const references: Reference[] = []
    const store = (value: JsonValue, path: Reference['path']): JsonValue => {
      const json = JSON.stringify(value)
      const hash = eventContentHash(json)
      const inserted = this.database.connection.prepare('INSERT OR IGNORE INTO request_contents(hash,content_json) VALUES (?,?)').run(hash, json)
      if (!inserted.changes && this.database.connection.prepare('SELECT content_json FROM request_contents WHERE hash=?').get(hash)?.content_json !== json)
        throw new Error('Corrupt existing request content')
      references.push({ path, hash })
      return null
    }
    const visit = (value: JsonValue, path: Reference['path']): JsonValue => {
      if (typeof value === 'string' && value.length >= (request ? 256 : 1024)) return store(value, path)
      if (Array.isArray(value)) return value.map((item, index) => {
        const next = [...path, index]
        // Reuse whole historical messages across model requests and runtime snapshots.
        if ((request || root === 'messages' && path.length === 1) && isObject(item) && JSON.stringify(item).length >= 512)
          return store(item, next)
        return visit(item, next)
      })
      if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, visit(item, [...path, key])]))
      return value
    }
    const stored = encodeFields(payload, request, root, toolMessage, visit)
    if (!references.length) return payload
    return { ...stored, requestStorage: { format: eventContentFormat, references } }
  }

  restore(kind: string, payload: JsonValue): JsonValue {
    return requestKinds.has(kind) || toolContentEventKinds.includes(kind) ? restoreEventContent(this.database.connection, payload) : payload
  }
}
