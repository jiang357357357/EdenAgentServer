import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { positive, stamp } from '../external-service/index.ts'
import { number,ok } from './ownership.ts'

export function conversation(db:DatabaseSync,id:number,qq:string,group:boolean) {
  const row=db.prepare('SELECT * FROM qq_bot_chat_session WHERE bot_id=? AND qq_number=? AND is_group=?').get(id,qq,Number(group))
  if (row) return row
  const now=stamp(Date.now())
  return db.prepare(`INSERT INTO qq_bot_chat_session(bot_id,qq_number,is_group,title,created_at,updated_at,reply_mode,
    history_sequence) VALUES(?,?,?,?,?,?,'normal',0) RETURNING *`).get(id,qq,Number(group),qq,now,now)!
}
export function append(db:DatabaseSync,id:number,qq:string,group:boolean,role:string,content:string,
  metadata:Record<string,unknown>,external:string) {
  const session=conversation(db,id,qq,group)
  const key=session.id!
  if (external) {
    const previous=db.prepare('SELECT id FROM qq_bot_chat_message WHERE session_id=? AND external_message_id=? AND role=?')
      .get(key,external,role)
    if (previous) return previous.id
  }
  const time=stamp(Date.now())
  const seq=Number(session.history_sequence)+1
  db.prepare('UPDATE qq_bot_chat_session SET history_sequence=?,updated_at=? WHERE id=?').run(seq,time,key)
  return db.prepare(`INSERT INTO qq_bot_chat_message(session_id,role,content,metadata,created_at,external_message_id,
    conversation_seq,sender_permission) VALUES(?,?,?,?,?,?,?,'none')`)
    .run(key,role,content,JSON.stringify(metadata),time,external,seq).lastInsertRowid
}
export function history(db:DatabaseSync,id:number,url:URL) {
  const query=z.object({before_id:positive.optional(),target_type:z.enum(['group','user']).optional(),
    target_qq_number:number.optional(),limit:positive.default(50)}).refine(v=>!v.target_type||v.target_qq_number)
    .parse(Object.fromEntries(url.searchParams))
  const count=Math.min(100,query.limit)
  const rows=db.prepare(`SELECT m.id,m.session_id,m.role,m.content,m.created_at,m.external_message_id,m.metadata,
    s.title AS session_title,s.qq_number AS target_qq_number,CASE WHEN s.is_group THEN 'group' ELSE 'user' END AS target_type
    FROM qq_bot_chat_message m JOIN qq_bot_chat_session s ON m.session_id=s.id
    WHERE s.bot_id=? AND (? IS NULL OR (s.qq_number=? AND s.is_group=?)) AND (? IS NULL OR m.id<?)
    ORDER BY m.id DESC LIMIT ?`).all(id,query.target_qq_number??null,query.target_qq_number??null,
      Number(query.target_type==='group'),query.before_id??null,query.before_id??null,count+1)
  const items=rows.slice(0,count).map(({metadata,...row})=>{
    const data=JSON.parse(String(metadata))
    return {...row,session_qq_number:row.target_qq_number,is_group:row.target_type==='group',created_at:String(row.created_at).replace(' ','T')+'Z',
      sender:{name:data.sender_name??row.target_qq_number,qq_number:data.sender_user_id??row.target_qq_number}}
  })
  return {bot_id:id,messages:items,has_more:rows.length>count,next_before_id:rows.length>count?rows[count-1]?.id:null,synchronization:null}
}
export function events(db:DatabaseSync,id:number,url:URL) {
  const {limit,cursor,type}=z.object({limit:positive.pipe(z.number().max(100)).default(20),
    cursor:positive.optional(),type:z.string().max(64).default('')}).parse(Object.fromEntries(url.searchParams))
  const rows=db.prepare(`SELECT * FROM qq_bot_event WHERE bot_id=? AND received_at>=? AND id<?
    AND (?='' OR post_type=? OR event_type=? OR request_kind=?) ORDER BY id DESC LIMIT ?`)
    .all(id,stamp(Date.now()-604800000),cursor??Number.MAX_SAFE_INTEGER,type,type,type,type,limit+1)
  const details=db.prepare('SELECT rule_name,status,detail FROM qq_bot_event_delivery WHERE event_id=?')
  const items=rows.slice(0,limit).map(r=>({event_id:r.event_id,seq:r.id,handling:r.handling,
    received_at:Date.parse(String(r.received_at).replace(' ','T')+'Z')/1000,event:JSON.parse(String(r.payload)),automation:details.all(r.id!)}))
  return ok({items,next_cursor:rows.length>limit?String(items.at(-1)?.seq):null,retention_seconds:604800,max_events:4096,persistent:true})
}
