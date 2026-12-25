import { ok,error } from './ownership.ts'
import catalog from './action-catalog.json' with {type:'json'}

type Spec={description:string;mutating:boolean;available?:boolean;parameters:{properties?:object;required?:string[]}}
const specs=new Map<string,Spec>(Object.entries(catalog))
const groups=new Map([['全部',undefined],['查询',false],['操作',true]])
const pageSize=10

function detail(name:string,spec:Spec) {
  const required=new Set(spec.parameters.required)
  const fields=Object.entries(spec.parameters.properties??{}).map(([key,field])=>{
    const type=record(field).type
    return key+(typeof type==='string'?' '+type:'')+(required.has(key)?'（必填）':'')
  })
  return [name+' · '+spec.description,spec.available===false?'当前不可用':spec.mutating?'会修改 QQ 数据':'只读查询',
    fields.length?'参数为 '+fields.join('、'):'无需参数'].join('\n')
}

export function capabilityPage(args:string) {
  const spec=specs.get(args)
  if (spec) return ok(detail(args,spec))
  const match=/^(全部|查询|操作)?\s*(\d*)$/.exec(args)
  if (!match) return error('未找到该操作。请用 /QQ能力 查询 或 /QQ能力 操作 浏览。')
  const category=match[1]||'全部',kind=groups.get(category),page=Number(match[2]||1)
  const entries=[...specs].filter(([,s])=>s.available!==false&&(kind===undefined||kind===s.mutating))
  const pages=Math.max(1,Math.ceil(entries.length/pageSize))
  if (page<1||page>pages) return error('请输入 1 到 '+pages+' 之间的页码。')
  const lines=entries.slice((page-1)*pageSize,page*pageSize).map(([name,s])=>name+' · '+s.description)
  const next=page<pages?'下一页 /QQ能力 '+category+' '+(page+1):'已到最后一页'
  return ok(['QQ 能力 · '+category+' '+page+'/'+pages,...lines,next,'查看参数 /QQ能力 操作名'].join('\n'))
}

function record(value:unknown):Record<string,unknown> {
  return value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{}
}
function describe(value:unknown,depth=0):string {
  if (value==null) return ''
  if (typeof value==='boolean') return value?'是':'否'
  if (typeof value!=='object') return String(value).slice(0,500)
  if (depth>=4) return '…'
  if (Array.isArray(value)) return value.slice(0,15).map(v=>describe(v,depth+1)).join('\n')
  return Object.entries(value).filter(([k])=>!/(credential|token|secret|cookie|password|authorization|request_id|base64)/i.test(k))
    .slice(0,20).map(([k,v])=>k+'  '+describe(v,depth+1)).join('\n')
}
function eventText(result:Record<string,unknown>) {
  const items=Array.isArray(result.items)?result.items:[]
  if (!items.length) return '近期没有匹配的 QQ 事件。'
  return items.map(raw=>{
    const item=record(raw),event=record(item.event)
    const time=new Date(Number(item.received_at)*1000).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'})
    return time+'  '+String(event.notice_type??event.request_type??event.post_type??'事件')
  }).join('\n')
}
function automationText(result:Record<string,unknown>,write:boolean) {
  const rules=Array.isArray(result.rules)?result.rules:[]
  const lines=rules.slice(0,20).map(raw=>{
    const rule=record(raw)
    return (rule.enabled?'已开启':'已关闭')+' · '+String(rule.name)+' · '+String(rule.kind)+' · '+String(rule.target_id)
  })
  return [write?'自动化规则已更新。':'自动化规则共 '+rules.length+' 条。',...lines,
    ...(rules.length>20?['仅显示前 20 条，请在管理页核对完整规则。']:[]),
    '规则版本 '+String(result.rules_version)].join('\n')
}
export function toolText(name:string,args:string,raw:unknown) {
  if (name==='说说') return '说说已发布。'
  if (name==='QQ能力') return String(raw)
  const data=record(raw),result=record(data.result)
  if (name==='QQ事件') return eventText(result)
  if (name==='QQ自动化') return automationText(result,!!args)
  const text=describe(data.result)
  return [String(data.action)+' 执行成功。',text.length>3000?text.slice(0,3000)+'\n结果过长，仅显示部分内容。':text].join('\n').trim()
}
