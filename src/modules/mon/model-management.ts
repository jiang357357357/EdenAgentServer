import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { z } from 'zod'
import { modelParams } from './provider-metadata.ts'
import { shanghaiTime } from '../accounts/index.ts'

type Row = Record<string,SQLOutputValue>
const ranks = ['off','minimal','low','medium','high','xhigh','max']
const aliases = new Map(['off','u','r','sr','ssr','ur','x'].map((name,i)=>[name,ranks[i]!]))
function levels(value:string|string[]) {
  if (typeof value==='string' && !value.trim()) return ''
  if (typeof value==='string' && value.trim().toLowerCase()==='none') return []
  const parts = typeof value==='string' ? value.split(/[,，、]/) : value
  const names = parts.map(item=>item.trim().toLowerCase()).map(item=>aliases.get(item) ?? item)
  if (names.some(item=>!ranks.includes(item))) return null
  return ranks.filter(item=>names.includes(item))
}

const field = (max:number)=>z.string().trim().min(1).max(max)
const endpoint = field(200).refine(value=>{
  if (!URL.canParse(value)) return false
  const url = new URL(value)
  return ['http:','https:'].includes(url.protocol) && !url.username && !url.password
})
const bool = z.union([z.boolean(),z.literal('true'),z.literal('false'),z.literal(1),z.literal(0)])
  .transform(value=>value===true || value==='true' || value===1)
const number = z.union([z.literal(''),z.coerce.number().finite()]).nullable()
const input = z.object({
  ai_name:field(100),vendor:field(50),ai_model:field(100),api_key:field(200),api_endpoint:endpoint,
  status:field(20),is_multimodal:bool,characters:z.array(z.coerce.number().int().positive().safe()).max(1000),
  default_params:z.record(z.string(),z.unknown()),thinking_enabled:bool,reasoning_effort:z.string(),
  reasoning_levels:z.union([z.string(),z.array(z.string())]).transform(levels).refine(value=>value!==null),
  temperature:number,top_p:number,top_k:number,max_tokens:number,frequency_penalty:number,presence_penalty:number,
  response_format:z.string(),
}).partial()
type Input = z.infer<typeof input>

function params(row:Row, values:Input, vendor:string) {
  const defaults = {...JSON.parse(String(row.default_params ?? '{}')),...values.default_params}
  const legacy = String(defaults.thinking_level ?? '').toLowerCase()
  delete defaults.thinking_level
  if (legacy) defaults.thinking_enabled ??= legacy!=='off'
  if (defaults.thinking_enabled && ['low','medium','high'].includes(legacy)) defaults.reasoning_effort ??= legacy
  applyParams(defaults,values,vendor,String(values.ai_model ?? row.ai_model ?? 'gpt-3.5-turbo'))
  if (!['deepseek','xiaomi'].includes(vendor)) delete defaults.max_tokens
  if (defaults.thinking_enabled===false) delete defaults.reasoning_effort
  return defaults
}

function applyParams(defaults:Record<string,unknown>,values:Input,vendor:string,model:string) {
  for (const {name:key,param_value_map:map} of modelParams(vendor,model)) {
    const value = values[key as keyof Input]
    if (value===undefined) continue
    if (value===null || value==='') delete defaults[key]
    else defaults[key] = map && Object.hasOwn(map,String(value)) ? map[String(value)] : value
  }
}

function detail(db:DatabaseSync,row:Row) {
  const characters = db.prepare('SELECT c.id,c.name FROM characters_character c JOIN ai_ai_entity_characters a '+
    'ON c.id=a.character_id WHERE a.aientity_id=? AND c.creator_id=? ORDER BY c.id').all(row.id!,row.user_id!)
  const dates = ['created_at','updated_at','last_activity','last_api_call_at']
  const flags = ['is_choice_default','is_vision_default','is_multimodal']
  return {...row,characters,default_params:params(row,{},String(row.vendor)),
    ...Object.fromEntries(dates.map(key=>[key,row[key] ? shanghaiTime(row[key]) : null])),
    ...Object.fromEntries(flags.map(key=>[key,!!row[key]]))}
}

function remove(db:DatabaseSync,owner:number,id:string) {
  db.prepare('DELETE FROM ai_ai_entity_characters WHERE aientity_id=?').run(id)
  for (const column of ['ai_memory_entity_id','ai_talk_entity_id','vision_ai_entity_id']) {
    db.prepare('UPDATE characters_character SET '+column+'=NULL WHERE '+column+'=? AND creator_id=?').run(id,owner)
  }
  db.prepare('UPDATE vision_config SET ai_entity_id=NULL WHERE ai_entity_id=?').run(id)
  db.prepare('DELETE FROM ai_ai_entity WHERE user_id=? AND id=?').run(owner,id)
  return {status:204,data:null}
}

function save(db:DatabaseSync,owner:number,row:Row,values:Input) {
  const vendor = values.vendor ?? String(row.vendor ?? 'openai')
  const now = new Date().toISOString().replace('T',' ').replace('Z','000')
  const args = [values.ai_name ?? row.ai_name!,vendor,values.ai_model ?? row.ai_model ?? 'gpt-3.5-turbo',
    values.api_key ?? row.api_key!,values.api_endpoint ?? row.api_endpoint!,values.status ?? row.status ?? 'active',
    Number(values.is_multimodal ?? row.is_multimodal ?? false),JSON.stringify(params(row,values,vendor)),now,owner]
  if (row.id) {
    db.prepare('UPDATE ai_ai_entity SET ai_name=?,vendor=?,ai_model=?,api_key=?,api_endpoint=?,status=?,is_multimodal=?,'+
      'default_params=?,updated_at=? WHERE user_id=? AND id=?').run(...args,row.id)
    return row.id
  }
  return db.prepare('INSERT INTO ai_ai_entity(ai_name,vendor,ai_model,api_key,api_endpoint,status,is_multimodal,'+
    'default_params,updated_at,user_id,last_activity,created_at,total_messages,api_calls_count,is_choice_default,is_vision_default) '+
    'VALUES(?,?,?,?,?,?,?,?,?,?,?,?,0,0,0,0)').run(...args,now,now).lastInsertRowid
}

function validate(db:DatabaseSync,owner:number,row:Row,values:Input) {
  if (!row.id && !(values.ai_name && values.api_key && values.api_endpoint)) return '需要名称、密钥与服务地址'
  if (values.ai_name && db.prepare('SELECT id FROM ai_ai_entity WHERE user_id=? AND ai_name=? AND id<>?')
    .get(owner,values.ai_name,row.id ?? 0)) return '模型名称已存在'
  const owned = db.prepare('SELECT id FROM characters_character WHERE creator_id=? AND id=?')
  if (values.characters?.some(id=>!owned.get(owner,id))) return '角色不存在'
}

// Only the source-checked, capability-authenticated desktop channel may return editable credentials.
export function manageModel(db:DatabaseSync,owner:number,method:string,id:string|undefined,body:unknown) {
  const find = db.prepare('SELECT * FROM ai_ai_entity WHERE user_id=? AND id=?')
  const row = id ? find.get(owner,id) : {}
  if (!row) return {status:404,data:{detail:'模型不存在'}}
  if (id && method==='GET') return {status:200,data:detail(db,row)}
  if (id && method==='DELETE') return remove(db,owner,id)
  if (method!==(id?'PUT':'POST')) return {status:405,data:{detail:'请求方式无效'}}
  const parsed = input.safeParse(body)
  if (!parsed.success) return {status:400,data:{detail:'模型参数无效'}}
  const error = validate(db,owner,row,parsed.data)
  if (error) return {status:400,data:{detail:error}}
  const key = save(db,owner,row,parsed.data)
  if (parsed.data.characters) {
    db.prepare('DELETE FROM ai_ai_entity_characters WHERE aientity_id=?').run(key)
    const link = db.prepare('INSERT INTO ai_ai_entity_characters(aientity_id,character_id) VALUES(?,?)')
    for (const character of new Set(parsed.data.characters)) link.run(key,character)
  }
  return {status:id?200:201,data:detail(db,find.get(owner,key)!)}
}
