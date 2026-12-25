import type { DatabaseSync } from 'node:sqlite'
import type { JsonValue } from '@eden/api'
import { MonHttpError } from '@eden/integrations'
import { z } from 'zod'
import { shanghaiTime, type IdentityStore } from '../accounts/index.ts'
import { type Bank, entry, fingerprint, nextRevision, openCharacterBank, runBankAction } from './shared-bank.ts'
import { detail } from './memory-view.ts'
import { manageMemories } from './management.ts'

// User-only review actions stay out of the agent tool interface.
const review = z.object({
  action: z.enum(['pin','unpin','confirm','reject']),
  id: z.number().int().positive().safe(),
})
const proposal = entry.pick({ kind:true, content:true }).extend({ action:z.literal('propose') })
const timestamp = (value:unknown) => value == null ? null : shanghaiTime(value)

function pending(bank:Bank, name:string) {
  return bank.db.prepare('SELECT * FROM memory_proposal WHERE character_id=? ORDER BY id DESC')
    .all(bank.character).map(row => ({
      id:'pending-'+row.id, character_id:bank.character, character_name:name, content:row.content,
      title:[...String(row.content)].slice(0,30).join(''), kind:row.kind, status:'pending',
      source:row.origin, memory_type:'long_term', created_at:timestamp(row.created_at),
    }))
}

function propose(bank:Bank, item:z.infer<typeof proposal>) {
  if ([...item.content].length > 5000) throw new MonHttpError(400)
  const key = 'agent:'+bank.character+':'+fingerprint(item.content)
  const existing = bank.db.prepare('SELECT id FROM memory_proposal WHERE character_id=? AND source_key=?').get(bank.character,key)
  if (existing) return {pending:existing.id}
  const result = bank.db.prepare(`INSERT INTO memory_proposal(character_id,origin,source_key,kind,content,created_at)
    VALUES(?,'agent',?,?,?,?)`).run(bank.character,key,item.kind,item.content,bank.stamp)
  return {pending:Number(result.lastInsertRowid)}
}

function decide(bank:Bank, input:z.infer<typeof review>) {
  const {action,id} = input
  if (action === 'pin' || action === 'unpin') {
    const old = bank.list('AND id=?',id)[0]
    if (!old) throw new MonHttpError(404)
    const pin = Number(action === 'pin')
    bank.db.prepare(`UPDATE memory_memo SET is_core=?,updated_at=?,
      memory_type=CASE WHEN ? THEN 'long_term' ELSE memory_type END,
      expires_at=CASE WHEN ? THEN NULL ELSE expires_at END WHERE id=? AND character_id=?`)
      .run(pin,nextRevision(bank.stamp,old.updated_at),pin,pin,id,bank.character)
    return detail(bank,id)
  }
  const row = bank.db.prepare('SELECT * FROM memory_proposal WHERE id=? AND character_id=?').get(id,bank.character)
  if (!row) throw new MonHttpError(404)
  bank.db.prepare('DELETE FROM memory_proposal WHERE id=? AND character_id=?').run(id,bank.character)
  if (action === 'reject') return {rejected:true}
  const item = entry.parse({kind:row.kind,content:row.content,confidence:0.8})
  const reference = String(row.source_key)
  const key = bank.save(item,reference,String(row.created_at))
  return detail(bank,key)
}

function handle(db:DatabaseSync, owner:number, character:number, method:string, body:JsonValue) {
  const access = openCharacterBank(db,owner,character)
  const { bank, role } = access
  if (method === 'GET') return pending(bank,String(role.name))
  if (method !== 'POST') throw new MonHttpError(405)
  const candidate = proposal.safeParse(body)
  if (candidate.success) return propose(bank,candidate.data)
  const decision = review.safeParse(body)
  if (decision.success) return decide(bank,decision.data)
  return runBankAction(access,body)
}

export function memoryBankRequest(store:IdentityStore, token:string, method:string, url:string, body:JsonValue) {
  const character = Number(/^\/api\/memories\/bank\/([1-9]\d*)\/$/.exec(url)?.[1])
  try {
    const data = store.authenticated(token,(db,owner)=>Number.isSafeInteger(character)
      ? handle(db,owner,character,method,body)
      : manageMemories(db,owner,method,url,body))
    return data === undefined ? {status:401,data:{}} : {status:200,data}
  } catch (error) {
    if (error instanceof z.ZodError) return {status:400,data:{error:'记忆格式错误'}}
    if (!(error instanceof MonHttpError)) throw error
    return {status:error.status,data:error.status===409 ? {error:'记忆已变化或重复，请重新读取并确认'} : {}}
  }
}
