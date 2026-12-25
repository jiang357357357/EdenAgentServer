import catalog from './provider-catalog.json' with { type: 'json' }
import type { DatabaseSync } from 'node:sqlite'

type Kind = keyof typeof catalog.services
type Form = {fields:number[];card_config:unknown}
type Field = {name:string;param_target?:string;param_value_map?:Record<string,unknown>}
type Template = {defaults?:{vendor?:string};vendor?:string}
const route = /^\/api\/core\/(vendors|instance-templates|form-configs)\/(ai|tts|stt)\/(?:\?[^#\\\r\n]*)?$/
const aggregate = /^\/api\/core\/(templates|all-form-configs|services|summary|health\/ai)\/(?:\?[^#\\\r\n]*)?$/
export const metadataPath = (path:string)=>route.test(path) || aggregate.test(path)
export const aiVendors = catalog.services.ai.vendors

function formConfig(kind:Kind,action:string,vendor:string,model:string) {
  const forms:Record<string,Form> = catalog.services[kind].forms
  const index = (Object.hasOwn(forms,vendor+':'+action) ? vendor : 'unknown')+':'+action
  const variant = /pro|reasoner|thinking|mimo|o1|o3|o4/i.test(model) && forms[index+':reasoner']
  const form = variant || forms[index]!
  const fields:Field[] = form.fields.map(id=>{
    const field = catalog.fields[id]!
    return vendor && field.name==='vendor' ? {...field,default_value:vendor} : field
  })
  return {service_type:kind,action,fields,card_config:form.card_config}
}

export function modelParams(vendor:string,model:string) {
  return formConfig('ai','edit',vendor,model).fields.filter(field=>field.param_target==='default_params')
}

export function providerMetadata(path:string,db:DatabaseSync,owner:number) {
  const query = new URL(path,'http://localhost').searchParams
  const group = aggregate.exec(path)
  if (group) return combined(group[1]!,query,db,owner)
  const [,operation,kind] = route.exec(path)!
  const vendor = query.get('vendor')?.toLowerCase() ?? ''
  const service = catalog.services[kind as Kind]
  const base = {success:true,service_type:kind}
  if (operation==='vendors') return {...base,vendors:service.vendors}
  if (operation==='instance-templates') {
    const all:Template[] = service.templates
    const templates = all.filter(t=>!vendor || (t.defaults?.vendor || t.vendor)===vendor)
    return {...base,vendor:vendor||null,templates,count:templates.length}
  }
  const action = query.get('action')==='edit' ? 'edit' : 'create'
  return {success:true,data:formConfig(kind as Kind,action,vendor,query.get('model') ?? '')}
}

function combined(group:string,query:URLSearchParams,db:DatabaseSync,owner:number) {
  if (group==='health/ai') return aiStatus(db,owner,query.get('config_id'))
  if (group==='services') return {success:true,services:catalog.summary}
  if (group==='summary') {
    const user = db.prepare('SELECT username FROM users_user WHERE id=?').get(owner)!.username
    const user_configs = db.prepare('SELECT (SELECT COUNT(*) FROM ai_ai_entity WHERE user_id=?) AS ai_entities,'+
      '(SELECT COUNT(*) FROM tts_user_config WHERE user_id=?) AS tts_configs,'+
      '(SELECT COUNT(*) FROM stt_user_config WHERE user_id=?) AS stt_configs').get(owner,owner,owner)
    return {success:true,data:{user,services:catalog.summary,user_configs}}
  }
  const kinds:Kind[] = ['ai','tts','stt']
  if (group==='templates') {
    const templates = kinds.flatMap<Template>(kind=>catalog.services[kind].templates)
    return {success:true,templates,count:templates.length}
  }
  const action = query.get('action')==='edit'?'edit':'create'
  const configs = Object.fromEntries(kinds.map(kind=>[kind,formConfig(kind,action,'','')]))
  return {success:true,action,configs,count:kinds.length}
}

function aiStatus(db:DatabaseSync,owner:number,id:string|null) {
  const sql = 'SELECT ai_name,ai_model,status FROM ai_ai_entity WHERE user_id=? AND '
  const row = id ? db.prepare(sql+'id=?').get(owner,id)
    : db.prepare(sql+"status='active' ORDER BY last_activity DESC LIMIT 1").get(owner)
  const common = {success:true,service_type:'ai'}
  if (!row) return {...common,healthy:false,message:'未找到活跃的AI配置'}
  const labels = new Map(Object.entries({active:'活跃',paused:'暂停',completed:'已完成',error:'错误'}))
  return {...common,healthy:row.status==='active',ai_name:row.ai_name,ai_model:row.ai_model,
    message:'AI实体状态: '+(labels.get(String(row.status)) ?? row.status)}
}
