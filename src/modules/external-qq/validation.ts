import { isIP } from 'node:net'
import { Ajv } from 'ajv'

type Constraints={parameters:object;one_of_fields?:string[];any_of_fields?:string[];exclusive_field_groups?:string[][]}
export function publicUrl(raw:string) {
  if (!/^https?:\/\//i.test(raw)||/[\s\\]/.test(raw)||!URL.canParse(raw)) return false
  const url=new URL(raw)
  const host=url.hostname.toLowerCase().replace(/\.$/,'')
  return !url.username&&!url.password&&host.includes('.')&&!isIP(host)&&!host.startsWith('[')&&!/(^|\.)(local|localhost)$/.test(host)
}
function binary(raw:string,kind:string) {
  const value=Buffer.from(raw,'base64')
  if (!value.length||value.length>(kind==='image'?1:10)*1048576||value.toString('base64')!==raw) return false
  const start=value.toString('latin1',0,12)
  if (kind==='audio') return /^(?:RIFF[\s\S]{4}WAVE|ID3|OggS|fLaC)/.test(start)||value[0]===255&&(value[1]!&224)===224
  return /^(?:\x89PNG\r\n\x1a\n|\xff\xd8\xff|RIFF[\s\S]{4}WEBP)/.test(start)||kind==='sticker'&&/^GIF8[79]a/.test(start)
}
const validator=new Ajv({strict:false,ownProperties:true,useDefaults:true,formats:{
  http_url:publicUrl,message_id:/^-?\d{1,20}$/,id:/^(?!0+$)\d{1,20}$/,nonnegative_id:/^\d{1,20}$/,
  opaque_id:/^[^\r\n\0]+$/,plain_text:(s:string)=>!/^\s*[{[<]|\[CQ:|(?:file|base64):\/\/|[a-z]:[/\\]/i.test(s),
  filename:(s:string)=>!/[/\\:*?"<>|\x00-\x1f]|[. ]$|^\.expires$|^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s),
  inline_audio:(s:string)=>binary(s,'audio'),inline_image:(s:string)=>binary(s,'image'),
  inline_sticker_image:(s:string)=>binary(s,'sticker'),message_segments:true,forward_nodes:true,staged_files:true
}})
function check(value:unknown):boolean {
  if (typeof value==='number') return Number.isSafeInteger(value)
  if (typeof value==='string') return !value.includes('\0')
  if (value&&typeof value==='object') return Object.values(value).every(check)
  return true
}
export function validate(spec:Constraints,action:string,params:Record<string,unknown>) {
  if (!validator.compile(spec.parameters)(params)||!check(params)) return false
  const count=(fields:string[])=>fields.filter(k=>Object.hasOwn(params,k)).length
  if (spec.one_of_fields&&count(spec.one_of_fields)!==1) return false
  if (spec.any_of_fields&&!count(spec.any_of_fields)) return false
  if (spec.exclusive_field_groups?.some(g=>count(g)!==1)) return false
  if (action==='send_qzone_msg'&&!zone(params)) return false
  if (action==='get_forward_msg'&&params.id!==undefined) {params.message_id=params.id;delete params.id}
  return identifiers(spec,params)
}
function identifiers(spec:Constraints,params:Record<string,unknown>) {
  const {properties}=spec.parameters as {properties:Record<string,{format?:string}>}
  for (const [key,value] of Object.entries(params)) {
    if (typeof value==='number'&&properties[key]?.format?.endsWith('id')) params[key]=String(value)
    if (properties[key]?.format==='id'&&Number(value)<=0) return false
  }
  return true
}
function zone(params:Record<string,unknown>) {
  if (!String(params.content??'').trim()&&!(Array.isArray(params.images)&&params.images.length)) return false
  return [16,128].includes(Number(params.ugc_right))?Array.isArray(params.target_uins)&&params.target_uins.length>0:!('target_uins' in params)
}
