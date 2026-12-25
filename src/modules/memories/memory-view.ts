import type { SQLOutputValue } from 'node:sqlite'
import { MonHttpError } from '@eden/integrations'
import { shanghaiTime } from '../accounts/index.ts'
import type { Bank } from './shared-bank.ts'
import { visible } from './shared-ranking.ts'

const timestamp = (value:unknown) => value == null ? null : shanghaiTime(value)
const fields = `SELECT id,character_id,content,title,memory_type,source,source_id,scope,tags,
    created_at,updated_at,owner_scope,kind,status,is_core,importance,confidence,observed_at,expires_at,
    last_accessed_at,recall_count,reinforcement_count,source_refs,supersedes_id FROM memory_memo WHERE `
const managed = "character_id=? AND owner_scope='character' AND scope='character' AND status IN ('active','archived')"
type Row = Record<string, SQLOutputValue>

function characterInfo(bank:Bank) {
  const role = bank.db.prepare(`SELECT c.name AS character_name,c.agent_alias,c.origin_world_id AS world_id,
    w.name AS world_name FROM characters_character c LEFT JOIN narrative_world w ON w.id=c.origin_world_id
    WHERE c.id=?`).get(bank.character)!
  return role
}

function project(row:Row, role:Row) {
  const { agent_alias, ...character } = role
  const sourceName = row.source_id && row.source === 'assistant'
    ? String(agent_alias ?? '').trim() || character.character_name : null
  return { ...row, ...character, is_core:Boolean(row.is_core), is_long_term:row.memory_type==='long_term',
    memory_type_display:String(row.memory_type).toUpperCase(), source_display:String(row.source).toUpperCase(),
    source_object_name:sourceName, tags:JSON.parse(String(row.tags)), source_refs:JSON.parse(String(row.source_refs)),
    created_at:timestamp(row.created_at), updated_at:timestamp(row.updated_at), observed_at:timestamp(row.observed_at),
    expires_at:timestamp(row.expires_at), last_accessed_at:timestamp(row.last_accessed_at) }
}

export function detail(bank:Bank, id:number, management = false) {
  const row = management
    ? bank.db.prepare(fields + managed + ' AND id=?').get(bank.character,id)
    : bank.db.prepare(fields + visible + ' AND id=?').get(bank.character,bank.stamp,id)
  if (!row) throw new MonHttpError(404)
  return project(row,characterInfo(bank))
}

export function page(bank:Bank, status:string, size:number, offset:number) {
  const where = managed + (status === 'all' ? '' : ' AND status=?')
  const args = status === 'all' ? [bank.character] : [bank.character,status]
  const count = bank.db.prepare('SELECT count(*) AS n FROM memory_memo WHERE ' + where).get(...args)!.n
  const role = characterInfo(bank)
  const rows = bank.db.prepare(fields + where + ' ORDER BY is_core DESC,updated_at DESC,id DESC LIMIT ? OFFSET ?')
    .all(...args,size,offset)
  return {count,results:rows.map(row => project(row,role))}
}
