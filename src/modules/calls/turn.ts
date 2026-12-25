import { randomUUID } from 'node:crypto'
import type { IdentityStore } from '../accounts/index.ts'
import { CallHistory } from './history.ts'
import { createMessage, updateSession } from './write.ts'

type Session=Record<string,unknown>
export function callScope(session:Session) {
  return {user_id:String(session.owner_user),character_id:Number(session.character),
    process_id:Number(session.process),call_id:String(session.uuid)}
}

function current(history:CallHistory,id:number) {
  const session=history.sessions({id})[0]
  if (!session) return
  const role=history.db.prepare(`SELECT c.tts_config_id FROM characters_character c
    JOIN story_call_process p ON p.character_id=c.id AND p.owner_user_id=c.creator_id
    WHERE c.id=? AND c.creator_id=? AND p.id=?`).get(Number(session.character),history.owner,Number(session.process))
  if (!role) return
  return {session,config:role.tts_config_id}
}

const active=(s:Session)=>s.status==='ringing'||s.status==='answered'
export function beginCallTurn(store:IdentityStore,token:string,id:number,text:string,busy:boolean,serviceUser?:string) {
  return store.authenticated(token,(db,owner)=>{
    const history=new CallHistory(db,owner)
    const item=current(history,id)
    if (!item) return {error:404 as const}
    if (busy || !active(item.session)) return {error:409 as const}
    if (String(owner)!==serviceUser) return {error:503 as const}
    const scope=callScope(item.session)
    let request_id='opening'
    if (text) {
      const message=createMessage(history,{session:id,sender_type:'user',content:text})
      if (message.status!==201) throw Error('未能保存通话输入')
      request_id=String((message.data as Session).uuid)
    } else if (db.prepare("SELECT 1 FROM story_call_message WHERE session_id=? AND sender_type='assistant'").get(id)) {
      return {error:409 as const}
    }
    return {scope:{...scope,request_id},config:item.config}
  })
}

type Audio={audio_url:string;duration_ms:number|null}
export function finishCallTurn(store:IdentityStore,token:string,id:number,uuid:string,text:string,audio?:Audio) {
  return store.authenticated(token,(db,owner)=>{
    const history=new CallHistory(db,owner)
    const item=current(history,id)
    if (!item || item.session.uuid!==uuid || !active(item.session)) return
    if (item.session.status==='ringing') updateSession(history,id,'answer',{})
    const result=createMessage(history,{session:id,sender_type:'assistant',content:text})
    if (result.status!==201) throw Error('未能保存通话回复')
    const key=Number((result.data as Session).id)
    if (audio) {
      const stamp=new Date().toISOString().replace('T',' ').replace('Z','000')
      db.prepare(`INSERT INTO story_call_message_audio_segment
        (uuid,message_id,segment_index,content,audio_url,duration_ms,status,error_message,created_at,updated_at)
        VALUES(?,?,0,?,?,?,'ready','',?,?)`).run(randomUUID().replaceAll('-',''),key,text,audio.audio_url,audio.duration_ms,stamp,stamp)
    }
    const message=history.messages({id:key})[0]!
    return {key,message,segment:message.audio_segments[0]}
  })
}
