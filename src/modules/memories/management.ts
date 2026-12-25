import type { DatabaseSync } from 'node:sqlite'
import type { JsonValue } from '@eden/api'
import { MonHttpError } from '@eden/integrations'
import { z } from 'zod'
import { entry, fingerprint, nextRevision, openCharacterBank, safeMemoryText, type Bank } from './shared-bank.ts'
import { detail, page } from './memory-view.ts'
import type { SharedRow } from './shared-ranking.ts'

const id = z.coerce.number().int().positive().safe()
const fields = z.object({
  title:z.string().trim().max(100).refine(safeMemoryText),
  content:entry.shape.content.refine(safeMemoryText),
  tags:z.array(z.string().trim().min(1).max(64).refine(safeMemoryText)).max(64),
})
const create = fields.extend({
  character_id:id, source:z.literal('manual').default('manual'),
  memory_type:z.enum(['short_term','long_term']).default('long_term'), is_core:z.boolean().default(false),
  title:fields.shape.title.default(''), tags:fields.shape.tags.default([]),
}).strict()
const filters = z.object({
  character_id:id, status:z.enum(['all','active','archived']).default('active'),
  page:z.coerce.number().int().min(1).max(1000000).default(1),
  page_size:z.coerce.number().int().min(1).max(100).default(20),
})
const labels = {fact:'事实',preference:'偏好',relationship:'关系',event:'事件',goal:'目标'}

function conflict(bank:Bank, content:string, except:number, fact='') {
  const duplicate = bank.db.prepare(`SELECT 1 FROM memory_memo WHERE character_id=? AND owner_scope='character'
    AND status='active' AND id<>? AND ((scope='character' AND content_hash=? AND (expires_at IS NULL OR expires_at>?))
      OR (?<>'' AND fact_key=?))`).get(bank.character,except,fingerprint(content),bank.stamp,fact,fact)
  if (duplicate) throw new MonHttpError(409)
}

function collection(db:DatabaseSync, owner:number, method:string, url:URL, body:JsonValue) {
  if (method === 'GET') {
    const q = filters.parse(Object.fromEntries(url.searchParams))
    const {bank} = openCharacterBank(db,owner,q.character_id)
    return page(bank,q.status,q.page_size,(q.page-1)*q.page_size)
  }
  if (method !== 'POST') throw new MonHttpError(405)
  const item = create.parse(body)
  const {bank} = openCharacterBank(db,owner,item.character_id)
  conflict(bank,item.content,0)
  const key = bank.save({content:item.content,kind:'fact',confidence:1},'manual')
  db.prepare(`UPDATE memory_memo SET source='manual',source_refs='[]',is_core=?,memory_type=?,
    title=coalesce(nullif(?,''),title),tags=? WHERE id=? AND character_id=?`)
    .run(Number(item.is_core),item.is_core ? 'long_term' : item.memory_type,item.title,JSON.stringify(item.tags),key,bank.character)
  return detail(bank,key)
}

function patch(bank:Bank, row:SharedRow, body:JsonValue, tagsOnly:boolean) {
  const change = tagsOnly ? fields.pick({tags:true}).strict().parse(body) : fields.partial().strict().parse(body)
  if (!Object.keys(change).length) throw new MonHttpError(400)
  const text = 'content' in change && change.content !== undefined ? change.content : row.content
  const title = 'title' in change && change.title !== undefined ? change.title : row.title
  if (text !== row.content) conflict(bank,text,row.id)
  const hash = fingerprint(text)
  bank.db.prepare(`UPDATE memory_memo SET content=?,title=?,tags=coalesce(?,tags),
    dedup_key=CASE WHEN content_hash=? THEN dedup_key ELSE NULL END,content_hash=?,updated_at=?
    WHERE character_id=? AND id=?`).run(text,title,change.tags ? JSON.stringify(change.tags) : null,
      hash,hash,nextRevision(bank.stamp,row.updated_at),bank.character,row.id)
}

type ManagedRow = SharedRow & { status:string; fact_key:string }

function changeStatus(bank:Bank, memory:ManagedRow, action:'archive'|'restore') {
  const status = action === 'restore' ? 'active' : 'archived'
  if (memory.status === status) return
  if (status === 'active') conflict(bank,memory.content,memory.id,memory.fact_key)
  bank.db.prepare('UPDATE memory_memo SET status=?,updated_at=? WHERE character_id=? AND id=?')
    .run(status,nextRevision(bank.stamp,memory.updated_at),bank.character,memory.id)
}

function record(db:DatabaseSync, owner:number, key:number, method:string, action:string|undefined, body:JsonValue) {
  const row = db.prepare(`SELECT m.* FROM memory_memo m JOIN characters_character c ON c.id=m.character_id
    WHERE m.id=? AND c.creator_id=? AND m.owner_scope='character' AND m.scope='character'
      AND m.status IN ('active','archived')`).get(key,owner)
  if (!row) throw new MonHttpError(404)
  const {bank} = openCharacterBank(db,owner,Number(row.character_id))
  const memory = row as unknown as ManagedRow
  if (!action && method === 'DELETE') return bank.remove(memory)
  if (!action && method === 'GET') return detail(bank,key,true)
  if ((!action && method === 'PATCH') || (action === 'update-tags' && method === 'POST')) {
    patch(bank,memory,body,!!action)
  } else if (method === 'POST' && (action === 'archive' || action === 'restore')) {
    changeStatus(bank,memory,action)
  } else throw new MonHttpError(405)
  return detail(bank,key,true)
}

export function manageMemories(db:DatabaseSync, owner:number, method:string, path:string, body:JsonValue) {
  const url = new URL(path,'http://localhost')
  if (url.pathname === '/api/memories/') return collection(db,owner,method,url,body)
  if (url.pathname === '/api/memories/available-tags/' && method === 'GET')
    return Object.entries(labels).map(([value,label])=>({value,label}))
  const match = /^\/api\/memories\/([1-9]\d*)\/(?:(archive|restore|update-tags)\/)?$/.exec(url.pathname)
  if (!match) throw new MonHttpError(404)
  return record(db,owner,id.parse(match[1]),method,match[2],body)
}
