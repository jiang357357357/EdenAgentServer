import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'

const text = (max:number)=>z.string().trim().refine(value=>[...value].length<=max && !value.includes('\0'))
const limit = (max:number)=>z.number().int().min(1).max(max)
const link = z.number().int().positive().safe().nullable()
const score = z.number().min(-1).max(1)
const schema = z.object({
  name:text(100).refine(Boolean),description:text(2000),signature:text(500).nullable().transform(value=>value ?? ''),
  personality:text(5000),social_relations:text(3000),background:text(5000),appearance:text(2000),system_prompt:text(10000),
  ai_talk_entity_id:link,ai_memory_entity_id:link,tts_config_id:link,stt_config_id:link,vision_ai_entity_id:link,default_visual_action_id:link,
  short_term_memory_limit:limit(200),short_term_memory_merge_count:limit(50),long_term_memory_limit:limit(500),
  long_term_memory_merge_count:limit(20),conversation_history_limit:limit(50),visual_preference:z.enum(['static','dynamic','spine']),
  affection:score,trust:score,attachment:score,possessive:score,avatar:z.null(),
}).partial().strict()
type Input = z.infer<typeof schema>
const defaults = {description:'',signature:'',personality:'',social_relations:'',background:'',appearance:'',system_prompt:'',
  short_term_memory_limit:50,short_term_memory_merge_count:10,long_term_memory_limit:100,long_term_memory_merge_count:5,
  conversation_history_limit:10,visual_preference:'static',agent_alias:'',agent_visual_layout:'standee',avatar:'',live2d:'',
  model_scenes:'{}',background_context:'{}',vector_collection:''}

function validLinks(db:DatabaseSync,owner:number,id:number|undefined,input:Input) {
  for (const model of [input.ai_talk_entity_id,input.ai_memory_entity_id])
    if (model && !db.prepare("SELECT id FROM ai_ai_entity WHERE id=? AND user_id=? AND status='active'").get(model,owner)) return false
  if (input.vision_ai_entity_id && !db.prepare('SELECT id FROM ai_ai_entity WHERE id=? AND user_id=? AND is_multimodal=1')
    .get(input.vision_ai_entity_id,owner)) return false
  if (input.tts_config_id && !db.prepare('SELECT id FROM tts_user_config WHERE id=? AND user_id=?').get(input.tts_config_id,owner)) return false
  if (input.stt_config_id && !db.prepare('SELECT id FROM stt_user_config WHERE id=? AND user_id=?').get(input.stt_config_id,owner)) return false
  return !input.default_visual_action_id || !!id && !!db.prepare('SELECT id FROM characters_visual_action WHERE id=? AND character_id=? AND enabled=1')
    .get(input.default_visual_action_id,id)
}

export function ensureCostume(db:DatabaseSync,id:number,stamp:string) {
  db.prepare("INSERT INTO characters_costume(character_id,costume_id,name,description,avatar,is_default,enabled,sort_order,metadata,created_at,updated_at) "+
    "VALUES(?,'default','默认服装','','',1,1,100,'{}',?,?)").run(id,stamp,stamp)
}

function insert(db:DatabaseSync,owner:number,stamp:string,input:Input) {
  const values = {...defaults,...input,creator_id:owner,created_at:stamp,updated_at:stamp}
  const names = Object.keys(values)
  const result = db.prepare('INSERT INTO characters_character('+names.join(',')+') VALUES('+names.map(()=>'?').join(',')+')')
    .run(...Object.values(values).map(value=>value ?? null))
  const id = Number(result.lastInsertRowid)
  db.prepare('UPDATE characters_character SET vector_collection=? WHERE id=?').run('char_memory_'+id,id)
  ensureCostume(db,id,stamp)
  return id
}

function emotions(db:DatabaseSync,id:number,stamp:string,values:(number|undefined)[]) {
  const args = values.map(value=>value ?? null)
  db.prepare('INSERT INTO favorability_emotion_profile(character_id,affection,trust,attachment,possessive,total_interactions,created_at,updated_at) '+
    'VALUES(?,?,?,?,?,0,?,?) ON CONFLICT(character_id) DO UPDATE SET affection=coalesce(?,affection),trust=coalesce(?,trust),'+
    'attachment=coalesce(?,attachment),possessive=coalesce(?,possessive),updated_at=excluded.updated_at')
    .run(id,...args.map(value=>value ?? 0),stamp,stamp,...args)
}

// SQL column names below come exclusively from the strict serializer and fixed defaults.
export function writeCharacter(db:DatabaseSync,owner:number,stamp:string,id:number|undefined,body:unknown) {
  const parsed = schema.safeParse(body)
  if (!parsed.success || !id && !parsed.data.name) return undefined
  if (!validLinks(db,owner,id,parsed.data)) return undefined
  const {affection,trust,attachment,possessive,avatar,...fields} = parsed.data
  const key = id ?? insert(db,owner,stamp,fields)
  const names = Object.keys(fields)
  if (id && names.length) db.prepare('UPDATE characters_character SET '+names.map(name=>name+'=?').join(',')+
    ',updated_at=? WHERE creator_id=? AND id=?').run(...Object.values(fields).map(value=>value ?? null),stamp,owner,key)
  const changes = [affection,trust,attachment,possessive]
  if (!id || changes.some(value=>value!==undefined)) emotions(db,key,stamp,changes)
  return key
}
