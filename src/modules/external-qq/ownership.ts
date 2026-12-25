import { randomBytes } from 'node:crypto'
import type { DatabaseSync,SQLOutputValue } from 'node:sqlite'
import { z } from 'zod'
import { present,reply,stamp,type RequestContext } from '../external-service/index.ts'
export type Bot=Record<string,SQLOutputValue>&{id:number;owner_id:number;bot_id:string}
export const number=z.string().regex(/^\d{5,20}$/)
export const botNumber=z.string().regex(/^\d{5,11}$/)
export const ok=(data:unknown,status=200)=>reply({success:true,data},status)
export const error=(message:string,status=400)=>reply({success:false,error:message},status)
export const missing=()=>error('机器人不存在',404)
export const wrong=()=>error('请求方法不允许',405)
export const base=`SELECT b.*,u.username AS owner_username,a.name AS assistant_character_name,
  CASE WHEN a.id IS NOT NULL THEN a.avatar ELSE c.avatar END AS bound_avatar,
  coalesce(nullif(a.agent_alias,''),a.name) AS assistant_name,c.name AS character_name FROM qq_bot b
  JOIN users_user u ON b.owner_id=u.id LEFT JOIN characters_character a ON a.id=b.assistant_id AND a.creator_id=b.owner_id
  LEFT JOIN characters_character c ON c.id=b.character_id AND c.creator_id=b.owner_id WHERE b.owner_id=?`
export function find(db:DatabaseSync,user:number,id:number) {
  return db.prepare(base+' AND b.id=?').get(user,id) as Bot|undefined
}
export function selected(db:DatabaseSync,user:number) {
  const row=db.prepare(`SELECT id FROM qq_bot WHERE owner_id=? ORDER BY
    (id=(SELECT default_bot_id FROM qq_bot_user_setting WHERE user_id=?)) DESC,last_seen DESC,created_at DESC,id DESC LIMIT 1`).get(user,user)
  return row?Number(row.id):null
}
export function setDefault(db:DatabaseSync,user:number,id:number) {
  const time=stamp(Date.now())
  db.prepare(`INSERT INTO qq_bot_user_setting(user_id,default_bot_id,created_at,updated_at) VALUES(?,?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET default_bot_id=excluded.default_bot_id,updated_at=excluded.updated_at`).run(user,id,time,time)
}
export function insert(db:DatabaseSync,user:number,qq:string) {
  const time=stamp(Date.now()),first=!selected(db,user)
  const id=Number(db.prepare(`INSERT INTO qq_bot(owner_id,bot_id,bot_name,qq_contacts,qq_groups,keywords,status,
    created_at,updated_at,signature,qq_nickname,card_style,agent_tool_progress_enabled,agent_reply_card_enabled,
    active_ws_channel,agent_reply_length,agent_tts_mode,agent_prompt_mode_enabled)
    VALUES(?,?,?,'[]','[]','[]','offline',?,?,'','','{}',1,1,'','medium','none',0)`)
    .run(user,qq,'QQBot_'+qq,time,time).lastInsertRowid)
  if (first) setDefault(db,user,id)
  return find(db,user,id)!
}
export function serialize(row:Bot,defaultId:number|null) {
  const {owner_id,assistant_id,character_id,bound_avatar,active_ws_channel,card_hero_image,...data}=present(row,['qq_contacts','qq_groups','keywords','card_style'])
  for (const k of ['agent_prompt_mode_enabled','agent_reply_card_enabled','agent_tool_progress_enabled']) data[k]=Boolean(data[k])
  const parts=String(bound_avatar??'').replaceAll('\\','/').split('/')
  const avatar=parts.every(part=>part&&part!=='.'&&part!=='..')?'/media/'+parts.map(encodeURIComponent).join('/'):null
  return {...data,id:row.id,bot_id:row.bot_id,bot_name:row.bot_name,qq_nickname:row.qq_nickname,status:row.status,
    owner:owner_id,assistant:assistant_id,character:character_id,is_default:row.id===defaultId,
    status_display:row.status==='online'?'在线':row.status==='offline'?'离线':'错误',
    character_avatar_url:avatar,card_hero_image_url:card_hero_image?'/media/'+card_hero_image:null}
}
export function pairing({db,user,now,body}:RequestContext) {
  const minutes=z.object({ttl_minutes:z.coerce.number().int().default(10)}).parse(body).ttl_minutes
  const ttl=Math.min(30,Math.max(1,minutes))*60,token=randomBytes(36).toString('base64url')
  db.prepare('UPDATE qq_bot_pairing_token SET consumed_at=? WHERE owner_id=? AND consumed_at IS NULL').run(stamp(now),user)
  db.prepare('INSERT INTO qq_bot_pairing_token(owner_id,token,expires_at,created_at) VALUES(?,?,?,?)')
    .run(user,token,stamp(now+ttl*1000),stamp(now))
  return ok({token,ttl_seconds:ttl,expires_at:new Date(now+ttl*1000).toISOString(),created_at:new Date(now).toISOString()})
}
