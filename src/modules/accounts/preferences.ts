import { z } from 'zod'
import type { DatabaseSync } from 'node:sqlite'
import { accountProfile, userDetails } from './identity-profile.ts'
import type { IdentityStore } from './identity-store.ts'

const id = z.number().int().positive().safe()
const image = z.union([z.literal(''),z.string().trim().max(500).url().regex(/^https?:\/\//i)]).nullable()
const text = (limit: number) => z.string().trim().max(limit).nullable()
const profile = z.object({
  display_name:text(100),avatar_url:image,background_image_url:image,
  user_tags:z.array(z.string().trim().min(1).max(50)),personality_tag:text(200),personality_tag_author:text(100),
  current_world_id:id.nullable(),environment:z.object({location:z.record(z.string(),z.unknown()).nullish()}).passthrough(),
  call_transcript_submit_mode:z.enum(['auto_silence','manual','hybrid','sentence_end']),
  call_transcript_silence_ms:z.number().int().min(300).max(5000),call_transcript_min_chars:z.number().int().min(0).max(20),
  call_transcript_commit_on_sentence_end:z.boolean(),call_tts_strip_parentheses:z.boolean(),
  chat_auto_scroll_locked:z.boolean(),chat_thoughts_default_expanded:z.boolean(),
}).partial().strict()

const settings = z.object({
  enabled:z.boolean(),default_character:id.nullable(),current_character:id.nullable(),
  enable_character_state_sync:z.boolean(),default_mode:z.enum(['chat','character']),
  default_model:z.string().trim().max(128),permission_mode:z.enum(['restricted','full_access','takeover']),
}).partial().strict()

const columns = new Map([['default_character','default_character_id'],['current_character','current_character_id']])
const bad = {status:400,data:{error:'配置字段无效或不属于当前账号'}}

function patch(db: DatabaseSync, owner: number, now: number, role: boolean, input: unknown) {
  const parsed = (role ? settings : profile).safeParse(input)
  if (!parsed.success) return bad
  const stamp = new Date(now).toISOString().replace('T',' ').replace('Z','000')
  const updates = [], values = []
  for (const [key,value] of Object.entries(parsed.data)) {
    if (value === undefined) continue
    if (columns.has(key) && value !== null &&
        !db.prepare('SELECT 1 FROM characters_character WHERE id=? AND creator_id=?').get(Number(value),owner)) return bad
    // Only keys from the two strict schemas can reach SQL identifiers.
    updates.push((columns.get(key) ?? key) + '=?')
    values.push(typeof value === 'boolean' ? Number(value)
      : value !== null && typeof value === 'object' ? JSON.stringify(value) : value)
  }
  if (role) userDetails(db,owner,true)
  else ensurePreferences(db,owner,stamp)
  updates.push('updated_at=?')
  const table = role ? 'user_agent_settings' : 'user_preferences_userpreference'
  db.prepare('UPDATE ' + table + ' SET ' + updates.join(',') + ' WHERE user_id=?').run(...values,stamp,owner)
  return {status:200,data:role ? userDetails(db,owner,true).agent_settings : accountProfile(db,owner)}
}

export function ensurePreferences(db:DatabaseSync,owner:number,stamp:string) {
  db.prepare("INSERT INTO user_preferences_userpreference(user_id,user_tags,environment,call_transcript_submit_mode,call_transcript_silence_ms,call_transcript_min_chars,call_transcript_commit_on_sentence_end,call_tts_strip_parentheses,chat_auto_scroll_locked,chat_thoughts_default_expanded,created_at,updated_at) VALUES(?,'[]','{}','auto_silence',1200,2,1,0,1,0,?,?) ON CONFLICT(user_id) DO NOTHING")
    .run(owner,stamp,stamp)
}

export function preferences(store: IdentityStore, token: string, role: boolean, input?: unknown) {
  return store.authenticated(token,(db,owner,now) => input === undefined
    ? {status:200,data:userDetails(db,owner,true).agent_settings}
    : patch(db,owner,now,role,input)) ?? {status:401,data:{error:'请先登录'}}
}

export function setCurrentCharacter(db: DatabaseSync, owner: number, character:number) {
  return patch(db,owner,Date.now(),true,{current_character:character})
}
