import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { z } from 'zod'
import { shanghaiTime } from '../accounts/index.ts'

type Kind = 'tts'|'stt'
type Row = Record<string,SQLOutputValue>
const path = /^\/api\/(tts|stt)\/configs\/(?:([1-9]\d*)\/)?$/
const defaultPath = '/api/stt/configs/default/'
const summary = /^\/api\/core\/(tts|stt)\/configs\/$/
export const speechPath = (url:string)=>path.test(url) || url===defaultPath || summary.test(url)
const text = (length:number)=>z.string().trim().min(1).max(length)
const numeric = z.union([z.number(),z.string().trim().min(1)]).transform(Number).pipe(z.number().finite())
const integer = (min:number,max:number)=>numeric.pipe(z.number().int().min(min).max(max))
const flag = z.union([z.boolean(),z.enum(['true','false','1','0']),z.literal(1),z.literal(0)])
  .transform(value=>['true','1'].includes(String(value)))
const vad = z.object({
  end_silence_ms:integer(300,5000),session_end_silence_ms:integer(1000,15000),
  min_speech_duration_ms:integer(100,2000),preroll_ms:integer(0,3000),chunk_ms:integer(100,1000),
  auto_finish:flag,auto_send:flag,speech_noise_threshold:numeric.pipe(z.number().min(0.1).max(1)),
}).partial().passthrough()
const common = {
  config_name:text(100).default('默认配置'),
  service_url:text(200).refine(value=>{
    if (!URL.canParse(value)) return false
    const url = new URL(value)
    return ['http:','https:'].includes(url.protocol) && !url.username && !url.password
  }).default('http://localhost:40302'),
  default_params:z.record(z.string(),z.unknown()).default({}),
}
const schemas = {
  tts:z.object({...common,vendor:z.enum(['mongsv','monsystem']).default('mongsv'),
    version:text(10).default('v2'),default_role:text(50).default('缪尔赛斯'),default_emotion:text(20).default('平常'),
    text_language:z.enum(['中文','英文','日文','粤语','韩文','中英混合','日英混合','粤英混合','韩英混合','多语种混合','多语 种混合(粤语)']).default('中文'),
    timeout:integer(1,2147483647).default(30),default_speed:numeric.pipe(z.number().min(0.1).max(3)).default(1),
    vendor_params:z.record(z.string(),z.unknown()).default({})}),
  stt:z.object({...common,vendor:z.enum(['gsv','gradio','monsystem']).default('gsv'),
    timeout:integer(1,300).default(60),retry_count:integer(0,10).default(3),
    default_language:z.enum(['auto','zh','en','ja','ko']).default('zh'),
    vendor_params:z.object({realtime_vad:vad.nullish()}).passthrough().default({})}),
}

const initial = {vendor_params:{model_type:'funasr',model_size:'large',precision:'float32',
  realtime_vad:{end_silence_ms:1200,session_end_silence_ms:3000,auto_finish:true,auto_send:false,
    min_speech_duration_ms:250,speech_noise_threshold:0.6,preroll_ms:1200,chunk_ms:200}}}

function serialize(row:Row) {
  const {user_id,created_at,updated_at,vendor_params,default_params,...fields} = row
  return {...fields,user:user_id,created_at:shanghaiTime(created_at),updated_at:shanghaiTime(updated_at),
    vendor_params:JSON.parse(String(vendor_params)),default_params:JSON.parse(String(default_params))}
}

function list(db:DatabaseSync,owner:number,kind:Kind,brief:boolean) {
  const extra = kind==='tts'?'default_role,default_emotion,default_speed':'default_language,timeout,retry_count'
  const columns = brief ? 'id,config_name,vendor,service_url,'+extra : '*'
  const rows = db.prepare('SELECT '+columns+' FROM '+kind+'_user_config WHERE user_id=? ORDER BY updated_at DESC,id DESC').all(owner)
  return {status:200,data:brief?{success:true,count:rows.length,configs:rows}:rows.map(serialize)}
}

function remove(db:DatabaseSync,owner:number,kind:Kind,id:string) {
  const field = kind+'_config_id'
  db.prepare('UPDATE characters_character SET '+field+'=NULL WHERE creator_id=? AND '+field+'=?').run(owner,id)
  if (kind==='tts') db.prepare('UPDATE tts_synthesis_cache SET tts_config_id=NULL WHERE user_id=? AND tts_config_id=?').run(owner,id)
  db.prepare('DELETE FROM '+kind+'_user_config WHERE user_id=? AND id=?').run(owner,id)
  return {status:204,data:null}
}

function save(db:DatabaseSync,owner:number,kind:Kind,body:unknown,row?:Row) {
  const table = kind+'_user_config'
  const submitted = z.record(z.string(),z.unknown()).safeParse(body)
  if (!submitted.success) return {status:400,data:{detail:'无效的语音配置'}}
  const parsed = schemas[kind].safeParse({...row && serialize(row),...submitted.data})
  if (!parsed.success) return {status:400,data:parsed.error.flatten().fieldErrors}
  const values = parsed.data
  if (db.prepare('SELECT id FROM '+table+' WHERE user_id=? AND config_name=? AND id<>?').get(owner,values.config_name,row?.id ?? 0))
    return {status:400,data:{config_name:['配置名称已存在']}}
  const now = new Date().toISOString().replace('T',' ').replace('Z','000')
  // Only top-level keys from the closed schema become SQL identifiers.
  const fields = {...values,vendor_params:JSON.stringify(values.vendor_params),default_params:JSON.stringify(values.default_params),updated_at:now}
  const keys = Object.keys(fields)
  const args = Object.values(fields)
  let id = row?.id
  if (id) {
    db.prepare('UPDATE '+table+' SET '+keys.map(k=>k+'=?').join(',')+' WHERE id=? AND user_id=?').run(...args,id,owner)
  } else {
    id = db.prepare('INSERT INTO '+table+' ('+keys.join(',')+',user_id,created_at) VALUES ('+keys.map(()=>'?').join(',')+',?,?)')
      .run(...args,owner,now).lastInsertRowid
  }
  return {status:row?200:201,data:serialize(db.prepare('SELECT * FROM '+table+' WHERE id=? AND user_id=?').get(id,owner)!)}
}

function defaultConfig(db:DatabaseSync,owner:number) {
  const row = db.prepare('SELECT * FROM stt_user_config WHERE user_id=? ORDER BY updated_at DESC,id DESC LIMIT 1').get(owner)
  if (row) return {status:200,data:serialize(row)}
  const result = save(db,owner,'stt',initial)
  return result.status===201 ? {...result,status:200} : result
}

export function speechConfigs(db:DatabaseSync,owner:number,url:string,method:string,body:unknown) {
  const denied = {status:405,data:{detail:'请求方式无效'}}
  if (url===defaultPath) return method==='GET'?defaultConfig(db,owner):denied
  const brief = summary.exec(url)
  if (brief) return method==='GET'?list(db,owner,brief[1] as Kind,true):denied
  const [,name,id] = path.exec(url)!
  const kind = name as Kind
  if (!id && method==='GET') return list(db,owner,kind,false)
  if (!id) return method==='POST'?save(db,owner,kind,body):denied
  const row = db.prepare('SELECT * FROM '+kind+'_user_config WHERE user_id=? AND id=?').get(owner,id)
  if (!row) return {status:404,data:{detail:'语音配置不存在'}}
  if (method==='GET') return {status:200,data:serialize(row)}
  if (method==='DELETE') return remove(db,owner,kind,id)
  if (method==='PUT' || method==='PATCH') return save(db,owner,kind,body,row)
  return denied
}
