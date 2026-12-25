import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { shanghaiTime } from '../accounts/index.ts'

type Row = Record<string,SQLOutputValue>
const processFields = `id,uuid,agent_session_id AS agent_session,owner_user_id AS owner_user,
  character_id AS character,title,status,metadata,created_at,updated_at,last_call_at`
const sessionFields = `s.id,s.uuid,s.process_id AS process,s.owner_user_id AS owner_user,s.character_id AS character,
  s.direction,s.status,s.started_at,s.answered_at,s.ended_at,s.duration_seconds,s.ended_reason,s.summary,
  s.metadata,s.created_at,s.updated_at`
const messageFields = `m.id,m.uuid,m.session_id AS session,m.process_id AS process,m.sender_type,
  m.user_id AS user,m.character_sender_id AS character_sender,m.content,m.message_type,m.metadata,m.created_at`
const segmentFields = `a.id,a.uuid,a.segment_index,a.content,a.audio_url,a.duration_ms,a.status,a.error_message,
  a.created_at,a.updated_at`
const sessionJoin = `JOIN story_call_process p ON p.id=s.process_id AND p.owner_user_id=s.owner_user_id`
const messagesFrom = `JOIN story_call_session s ON s.id=m.session_id AND s.process_id=m.process_id
  ${sessionJoin} WHERE p.owner_user_id=?`

function serialize(row:Row) {
  const data:Record<string,unknown> = {...row}
  data.uuid = String(row.uuid).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/,'$1-$2-$3-$4-$5')
  if ('metadata' in row) data.metadata = JSON.parse(String(row.metadata))
  for (const [key,value] of Object.entries(row)) {
    if (value != null && key.endsWith('_at')) data[key] = shanghaiTime(value)
  }
  return data
}

export class CallHistory {
  constructor(readonly db:DatabaseSync, readonly owner:number) {}

  processes(id?:number) {
    const filter = id ? ' AND id=?' : ''
    return this.db.prepare(`SELECT ${processFields} FROM story_call_process WHERE owner_user_id=?${filter}
      ORDER BY last_call_at DESC,created_at DESC`).all(this.owner,...(id ? [id] : [])).map(serialize)
  }

  sessions(filter:{id?:number; process?:number; activeCharacter?:number} = {}) {
    const values = [this.owner]
    let where = 's.owner_user_id=?'
    if (filter.id) { where += ' AND s.id=?'; values.push(filter.id) }
    if (filter.process) { where += ' AND s.process_id=?'; values.push(filter.process) }
    if (filter.activeCharacter) {
      where += " AND s.status IN ('ringing','answered') AND s.character_id=?"
      values.push(filter.activeCharacter)
    }
    const order = filter.activeCharacter ? 's.started_at DESC LIMIT 1' : 's.started_at DESC,s.created_at DESC'
    return this.db.prepare(`SELECT ${sessionFields} FROM story_call_session s ${sessionJoin}
      WHERE ${where} ORDER BY ${order}`).all(...values).map(serialize)
  }

  messages(filter:{id?:number; session?:number; process?:number}) {
    const values = [this.owner]
    let from = messagesFrom
    if (filter.id) { from += ' AND m.id=?'; values.push(filter.id) }
    if (filter.session) { from += ' AND m.session_id=?'; values.push(filter.session) }
    if (filter.process) { from += ' AND m.process_id=?'; values.push(filter.process) }
    const rows = this.db.prepare(`SELECT ${messageFields} FROM story_call_message m ${from} ORDER BY m.created_at,m.id`).all(...values)
    if (!rows.length) return []
    const segments = new Map<number,Record<string,unknown>[]>()
    const audio = this.db.prepare(`SELECT a.message_id,${segmentFields} FROM story_call_message_audio_segment a
      JOIN story_call_message m ON m.id=a.message_id ${from}
      ORDER BY a.segment_index,a.created_at`).iterate(...values)
    for (const {message_id,...row} of audio) {
      const key = Number(message_id)
      const items = segments.get(key) ?? []
      items.push(serialize(row))
      segments.set(key,items)
    }
    return rows.map(row=>({...serialize(row),audio_segments:segments.get(Number(row.id)) ?? []}))
  }
}
