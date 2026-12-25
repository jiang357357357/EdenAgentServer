import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { CallHistory } from './history.ts'

const input=z.object({ended_reason:z.string().trim().max(120).default('user_hangup')}).strict()
function duration(seconds:number) {
  const hours=Math.floor(seconds/3600),minutes=Math.floor(seconds/60)%60
  return (hours?hours+'小时':'')+(minutes||hours?minutes+'分':'')+(seconds%60)+'秒'
}

function summary(history:CallHistory,key:number,text:string,reason:string) {
  const rows=history.db.prepare(`SELECT DISTINCT sender_type FROM story_call_message
    WHERE session_id=? AND sender_type IN ('user','assistant') AND trim(content)<>''`).all(key)
  const speakers=new Set(rows.map(row=>row.sender_type))
  const participation=speakers.size===2?'双方都说话了':speakers.has('user')?'只有用户说话了'
    :speakers.has('assistant')?'只有角色说话了':'双方均未发言'
  const ending=new Map([['user_hangup','用户挂断了电话'],['character_hangup','角色挂断了电话'],
    ['declined','通话被拒绝'],['missed','通话未接听'],['failed','通话未成功建立']]).get(reason)
  return [text,participation,ending].filter(Boolean).join('。')
}

export function hangup(history:CallHistory,key:number,session:Record<string,unknown>,body:unknown) {
  const {ended_reason}=input.parse(body)
  if (!['ringing','answered'].includes(String(session.status))) return {status:200,data:session}
  const {owner,db}=history
  const now=new Date(),stamp=now.toISOString().replace('T',' ').replace('Z','000')
  const seconds=Math.max(0,Math.floor((now.getTime()-Date.parse(String(session.started_at)))/1000))
  const text='📞 通话已结束（'+(session.direction==='outgoing'?'呼出':'呼入')+'，'+duration(seconds)+'）'
  db.prepare(`UPDATE story_call_session SET status='ended',ended_at=?,updated_at=?,duration_seconds=?,ended_reason=?,
    summary=CASE WHEN summary='' THEN ? ELSE summary END WHERE id=? AND owner_user_id=?`)
    .run(stamp,stamp,seconds,ended_reason,summary(history,key,text,ended_reason),key,owner)
  if (seconds>0) {
    db.prepare(`INSERT INTO story_call_message(uuid,session_id,process_id,sender_type,user_id,content,message_type,metadata,created_at)
      VALUES(?,?,?,'system',?,?,'system',?,?)`).run(randomUUID().replaceAll('-',''),key,Number(session.process),owner,text,
      JSON.stringify({call_summary:true,duration_seconds:seconds}),stamp)
    db.prepare(`UPDATE Agent_session_map SET last_message_at=?,updated_at=? WHERE user_id=? AND id IN
      (SELECT agent_session_id FROM story_call_process WHERE id=? AND owner_user_id=?)`)
      .run(stamp,stamp,owner,Number(session.process),owner)
  }
  return {status:200,data:history.sessions({id:key})[0]!,closed:true,summarize:seconds>0&&!session.summary}
}
