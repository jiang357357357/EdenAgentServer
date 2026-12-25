import type { Bot } from './ownership.ts'
import { renderHelp,type Section } from './help-card.ts'

export function capabilityFor(name:string,args:string) {
  if (name==='语音') return args?'admin':'chat'
  return ['帮助','角色','记忆','取消'].includes(name)?'chat':'super_admin'
}

type Entry=Section['entries'][number]

const entry=(name:string,description:string,...usage:string[]):Entry=>({name,description,usage})

export function help(topic:string,group:boolean,allowed:(level:string)=>boolean,cancel:boolean,approval:boolean) {
  const permissions=new Map([['chat',true],['admin',allowed('admin')],['super_admin',allowed('super_admin')]])
  const voice=permissions.get(capabilityFor('语音','开启'))
  const sections:Section[]=[
    {title:'日常对话',entries:[
      entry('角色','查看当前角色的介绍','/角色','也可以发送 /设定'),
      entry('语音',voice?'查看或切换语音回复':'查看语音回复是否开启','/语音',...(voice?['/语音 开启','/语音 关闭']:[])),
      ...(group?[entry('记忆','查看最近的群聊摘要','/记忆','最多显示最近 10 段群记忆。')]:[]),
      ...(group&&cancel?[entry('取消','取消排队中的群消息','引用要取消的消息，发送 /取消。')]:[]),
    ]},
    {title:'智能体管理',entries:[
      entry('状态','查看当前会话的设置','/状态'),
      entry('模式','切换普通聊天和智能体','/模式 查看','/模式 普通','/模式 智能体'),
      entry('权限','查看或调整操作权限','/权限 查看','/权限 受限审批','/权限 命令审批','/权限 完全访问'),
      ...(approval?[entry('审批','回复待审批的请求','引用待审批消息，回复「同意」或「拒绝」。','也可以引用后发送 /审批 同意 或 /审批 拒绝。')]:[]),
    ]},
    {title:'QQ 工具',entries:group?[]:[
      entry('说说','发布 QQ 空间动态','/说说 今天的晚霞很好看','默认好友可见。可在正文前加 --公开、--好友 或 --仅自己。','/说说 --仅自己 记下今天的灵感'),
      entry('QQ能力','查询可用操作和参数','/QQ能力','/QQ能力 查询 2','/QQ能力 操作','/QQ能力 get_login_info'),
      entry('QQ操作','按名称执行 QQ 操作','/QQ操作 get_login_info','需要参数时，在操作名后加空格和 JSON 对象。','先用 /QQ能力 查询参数。'),
      entry('QQ事件','查看近期事件','/QQ事件','在命令后加空格和事件类型，可按类型筛选。'),
      entry('QQ自动化','查看或更新自动化规则','/QQ自动化','更新时附上包含 expected_version 和 rules 的 JSON 对象。请先核对版本，更新会替换全部规则。'),
    ]},
  ].map(section=>({...section,entries:section.entries.filter(e=>permissions.get(capabilityFor(e.name,'')))}))
    .filter(section=>section.entries.length)
  return guide(topic,group,sections)
}
function guide(topic:string,group:boolean,sections:Section[]) {
  const advanced=topic.toUpperCase()==='QQ'
  const visible=advanced?sections.filter(s=>s.title==='QQ 工具'):sections
  const text=(content:string)=>({content,images:async()=>({})})
  if (!visible.length) return text('当前会话没有这项命令。发送 /帮助 查看可用命令。')
  if (topic&&!advanced&&topic!=='帮助') {
    const item=visible.flatMap(s=>s.entries).find(e=>e.name===topic)
    return text(item?['/'+item.name+' · '+item.description,'',...item.usage].join('\n'):
      '当前会话没有这项命令。发送 /帮助 查看可用命令。')
  }
  const hint=advanced?'发送 /帮助 QQ操作 查看用法':'发送 /帮助 语音 查看用法'+(sections.some(s=>s.title==='QQ 工具')?'，或 /帮助 QQ 查看工具':'')
  const title=advanced?'QQ 工具':'命令指南'
  const content=[...visible.map(s=>['【'+s.title+'】',...s.entries.map(e=>'/'+e.name+'  '+e.description)].join('\n')),hint].join('\n\n')
  return {content,images:async(bot:Bot,root?:string)=>{
    try {
      const image=await renderHelp(bot,root,title,group,visible,hint)
      return image.length<=2_000_000?{images_base64:[image]}:{}
    } catch { return {} }
  }}
}
