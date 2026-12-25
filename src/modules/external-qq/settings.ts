import { createHash } from 'node:crypto'
import { z } from 'zod'
import { stamp } from '../external-service/index.ts'
import { access } from './access.ts'
import { schedule,status } from './profile.ts'
import { conversation } from './history.ts'
import { error,find,number,ok,wrong,type Bot } from './ownership.ts'
import type { QqContext } from './types.ts'

const kinds=['poke_reply','welcome','friend_request','group_request','group_file_notice','group_agent','profile_sync'] as const
const text=z.string().trim().min(1).max(1000)
const options={
  poke_reply:z.object({mode:z.enum(['agent','static']).default('static'),message:text.optional()}).strict()
    .refine(v=>v.mode==='agent'?!v.message:!!v.message),
  welcome:z.object({message:text}).strict(),group_file_notice:z.object({message:text}).strict(),
  friend_request:z.object({comment_equals:z.string().max(500).optional()}).strict(),
  group_request:z.object({comment_equals:z.string().max(500).optional(),user_ids:z.array(number).min(1).max(200)}).strict(),
  group_agent:z.object({allow_actions:z.boolean().default(false)}).strict(),
  profile_sync:z.object({fields:z.array(z.enum(['nickname','signature','avatar'])).min(1).max(3).default(['nickname','signature'])}).strict()
}
const rule=z.object({name:z.string().trim().min(1).max(80),kind:z.enum(kinds),enabled:z.boolean().default(false),
  target_type:z.enum(['group','user','account']),target_id:z.string().regex(/^[1-9]\d{0,19}$/),
  options:z.record(z.string(),z.unknown()).default({}),cooldown_seconds:z.number().int().min(0).max(3600).default(60)}).strict()
type Rule=z.infer<typeof rule>
const version=z.string().regex(/^[a-f0-9]{64}$/)
function hash(data:unknown) {
  return createHash('sha256').update(JSON.stringify(data,(_,v)=>v&&typeof v==='object'&&!Array.isArray(v)
    ?Object.fromEntries(Object.keys(v).sort().map(key=>[key,v[key]])):v)).digest('hex')
}
function read(ctx:QqContext,id:number) {
  const rows=ctx.db.prepare(`SELECT name,kind,enabled,target_type,target_id,options,cooldown_seconds
    FROM qq_bot_automation_rule WHERE bot_id=? ORDER BY name`).all(id)
  const rules=rows.map(r=>rule.parse({...r,enabled:Boolean(r.enabled),options:JSON.parse(String(r.options))}))
  return {rules,rules_version:hash(rules),supported_kinds:[...kinds].sort(),defaults_enabled:false,
    profile_sync_status:status(ctx.bus,id),event_max_age_seconds:{notice:600,request:86400}}
}
function check(ctx:QqContext,bot:Bot,rules:Rule[]) {
  const unique=new Set<string>()
  for (const r of rules) {
    const expected=r.kind==='profile_sync'?'account':r.kind==='friend_request'?'user':'group'
    if (r.kind==='poke_reply'?r.target_type==='account':r.target_type!==expected) return error('目标类型不匹配')
    if (r.target_type==='account'&&r.target_id!==bot.bot_id) return error('账号不匹配')
    const keys=['name:'+r.name]
    if (r.kind==='group_agent'||r.kind==='profile_sync') keys.push(r.kind+':'+r.target_id)
    if (keys.some(key=>unique.has(key))) return error('规则名称或策略目标重复')
    keys.forEach(key=>unique.add(key))
    r.options=options[r.kind].parse(r.options)
    if (r.enabled&&r.target_type!=='account'&&!r.kind.endsWith('_request')&&
      !access(ctx.db,bot.id,r.target_type,r.target_id).approved) return error('目标未通过权限检查',403)
  }
}
function replace(ctx:QqContext,bot:Bot,rules:Rule[]) {
  const now=stamp(ctx.now)
  const existing=ctx.db.prepare('SELECT id,name FROM qq_bot_automation_rule WHERE bot_id=?').all(bot.id)
  for (const row of existing) if (!rules.some(r=>r.name===row.name)) {
    ctx.db.prepare('UPDATE qq_bot_event_delivery SET rule_id=NULL WHERE rule_id=?').run(row.id!)
    ctx.db.prepare('DELETE FROM qq_bot_automation_rule WHERE id=?').run(row.id!)
  }
  for (const r of rules) ctx.db.prepare(`INSERT INTO qq_bot_automation_rule
    (bot_id,name,kind,enabled,target_type,target_id,options,cooldown_seconds,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(bot_id,name) DO UPDATE SET kind=excluded.kind,enabled=excluded.enabled,target_type=excluded.target_type,
    target_id=excluded.target_id,options=excluded.options,cooldown_seconds=excluded.cooldown_seconds,updated_at=excluded.updated_at`)
    .run(bot.id,r.name,r.kind,Number(r.enabled),r.target_type,r.target_id,JSON.stringify(r.options),r.cooldown_seconds,now,now)
}
export function automation(ctx:QqContext,bot:Bot) {
  const state=read(ctx,bot.id)
  if (ctx.method==='GET') return ok(state)
  if (ctx.method!=='PUT') return wrong()
  const v=z.object({rules:z.array(rule).max(100),expected_version:version.optional()}).strict().parse(ctx.body)
  if (v.expected_version&&state.rules_version!==v.expected_version) return error('规则已变更，请重新读取',409)
  const invalid=check(ctx,bot,v.rules)
  if (invalid) return invalid
  replace(ctx,bot,v.rules)
  const profile=v.rules.filter(r=>r.kind==='profile_sync')
  if (hash(profile)!==hash(state.rules.filter(r=>r.kind==='profile_sync'))) schedule(ctx,bot)
  return ok(read(ctx,bot.id))
}
const target=z.object({scope:z.enum(['user','group']),target_qq:number})
const mode=z.enum(['restricted','full_access','takeover'])
function state(ctx:QqContext,bot:Bot,v:z.infer<typeof target>) {
  const {db}=ctx
  const group=v.scope==='group'
  const rules=read(ctx,bot.id)
  const acl=db.prepare('SELECT target_type,target_qq_number,effect,permission_level FROM qq_bot_access_rule WHERE bot_id=? ORDER BY id').all(bot.id)
  const admin=acl.find(r=>r.target_type==='user'&&r.permission_level==='super_admin'&&r.effect==='allow')
  const eligible=!!admin&&(group?access(db,bot.id,'group',v.target_qq).approved:admin.target_qq_number===v.target_qq)
  const session=db.prepare('SELECT reply_mode FROM qq_bot_chat_session WHERE bot_id=? AND qq_number=? AND is_group=?')
    .get(bot.id,v.target_qq,Number(group))
  const enabled=group?rules.rules.some(r=>r.kind==='group_agent'&&r.target_id===v.target_qq&&r.enabled):session?.reply_mode==='agent'
  const args={user_id:String(bot.owner_id),bot_qq:bot.bot_id,contact_qq:admin?.target_qq_number,...(group?{group_qq:v.target_qq}:{})}
  return {args,eligible,enabled,version:hash([bot.id,v,enabled,rules.rules_version,acl])}
}
function toggle(ctx:QqContext,bot:Bot,v:z.infer<typeof target>,enabled:boolean) {
  if (v.scope==='user') {
    const session=conversation(ctx.db,bot.id,v.target_qq,false)
    ctx.db.prepare('UPDATE qq_bot_chat_session SET reply_mode=?,updated_at=? WHERE id=?')
      .run(enabled?'agent':'normal',stamp(ctx.now),session.id!)
    return
  }
  const {rules}=read(ctx,bot.id)
  const old=rules.find(r=>r.kind==='group_agent'&&r.target_id===v.target_qq)
  if (old) old.enabled=enabled
  else if (enabled) rules.push(rule.parse({name:'group-agent-'+v.target_qq,kind:'group_agent',enabled,
    target_type:'group',target_id:v.target_qq,options:{allow_actions:false}}))
  const invalid=check(ctx,bot,rules)
  if (invalid) return invalid
  replace(ctx,bot,rules)
}
const enable=z.object({setting:z.literal('enabled'),value:z.literal(true),expected_version:version})
export function checkedSettings(ctx:QqContext,bot:Bot) {
  const request=enable.safeParse(ctx.body)
  if (ctx.method!=='PUT'||!request.success) return agentSettings(ctx,bot)
  const current=state(ctx,bot,target.parse(ctx.body))
  if (request.data.expected_version!==current.version) return error('设置已变更',409)
  if (!current.eligible) return error('当前会话无权启用智能体',403)
  const character=bot.assistant_id??bot.character_id
  if (!character) return error('请先在 QQBot 设置中绑定角色。')
  const {availability,commit}=ctx
  if (!availability||!commit) return error('暂时无法检查智能体，未修改模式。',503)
  return async()=>{
    const {user_id,bot_qq,contact_qq}=current.args
    const check=await availability({user_id,bot_qq,contact_qq,character_id:character}).catch(()=>null)
    const valid=z.object({available:z.boolean(),character_id:z.literal(String(character))}).safeParse(check)
    if (!valid.success) return error('无法确认角色和模型配置，未修改模式。',503)
    if (!valid.data.available) return error('绑定角色没有可用模型，请先配置模型。')
    return commit((db,user)=>{
      const latest=find(db,user,bot.id)
      if (!latest||latest.bot_id!==bot.bot_id||(latest.assistant_id??latest.character_id)!==character)
        return error('角色绑定已变更，请重新操作。',409)
      return agentSettings({...ctx,db,user,now:Date.now()},latest)
    })
  }
}

function agentSettings(ctx:QqContext,bot:Bot) {
  if (!['GET','PUT'].includes(ctx.method)) return wrong()
  const v=target.parse(ctx.method==='GET'?Object.fromEntries(ctx.url.searchParams):ctx.body)
  let current=state(ctx,bot,v)
  if (ctx.method==='PUT') {
    const input=target.extend({expected_version:version,setting:z.enum(['enabled','permission_mode']),
      value:z.union([z.boolean(),mode]),expected_mode:mode.optional()}).strict().parse(ctx.body)
    if (input.expected_version!==current.version) return error('设置已变更',409)
    if (!current.eligible&&input.value!==false) return error('当前会话无权启用智能体',403)
    if (input.setting==='permission_mode') {
      if (!ctx.permission) return error('智能体未接入',503)
      const result=ctx.permission({...current.args,mode:mode.parse(input.value),expected_mode:mode.parse(input.expected_mode)})
      if (z.object({mode}).safeParse(result).data?.mode!==input.value) return error('审批设置未确认',409)
    } else {
      if (input.value===true&&!ctx.permission) return error('智能体未接入',503)
      const invalid=toggle(ctx,bot,v,z.boolean().parse(input.value))
      if (invalid) return invalid
    }
    current=state(ctx,bot,v)
  }
  return describe(ctx,bot,v,current)
}
function describe(ctx:QqContext,bot:Bot,v:z.infer<typeof target>,current:ReturnType<typeof state>) {
  const permission=current.eligible&&ctx.permission?z.object({mode}).safeParse(ctx.permission(current.args)).data?.mode:null
  return ok({...v,protocol:'qq-agent-settings.v1',bot_id:bot.id,enabled:current.enabled,eligible:current.eligible,
    blocked_reason:current.eligible?'':'请检查超级管理员和群权限',permission_mode:permission??null,
    permission_error:current.eligible&&!permission?'未能读取审批设置':'',version:current.version})
}
