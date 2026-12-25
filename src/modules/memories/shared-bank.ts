import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { JsonValue } from '@eden/api'
import { MonHttpError } from '@eden/integrations'
import { z } from 'zod'
import { ranked, visible, type SharedRow } from './shared-ranking.ts'
import { ownedMemoryCharacter } from '../characters/index.ts'

const sensitive = /sk-[a-z0-9_-]{16,}|(?:api[_ -]?key|token|password|密码|密钥)\s*[:=：]\s*\S+/i
const id = z.number().int().positive().safe()
const kind = z.enum(['fact','preference','relationship','event','plan'])
const content = z.string().max(16000).trim().min(1).refine(value=>!sensitive.test(value))
export const entry = z.object({content,kind,confidence:z.number().min(0).max(1).default(1)})

export function safeMemoryText(text:string) {
  return !sensitive.test(text) && !/\bBearer\s+\S+|-----BEGIN [A-Z ]*PRIVATE KEY-----/i.test(text)
}
const input = z.discriminatedUnion('action',[
  z.object({action:z.literal('recall'),query:z.string().max(2000).default('')}),
  z.object({action:z.literal('lookup'),query:z.string().max(1000).default(''),id:id.optional(),
    offset:z.number().int().min(0).max(100000).default(0),limit:z.number().int().min(1).max(20).default(10)}),
  z.object({action:z.literal('save'),items:z.array(entry).min(1).max(64),reference:z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/).default('explicit')}),
  z.object({action:z.literal('update'),id,updated:z.string(),content,kind:kind.optional()}),
  z.object({action:z.literal('forget'),id,updated:z.string()}),
])
const hash = (value:string)=>createHash('sha256').update(value).digest('hex')
export const fingerprint = (value:string)=>hash(value.normalize('NFKC').toLowerCase().replace(/ß/g,'ss').replace(/\s+/gu,' ').trim().replace(/[ 。.]+$/u,''))
const iso = (stamp:string)=>stamp.replace(' ','T').replace(/\.000000$/,'')+'+00:00'
const slice = (value:string,limit:number)=>[...value].slice(0,limit).join('')
const usable = (row:SharedRow)=>row.content.trim() && !sensitive.test(row.title+' '+row.content)

export class Bank {
  constructor(readonly db:DatabaseSync, readonly character:number, readonly stamp:string) {}
  list(clause:string,...args:(number|string)[]) {
    return this.db.prepare('SELECT * FROM memory_memo WHERE '+visible+' '+clause)
      .all(this.character,this.stamp,...args) as unknown as SharedRow[]
  }
  reinforce(key:number) {
    this.db.prepare('UPDATE memory_memo SET last_accessed_at=?,recall_count=recall_count+1,reinforcement_count=reinforcement_count+1 WHERE '+visible+' AND id=?')
      .run(this.stamp,this.character,this.stamp,key)
  }
  lookup(q:Extract<z.infer<typeof input>,{action:'lookup'}>) {
    if (q.offset && (q.id || q.query.trim())) throw new MonHttpError(400)
    const rows = q.id ? this.list('AND id=?',q.id) : q.query.trim()
      ? ranked(this.db,this.character,this.stamp,q.query,q.limit)
      : this.list('ORDER BY is_core DESC,updated_at DESC,id DESC LIMIT ? OFFSET ?',q.limit,q.offset)
    return {items:rows.filter(usable).map(row=>{
      if (q.id || q.query.trim()) this.reinforce(row.id)
      return {id:row.id,kind:row.kind,core:!!row.is_core,updated:iso(row.updated_at),content:q.id ? row.content : slice(row.content,240)}
    })}
  }
  recall(query:string, limits:Map<string,number>) {
    const hits = ranked(this.db,this.character,this.stamp,query,10)
    const match = new Set(hits.map(r=>r.id))
    const pinned = this.list('AND is_core=1 ORDER BY updated_at DESC,id DESC LIMIT 12')
    const recent = this.list('AND is_core=0 ORDER BY updated_at DESC,id DESC LIMIT 24')
    const selected = new Map([...pinned,...hits,...recent].map(r=>[r.id,r]))
    let remaining = 1200
    const items = []
    for (const row of selected.values()) {
      if (!usable(row)) continue
      const available = limits.get(row.memory_type) ?? 0
      if (!row.is_core && !available) continue
      if (!row.is_core) limits.set(row.memory_type,available-1)
      const cap = Math.min(remaining,row.is_core || match.has(row.id) ? 400 : 120)
      const text = [...row.content].length<=cap ? row.content : slice(row.content,cap-1)+'…'
      items.push({id:row.id,content:text,kind:row.kind,core:!!row.is_core,type:row.memory_type})
      if (match.has(row.id)) this.reinforce(row.id)
      remaining -= [...text].length
      if (remaining<=0 || items.length===12) break
    }
    return {items}
  }
  save(item:z.infer<typeof entry>, sourceKey:string, observed = this.stamp) {
    const digest = fingerprint(item.content)
    const old = this.list('AND content_hash=? LIMIT 1',digest)[0]
    if (old) return old.id
    const insert = this.db.prepare("INSERT INTO memory_memo(character_id,scope,owner_scope,kind,status,is_core,importance,confidence,content_hash,fact_key,observed_at,recall_count,reinforcement_count,source_refs,metadata,source,memory_type,title,content,tags,created_at,updated_at) VALUES(?,'character','character',?,'active',0,0.6,?,?,'',?,0,0,?,'{}','assistant','long_term',?,?,?,?,?)")
    return Number(insert.run(this.character,item.kind,item.confidence,digest,observed,
      JSON.stringify([sourceKey]),slice(item.content,30),item.content,
      JSON.stringify([item.kind==='plan'?'goal':item.kind]),this.stamp,this.stamp).lastInsertRowid)
  }
  edit(q:Extract<z.infer<typeof input>,{action:'forget'|'update'}>) {
    const old = this.list('AND id=?',q.id)[0]
    if (!old) throw new MonHttpError(404)
    if (iso(old.updated_at)!==q.updated) throw new MonHttpError(409)
    if (q.action==='forget') return this.remove(old)
    const digest = fingerprint(q.content)
    if (this.list('AND id<>? AND content_hash=? LIMIT 1',q.id,digest).length) throw new MonHttpError(409)
    const title = old.title===slice(old.content,30) ? slice(q.content,30) : old.title
    const next = q.kind ?? old.kind
    this.db.prepare('UPDATE memory_memo SET title=?,content=?,kind=?,dedup_key=CASE WHEN content_hash=? THEN dedup_key ELSE NULL END,content_hash=?,updated_at=? WHERE id=?')
      .run(title,q.content,next,digest,digest,nextRevision(this.stamp,old.updated_at),q.id)
    return {id:q.id,kind:next,content:q.content,shared:true}
  }
  remove(row:SharedRow) {
    const key = hash([this.character,'character',row.kind,fingerprint(row.content)].join('|'))
    this.db.prepare("INSERT INTO memory_work(character_id,key,kind,payload,cursor,target,status,available_at,lease_token,attempts,last_error,updated_at) VALUES(?,?,'forgotten',?,0,0,'idle',?,'',0,'',?) ON CONFLICT(key) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at")
      .run(this.character,'forgotten:'+key,JSON.stringify({suppression_key:key,deleted_at:iso(this.stamp)}),this.stamp,this.stamp)
    this.db.prepare('UPDATE memory_memo SET supersedes_id=NULL WHERE supersedes_id=?').run(row.id)
    this.db.prepare('DELETE FROM memory_memo WHERE id=? AND character_id=?').run(row.id,this.character)
    return {deleted:true,shared:true}
  }
}

// SQLite timestamps can have microsecond precision while the JS clock only advances by milliseconds.
export function nextRevision(stamp:string, previous:string) {
  if (stamp > previous && iso(stamp) !== iso(previous)) return stamp
  const tick = Date.parse(previous.replace(' ','T')+'Z') + 1
  return new Date(tick).toISOString().replace('T',' ').replace('Z','000')
}

/** The caller supplies the authenticated account transaction. Agent tools also check session binding and approvals. */
export function openCharacterBank(db:DatabaseSync, owner:number, character:number) {
  const role = ownedMemoryCharacter(db,owner,character)
  if (!role) throw new MonHttpError(404)
  const bank = new Bank(db,character,new Date().toISOString().replace('T',' ').replace('Z','000'))
  return { bank, role }
}

export function sharedBank(db:DatabaseSync, owner:number, character:number, body:JsonValue):JsonValue {
  return runBankAction(openCharacterBank(db,owner,character),body)
}

export function runBankAction({ bank, role }:ReturnType<typeof openCharacterBank>, body:JsonValue):JsonValue {
  const parsed = input.safeParse(body)
  if (!parsed.success) throw new MonHttpError(400)
  const q = parsed.data
  if (q.action==='lookup') return bank.lookup(q)
  if (q.action==='recall') return bank.recall(q.query,new Map([
    ['short_term',Number(role.short_term_memory_limit)],['long_term',Number(role.long_term_memory_limit)]]))
  if (q.action==='save') return {ids:q.items.map(item=>bank.save(item,'agent:'+bank.character+':'+q.reference))}
  return bank.edit(q)
}
