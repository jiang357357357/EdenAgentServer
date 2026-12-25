import { hangup } from './hangup.ts'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { CallHistory } from './history.ts'

export const id = z.union([z.number(), z.string().regex(/^[1-9]\d*$/).transform(Number)]).pipe(z.number().int().positive().safe())
const metadata = z.record(z.string(),z.unknown()).default({})
const processInput = z.object({ character:id, title:z.string().trim().max(120).default(''), metadata }).strict()
const datetime = z.string().datetime({offset:true}).transform(value=>stamp(new Date(value))).nullable().optional()
const sessionInput = z.object({
  process:id, direction:z.enum(['incoming','outgoing']).default('outgoing'),
  status:z.enum(['ringing','answered','missed','declined','ended','failed']).default('ringing'),
  started_at:datetime, answered_at:datetime, ended_at:datetime,
  duration_seconds:z.number().int().nonnegative().max(2147483647).default(0),
  ended_reason:z.string().trim().max(120).default(''), summary:z.string().trim().default(''), metadata,
}).strict()
const messageInput = z.object({
  session:id, sender_type:z.enum(['user','assistant','system']), content:z.string().trim().default(''),
  user:id.nullish(), character_sender:id.nullish(), metadata,
  message_type:z.enum(['text','image','audio','video','file']).default('text'),
}).strict()
const stamp = (date = new Date()) => date.toISOString().replace('T',' ').replace('Z','000')
const uuid = () => randomUUID().replaceAll('-','')
export const missing = {status:404,data:{error:'通话或角色不存在'}}
const created = (data:unknown) => ({status:201,data})

export function createProcess(history:CallHistory, body:unknown) {
  const input = processInput.parse(body)
  const {db,owner} = history
  const role = db.prepare('SELECT name FROM characters_character WHERE id=? AND creator_id=?').get(input.character,owner)
  if (!role) return missing
  const title = input.title || [...String(role.name)+'-call'].slice(0,120).join('')
  const now = stamp(), key = randomUUID()
  const map = db.prepare(`INSERT INTO Agent_session_map(user_id,assistant_id,character_id,source,external_session_id,
    title,mode,director_policy,session_events_payload,status,created_at,updated_at)
    VALUES(?,?,?,'call',?,?,'companion','{}','[]','active',?,?)`)
    .run(owner,input.character,input.character,'call-'+key,title,now,now).lastInsertRowid
  db.prepare(`INSERT INTO Agent_session_participant(session_map_id,assistant_id,character_id,position,enabled,
    config_snapshot,joined_at,updated_at) VALUES(?,?,?,0,1,'{}',?,?)`).run(map,input.character,input.character,now,now)
  const result = db.prepare(`INSERT INTO story_call_process(uuid,agent_session_id,owner_user_id,character_id,title,
    status,metadata,created_at,updated_at) VALUES(?,?,?,?,?,'active',?,?,?)`)
    .run(key.replaceAll('-',''),map,owner,input.character,title,JSON.stringify(input.metadata),now,now)
  return created(history.processes(Number(result.lastInsertRowid))[0])
}

// Mirror CallSession.save(), including updates to a previously created call.
function savedSession(history:CallHistory, key:number) {
  history.db.prepare(`UPDATE story_call_process SET last_call_at=
    (SELECT started_at FROM story_call_session WHERE id=? AND process_id=story_call_process.id)
    WHERE owner_user_id=? AND id=(SELECT process_id FROM story_call_session WHERE id=? AND owner_user_id=?)`)
    .run(key,history.owner,key,history.owner)
  return history.sessions({id:key})[0]
}

export function createSession(history:CallHistory, body:unknown) {
  const input = sessionInput.parse(body)
  const process = history.processes(input.process)[0]
  if (!process) return missing
  const now = stamp()
  const {source,device_id,agent_opening,...safe} = input.metadata
  const result = history.db.prepare(`INSERT INTO story_call_session(uuid,process_id,owner_user_id,character_id,
    direction,status,started_at,answered_at,ended_at,duration_seconds,ended_reason,summary,metadata,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(uuid(),input.process,history.owner,Number(process.character),
      input.direction,input.status,input.started_at ?? now,input.answered_at ?? null,input.ended_at ?? null,
      input.duration_seconds,input.ended_reason,input.summary,JSON.stringify(safe),now,now)
  return created(savedSession(history,Number(result.lastInsertRowid)))
}

export function createMessage(history:CallHistory, body:unknown) {
  const input = messageInput.parse(body)
  const session = history.sessions({id:input.session})[0]
  if (!session) return missing
  if ((input.user != null && input.user !== history.owner) ||
      (input.character_sender != null && input.character_sender !== session.character))
    return {status:403,data:{error:'通话发送者不匹配'}}
  const result = history.db.prepare(`INSERT INTO story_call_message(uuid,session_id,process_id,sender_type,user_id,
    character_sender_id,content,message_type,metadata,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)`)
    .run(uuid(),input.session,Number(session.process),input.sender_type,input.sender_type==='user' ? history.owner : input.user ?? null,
      input.sender_type==='assistant' ? Number(session.character) : input.character_sender ?? null,
      input.content,input.message_type,JSON.stringify(input.metadata),stamp())
  return created(history.messages({id:Number(result.lastInsertRowid)})[0])
}

export function updateSession(history:CallHistory, key:number, action:string, body:unknown) {
  const {db,owner} = history
  const session=history.sessions({id:key})[0]
  if (!session) return missing
  if (action === 'hangup') return hangup(history,key,session,body)
  if (action === 'answer') {
    if (session.status==='answered') return {status:200,data:session}
    if (session.status!=='ringing') return {status:409,data:{error:'通话已结束'}}
    const now = stamp()
    db.prepare("UPDATE story_call_session SET status='answered',answered_at=?,updated_at=? WHERE id=? AND owner_user_id=?")
      .run(now,now,key,owner)
    return {status:200,data:savedSession(history,key)}
  }
  if (action !== 'delete_record') return missing
  db.prepare(`DELETE FROM story_call_message_audio_segment WHERE message_id IN
    (SELECT id FROM story_call_message WHERE session_id=?)`).run(key)
  db.prepare('DELETE FROM story_call_message WHERE session_id=?').run(key)
  db.prepare('DELETE FROM story_call_session WHERE id=? AND owner_user_id=?').run(key,owner)
  return {status:204,data:null}
}
