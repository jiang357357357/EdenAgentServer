import { type IdentityStore, ensureAgentSettings, shanghaiTime } from '../accounts/index.ts'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { z } from 'zod'
import { media, ownedSummaries } from './character-summary.ts'
import { characterVisuals } from './character-visuals.ts'
import { selectedCharacterId } from './selection.ts'

const change = z.object({
  name:z.string().trim().max(100),is_default:z.boolean(),visual_costume_id:z.number().int().positive().safe().nullable(),
  visual_layout:z.enum(['standee','memory-lobby']),
}).partial().strict()
const statuses = new Map([['online','在线'],['offline','离线'],['connecting','连接中'],['error','错误'],['maintenance','维护中']])
type Summary = ReturnType<typeof ownedSummaries>['results'][number]
type Row = Record<string,SQLOutputValue>

function devices(db:DatabaseSync,owner:number,id:number,name:unknown) {
  return db.prepare('SELECT d.id,d.esp_device_id,d.esp_device_name,d.esp_model,d.esp_firmware_version,d.esp_protocol_version,'+
    'd.esp_capabilities,d.current_assistant_id AS current_assistant,d.esp_device_type,u.username AS owner_name,d.esp_status,'+
    'd.esp_startup_video_url,d.esp_last_seen,d.created_at FROM esp32_device d JOIN users_user u ON u.id=d.owner_id '+
    'WHERE d.owner_id=? AND d.current_assistant_id=? ORDER BY d.esp_last_seen DESC,d.created_at DESC').all(owner,id)
    .map(row=>({...row,current_assistant_name:name,status_display:statuses.get(String(row.esp_status)) ?? row.esp_status,
      esp_capabilities:JSON.parse(String(row.esp_capabilities)),created_at:shanghaiTime(row.created_at),
      esp_last_seen:row.esp_last_seen ? shanghaiTime(row.esp_last_seen) : null}))
}

function emotions(db:DatabaseSync,id:number) {
  const profile = db.prepare('SELECT affection,trust,attachment,possessive FROM favorability_emotion_profile WHERE character_id=?').get(id)
  return {has_emotion_profile:!!profile,affection:Number(profile?.affection ?? 0),trust:Number(profile?.trust ?? 0),
    attachment:Number(profile?.attachment ?? 0),possessive:Number(profile?.possessive ?? 0)}
}

function fields(row:Row,keys:string[]) {
  return Object.fromEntries(keys.map(key=>[key,row[key]]))
}

export function detail(db:DatabaseSync,owner:number,source:string,item:Summary) {
  const id = Number(item.id)
  const row = db.prepare('SELECT c.*,u.username AS creator_name,m.ai_name AS ai_memory_entity_name,v.ai_name AS vision_ai_entity_name,'+
    't.config_name AS tts_config_name,s.config_name AS stt_config_name FROM characters_character c '+
    'JOIN users_user u ON u.id=c.creator_id LEFT JOIN ai_ai_entity m ON m.id=c.ai_memory_entity_id AND m.user_id=c.creator_id '+
    'LEFT JOIN ai_ai_entity v ON v.id=c.vision_ai_entity_id AND v.user_id=c.creator_id '+
    'LEFT JOIN tts_user_config t ON t.id=c.tts_config_id AND t.user_id=c.creator_id '+
    'LEFT JOIN stt_user_config s ON s.id=c.stt_config_id AND s.user_id=c.creator_id WHERE c.creator_id=? AND c.id=?').get(owner,id)!
  const setting_summary = fields(row,['signature','personality','social_relations','background','appearance','system_prompt'])
  const memory_config = fields(row,['short_term_memory_limit','short_term_memory_merge_count','long_term_memory_limit',
    'long_term_memory_merge_count','conversation_history_limit'])
  const bindings = fields(row,['ai_memory_entity_id','tts_config_id','stt_config_id','vision_ai_entity_id'])
  for (const key of ['ai_memory_entity_name','vision_ai_entity_name','tts_config_name','stt_config_name'])
    if (row[key]!=null) bindings[key]=row[key]
  const live = media(source,row.live2d)
  return {...item,devices:devices(db,owner,id,item.name),character:{
    ...item.character,...bindings,...setting_summary,...memory_config,setting_summary,memory_config,
    ...emotions(db,id),...characterVisuals(db,id,source,row),model_scenes:JSON.parse(String(row.model_scenes)),
    creator_id:owner,creator_name:row.creator_name,is_owner:true,vector_collection:row.vector_collection,
    live2d:live ? new URL(live).pathname : null,avatar:item.character.avatar_url,created_at:item.created_at,updated_at:item.updated_at,
  }}
}

function update(db:DatabaseSync,owner:number,item:Summary,body:unknown,now:number) {
  const parsed = change.safeParse(body)
  if (!parsed.success) return {detail:'仅允许修改角色展示偏好或默认角色。'}
  const data = parsed.data
  const costume = data.visual_costume_id===undefined ? item.visual_costume_id : data.visual_costume_id
  const layout = data.visual_layout ?? item.visual_layout
  if (costume!=null && ('visual_costume_id' in data || 'visual_layout' in data)) {
    if (!db.prepare('SELECT id FROM characters_costume WHERE id=? AND character_id=? AND enabled=1').get(costume,item.id!))
      return {visual_costume_id:['所选服装不存在、不属于该角色或已停用。']}
    if (!db.prepare('SELECT id FROM characters_spine_asset WHERE costume_id=? AND layout=? AND enabled=1').get(costume,layout!))
      return {visual_layout:['所选服装没有可用的该展示模式资源。']}
  }
  const stamp = new Date(now).toISOString().replace('T',' ').replace('Z','000')
  if (Object.keys(data).some(key=>key!=='is_default')) db.prepare('UPDATE characters_character SET agent_alias=coalesce(?,agent_alias),'+
    'agent_visual_costume_id=?,agent_visual_layout=?,updated_at=? WHERE creator_id=? AND id=?')
    .run(data.name ?? null,costume ?? null,layout!,stamp,owner,item.id!)
  if (data.is_default) {
    ensureAgentSettings(db,owner)
    db.prepare('UPDATE user_agent_settings SET default_character_id=?,updated_at=? WHERE user_id=?').run(item.id!,stamp,owner)
  } else if (data.is_default===false)
    db.prepare('UPDATE user_agent_settings SET default_character_id=NULL WHERE user_id=? AND default_character_id=?').run(owner,item.id!)
  return undefined
}

function select(db:DatabaseSync,owner:number,items:Summary[],key:string) {
  if (key==='current') {
    const current = selectedCharacterId(db,owner,'current')
    return items.find(item=>item.id===current)
  }
  return items.find(item=>key==='default' ? item.is_default : String(item.id)===key)
}

export function readCharacters(db:DatabaseSync,owner:number,source:string,key:string) {
  const {results} = ownedSummaries(db,owner,source)
  if (!key) return {count:results.length,results:results.map(item=>detail(db,owner,source,item))}
  const item = select(db,owner,results,key)
  return item ? detail(db,owner,source,item) : undefined
}

export function assistantCharacters(store:IdentityStore,token:string,key:string,body?:unknown) {
  return store.authenticated(token,(db,owner,now)=>{
    if (body!==undefined) {
      const item = select(db,owner,ownedSummaries(db,owner,store.source).results,key)
      if (!item) return {status:404,data:{detail:'未找到。'}}
      const error = update(db,owner,item,body,now)
      if (error) return {status:400,data:error}
    }
    const data = readCharacters(db,owner,store.source,key)
    return data ? {status:200,data} : {status:404,data:{detail:key==='current'||key==='default' ? '请先创建角色。' : '未找到。'}}
  }) ?? {status:401,data:{error:'请先登录'}}
}
