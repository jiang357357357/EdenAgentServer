import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { servicePage, shanghaiTime, type IdentityStore } from '../accounts/index.ts'

type Row = Record<string,SQLOutputValue>
const missing = {status:404,data:{detail:'未找到。'}}
const ok = (data:unknown)=>({status:200,data})
const visible = "s.user_id=? AND json_type(s.session_payload,'$.environment.selfAwakeUserId') IS NULL "+
  "AND json_extract(s.session_payload,'$.environment.sessionPurpose') IS NOT 'self_awake'"
const summary = 's.id,s.source,s.external_session_id,s.user_id AS user,s.assistant_id AS assistant,s.character_id AS character,'+
  's.title,s.mode,s.status,s.last_message_at,s.created_at,s.updated_at'
const message = 'm.id,m.session_map_id AS session_map,m.external_message_id,m.external_parent_message_id,m.kind,m.message_payload,'+
  'm.speaker_assistant_id AS speaker_assistant,m.speaker_character_id AS speaker_character,m.turn_index,m.orchestration_payload,'+
  'm.moncore_message_uuid,m.moncore_step_uuid,m.tool_call_id,m.sync_status,m.created_at,m.updated_at'
const payloads = new Set(['director_policy','session_payload','session_events_payload','message_payload','orchestration_payload',
  'scene_payload','execution_payload','beats_payload','completed_beat_indexes','config_snapshot'])

function decode(row:Row):Record<string,unknown> {
  return Object.fromEntries(Object.entries(row).map(([key,value])=>{
    if (typeof value!=='string') return [key,value]
    if (payloads.has(key)) return [key,JSON.parse(value)]
    if (key.endsWith('_at')) return [key,shanghaiTime(value)]
    if (key.endsWith('_uuid')) return [key,value.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/,'$1-$2-$3-$4-$5')]
    return [key,value]
  }))
}

function media(path:unknown) {
  return path ? '/media/'+String(path).split('/').map(encodeURIComponent).join('/') : ''
}

function messages(db:DatabaseSync,rows:Row[]) {
  const segments = db.prepare('SELECT g.id,g.audio_asset_id,g.segment_group_id,g.group_index,g.sequence,g.text_hash,g.text_length,'+
    'a.audio_file,a.duration_ms,a.audio_format FROM Agent_message_speech_segment g JOIN tts_synthesis_cache a ON a.id=g.audio_asset_id '+
    'WHERE g.message_id=? ORDER BY g.group_index,g.sequence,g.id')
  return rows.map(row=>({...decode(row),speech_segments:segments.all(row.id!).map(({audio_file,...item})=>({
    ...item,external_message_id:row.external_message_id,audio_url:media(audio_file),
  }))}))
}

function cursorPage(db:DatabaseSync,id:string,params:URLSearchParams) {
  const raw = params.get('limit')
  const limit = raw?.trim() && Number.isInteger(Number(raw)) ? Math.max(1,Math.min(100,Number(raw))) : 50
  const before = params.get('before')?.trim()
  const args:(string|number)[] = [id]
  let where = ' FROM Agent_message_map m WHERE m.session_map_id=?'
  if (before) {
    const cursor = db.prepare('SELECT created_at,id FROM Agent_message_map WHERE session_map_id=? AND external_message_id=?').get(id,before)
    if (!cursor) return {status:400,data:{error:'消息分页游标不存在。'}}
    where += ' AND (m.created_at,m.id)<(?,?)'
    args.push(String(cursor.created_at),Number(cursor.id))
  }
  const rows = db.prepare('SELECT '+message+where+' ORDER BY m.created_at DESC,m.id DESC LIMIT ?').all(...args,limit+1)
  const has_more = rows.length>limit
  const page = rows.slice(0,limit).reverse()
  return ok({items:messages(db,page),has_more,next_cursor:has_more ? page[0]!.external_message_id : null})
}

function runs(db:DatabaseSync,id:string) {
  return db.prepare('SELECT id,session_map_id AS session_map,external_plan_id,external_user_message_id,source,diagnostic,scene_payload,'+
    'execution_payload,beats_payload,status,active_beat_index,completed_beat_indexes,participant_count,error,created_at,updated_at '+
    'FROM Agent_director_run WHERE session_map_id=? ORDER BY created_at,id').all(id).map(decode)
}

function participants(db:DatabaseSync,id:string) {
  return db.prepare("SELECT p.id,p.assistant_id AS assistant,coalesce(nullif(trim(a.agent_alias),''),a.name) AS assistant_name,"+
    'p.character_id AS character,c.name AS character_name,c.signature AS character_signature,c.avatar,c.tts_config_id,'+
    'p.position,p.enabled,p.config_snapshot,p.joined_at,p.updated_at FROM Agent_session_participant p '+
    'JOIN characters_character a ON a.id=p.assistant_id LEFT JOIN characters_character c ON c.id=p.character_id '+
    'WHERE p.session_map_id=? ORDER BY p.position,p.id').all(id).map(({avatar,...row})=>({
      ...decode(row),enabled:!!row.enabled,character_avatar_url:media(avatar),standing_image_url:'',
    }))
}

function sessions(db:DatabaseSync,user:number,url:URL,id?:string,action?:string) {
  const external = url.searchParams.get('external_session_id')
  const args:(number|string)[] = [user]
  let where = ' FROM Agent_session_map s WHERE '+visible
  if (url.searchParams.get('history')==='imported')
    where += " AND s.source IN ('story','channel') AND s.status='archived' AND json_type(s.session_payload,'$.legacy') IS NOT NULL"
  if (external) { where+=' AND s.external_session_id=?'; args.push(external) }
  if (!id) {
    const count = Number(db.prepare('SELECT count(*) AS n'+where).get(...args)!.n)
    return servicePage(url,count,(size,offset)=>db.prepare('SELECT '+summary+where+' ORDER BY s.updated_at DESC,s.id DESC LIMIT ? OFFSET ?')
      .all(...args,size,offset).map(decode))
  }
  const columns = action ? 's.id' : summary+',s.director_policy,s.session_payload,s.session_events_payload'
  const row = db.prepare('SELECT '+columns+where+' AND s.id=?').get(...args,id)
  if (!row) return missing
  if (action==='messages') return cursorPage(db,id,url.searchParams)
  if (action==='participants') return ok(participants(db,id))
  if (action==='director-runs') return ok(runs(db,id))
  const rows = db.prepare('SELECT '+message+' FROM Agent_message_map m WHERE session_map_id=? ORDER BY m.id').all(id)
  return ok({...decode(row),messages:messages(db,rows),participants:participants(db,id),director_runs:runs(db,id)})
}

function allMessages(db:DatabaseSync,user:number,url:URL,id?:string) {
  const where = ' FROM Agent_message_map m JOIN Agent_session_map s ON s.id=m.session_map_id WHERE '+visible
  if (id) {
    const row = db.prepare('SELECT '+message+where+' AND m.id=?').get(user,id)
    return row ? ok(messages(db,[row])[0]) : missing
  }
  const count = Number(db.prepare('SELECT count(*) AS n'+where).get(user)!.n)
  return servicePage(url,count,(size,offset)=>messages(db,db.prepare('SELECT '+message+where+
    ' ORDER BY m.created_at DESC,m.id DESC LIMIT ? OFFSET ?').all(user,size,offset)))
}

export function readArchive(store:IdentityStore,token:string,path:string) {
  const url = new URL(path,store.source)
  const hit = /^\/api\/agent\/(sessions|messages)\/(?:([1-9]\d*)\/(?:(messages|participants|director-runs)\/)?)?$/.exec(url.pathname)
  if (!hit || hit[1]==='messages' && hit[3]) return missing
  return store.authenticated(token,(db,user)=>hit[1]==='messages' ? allMessages(db,user,url,hit[2])
    : sessions(db,user,url,hit[2],hit[3])) ?? {status:401,data:{}}
}
