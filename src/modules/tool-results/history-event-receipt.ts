import type { JsonValue } from '@eden/api'
import { restoreEventContent, type EdenDatabase } from '@eden/store'

const object = (value: JsonValue | undefined) => value && typeof value === 'object' && !Array.isArray(value) ? value : undefined

/** A final, successful tool event can corroborate a legacy result without rerunning the tool. */
export function historyEventReceipt(database: EdenDatabase, sessionId: string) {
  const cache = new Map<string, JsonValue | undefined>()
  const db = database.connection
  const execution = db.prepare(`SELECT payload_json FROM events WHERE session_id=?
    AND kind IN ('agent.tool_execution_end','actor.runtime.tool_execution_end')
    AND json_extract(payload_json,'$.toolCallId')=? AND json_extract(payload_json,'$.toolName')=?
    AND json_extract(payload_json,'$.isError')=0 LIMIT 2`)
  const message = db.prepare(`SELECT payload_json FROM events WHERE session_id=?
    AND kind IN ('agent.message_end','actor.runtime.message_end')
    AND json_extract(payload_json,'$.message.role')='toolResult'
    AND json_extract(payload_json,'$.message.toolCallId')=? AND json_extract(payload_json,'$.message.toolName')=?
    AND json_extract(payload_json,'$.message.isError')=0 LIMIT 2`)
  const read = (payload: unknown) => object(restoreEventContent(db, JSON.parse(String(payload))))
  return (callId: string, toolName: string): JsonValue | undefined => {
    const key = JSON.stringify([callId, toolName])
    if (cache.has(key)) return cache.get(key)
    const final = execution.all(sessionId, callId, toolName)
    const completed = final.length === 1 ? object(read(final[0]!.payload_json)?.result)?.details : undefined
    const rows = completed === undefined ? message.all(sessionId, callId, toolName) : []
    const details = completed ?? (rows.length === 1 ? object(read(rows[0]!.payload_json)?.message)?.details : undefined)
    cache.set(key, details)
    return details
  }
}
