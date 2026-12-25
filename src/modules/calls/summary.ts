import type { DatabaseSync } from 'node:sqlite'
import { completeTextIsolated } from '@eden/runtime-pi'
import { VOICE_CALL_SUMMARY } from '../../model-prompts/voice-call.ts'
import { accountKey, type IdentityStore } from '../accounts/index.ts'
import { safeMemoryText } from '../memories/index.ts'
import { NativeCatalog, loadMonCatalog } from '../mon/index.ts'
import { CallHistory } from './history.ts'

type Session=Record<string,unknown>

function transcript(db:DatabaseSync,owner:number,session:Session) {
  const id=Number(session.id),character=Number(session.character)
  const role=db.prepare(`SELECT c.name,c.ai_talk_entity_id FROM story_call_session s
    JOIN story_call_process p ON p.id=s.process_id AND p.owner_user_id=s.owner_user_id
    JOIN characters_character c ON c.id=s.character_id AND c.id=p.character_id AND c.creator_id=s.owner_user_id
    WHERE s.id=? AND s.uuid=? AND s.owner_user_id=? AND s.character_id=? AND s.status='ended' AND s.summary=?`)
    .get(id,String(session.uuid).replaceAll('-',''),owner,character,String(session.summary))
  if (!role) return
  const rows=db.prepare(`SELECT sender_type,substr(content,1,24001) AS content FROM story_call_message
    WHERE session_id=? AND process_id=? AND sender_type IN ('assistant','user') AND trim(content)<>''
    ORDER BY created_at DESC,id DESC LIMIT 128`).iterate(id,Number(session.process))
  const lines=[]
  const speakers=new Set<string>()
  let remaining=24000
  for (const row of rows) {
    const content=String(row.content).trim()
    if (!content) continue
    if (content.length>remaining) break
    if (!safeMemoryText(content)) return
    remaining-=content.length
    const speaker=String(row.sender_type)
    speakers.add(speaker)
    lines.push({speaker,content})
  }
  if (!lines.length) return
  return {id,character,both:speakers.size===2,entity:role.ai_talk_entity_id,
    text:JSON.stringify({character:role.name,lines:lines.reverse()})}
}

function save(db:DatabaseSync,owner:number,session:Session,source:NonNullable<ReturnType<typeof transcript>>,text:string) {
  const current=transcript(db,owner,session)
  if (!current || current.text!==source.text || current.entity!==source.entity) return
  db.prepare(`UPDATE story_call_session SET summary=?,metadata=json_set(metadata,'$.call_summary_version',2)
    WHERE id=? AND owner_user_id=?`).run(session.summary+'。台词概要：'+text,source.id,owner)
  if (source.both) {
    db.prepare(`INSERT INTO memory_proposal(character_id,origin,source_key,kind,content,created_at)
      VALUES(?,'call',?,'event',?,?) ON CONFLICT(source_key) DO NOTHING`)
      .run(source.character,'call:'+source.character+':'+source.id,text,new Date().toISOString().replace('T',' ').replace('Z','000'))
  }
  return new CallHistory(db,owner).sessions({id:source.id})[0]
}

async function generate(store:IdentityStore,token:string,session:Session,signal:AbortSignal) {
  const userId=String(session.owner_user)
  const source=store.authenticated(token,(db,owner)=>String(owner)===userId?transcript(db,owner,session):undefined)
  if (!source) return session
  const account={key:accountKey(store.source,userId),coreBaseUrl:store.source,userId}
  const catalog=new NativeCatalog(store,account,token)
  const {binding}=await loadMonCatalog(catalog,source.character,signal)
  if (!binding || (source.entity!=null && String(source.entity)!==String(binding.entityId))) return session
  if (binding.model.apiKey && source.text.includes(binding.model.apiKey)) return session
  const text=(await completeTextIsolated({
    model:{...binding.model,maxTokens:Math.min(binding.model.maxTokens,384),reasoning:'off'},
    systemPrompt:VOICE_CALL_SUMMARY,text:source.text,signal,
    record:async()=>{ /* No second copy of the private transcript in session events. */ },
  })).trim()
  signal.throwIfAborted()
  if (!text || text.length>2000 || !safeMemoryText(text) || (binding.model.apiKey && text.includes(binding.model.apiKey))) return session
  return store.authenticated(token,(db,owner)=>String(owner)===userId?save(db,owner,session,source,text):undefined)??session
}

// One isolated model worker per request. Leave capacity for foreground calls.
const running=new WeakMap<IdentityStore,number>()
export async function summarizeCall(store:IdentityStore,token:string,session:Session,signal:AbortSignal) {
  const count=running.get(store)??0
  if (count>=2) return session
  running.set(store,count+1)
  try { return await generate(store,token,session,signal) }
  catch { return session }
  finally { running.set(store,running.get(store)!-1) }
}
