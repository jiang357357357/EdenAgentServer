import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
const date = (s: SQLOutputValue | undefined) => s ? String(s).replace(' ','T') + 'Z' : null

export function ensureAgentSettings(db: DatabaseSync, userId: number) {
  const get = db.prepare('SELECT * FROM user_agent_settings WHERE user_id=?')
  let row = get.get(userId)
  if (!row) {
    const now = new Date().toISOString().replace('T',' ').replace('Z','000')
    db.prepare("INSERT INTO user_agent_settings(user_id,enabled,enable_character_state_sync,default_mode,default_model,permission_mode,created_at,updated_at) VALUES(?,1,1,'chat','','restricted',?,?)")
      .run(userId,now,now)
    row = get.get(userId)!
  }
  return { id: row.id, enabled: !!row.enabled, default_character: row.default_character_id,
    current_character: row.current_character_id, enable_character_state_sync: !!row.enable_character_state_sync,
    default_mode: row.default_mode, default_model: row.default_model, permission_mode: row.permission_mode,
    created_at: date(row.created_at), updated_at: date(row.updated_at) }
}

export function userDetails(db: DatabaseSync, id: number, includeSettings: boolean) {
  const u = db.prepare('SELECT username,is_staff,is_superuser,date_joined,last_login,ws_session_id FROM users_user WHERE id=?').get(id)
  if (!u) throw new Error('用户不存在')
  return {id, username:String(u.username), is_staff:!!u.is_staff, is_superuser:!!u.is_superuser,
    date_joined:date(u.date_joined),last_login:date(u.last_login),ws_session_id:u.ws_session_id,
    ...(includeSettings ? {agent_settings:ensureAgentSettings(db,id)} : {})}
}

export function accountProfile(db: DatabaseSync, id: number) {
  const prefs = db.prepare('SELECT * FROM user_preferences_userpreference WHERE user_id=?').get(id)
  const role = db.prepare('SELECT role FROM users_user WHERE id=?').get(id)?.role
  return { ...userDetails(db,id,true),role,
    display_name:prefs?.display_name ?? null, avatar_url:prefs?.avatar_url ?? null,
    background_image_url:prefs?.background_image_url ?? null, user_tags:JSON.parse(String(prefs?.user_tags ?? '[]')),
    personality_tag:prefs?.personality_tag ?? null, personality_tag_author:prefs?.personality_tag_author ?? null,
    current_world_id:prefs?.current_world_id ?? null, environment:JSON.parse(String(prefs?.environment ?? '{}')),
    call_transcript_submit_mode:prefs?.call_transcript_submit_mode ?? 'auto_silence',
    call_transcript_silence_ms:prefs?.call_transcript_silence_ms ?? 1200,
    call_transcript_min_chars:prefs?.call_transcript_min_chars ?? 2,
    call_transcript_commit_on_sentence_end:!!(prefs?.call_transcript_commit_on_sentence_end ?? true),
    call_tts_strip_parentheses:!!prefs?.call_tts_strip_parentheses,chat_auto_scroll_locked:!!(prefs?.chat_auto_scroll_locked ?? true),
    chat_thoughts_default_expanded:!!prefs?.chat_thoughts_default_expanded,
    preferences_created_at:date(prefs?.created_at),preferences_updated_at:date(prefs?.updated_at) }
}
