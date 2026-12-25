import { z } from 'zod'
import type { DatabaseSync,SQLOutputValue } from 'node:sqlite'
import type { IdentityStore } from '../accounts/index.ts'
import { stamp,reply,failure,present } from '../external-service/index.ts'
import { smtp,type MailDelivery } from './smtp.ts'

export const mailPath=/^\/api\/agent\/external-email\/(my|secret|test|send|status)\/$/
const address=z.string().trim().email().max(254)
const secret=z.object({password:z.string().max(8192)})
const config=secret.extend({provider:z.literal('smtp'),enabled:z.boolean(),
  smtp_host:z.string().trim().min(1).max(160).regex(/^[\w.:-]+$/),smtp_port:z.number().int().min(1).max(65535),
  smtp_security:z.enum(['ssl','starttls','plain']),username:address.or(z.literal('')),default_to:address.or(z.literal(''))}).partial()
const message=z.object({
  subject:z.string().trim().min(1).max(4096).regex(/^[^\r\n]+$/),content:z.string().trim().min(1),
  html:z.string().default(''),request_id:z.string().trim().max(192).optional(),
  to:z.preprocess(v=>typeof v==='string'?v.split(/[,;]/).map(s=>s.trim()).filter(Boolean):v,z.array(address).max(100)).optional()
})
type Row=Record<string,SQLOutputValue>
function account(db:DatabaseSync,id:number,now:number) {
  const time=stamp(now)
  db.prepare(`INSERT INTO Agent_external_email_account(enabled,provider,smtp_host,smtp_port,smtp_security,
    username,default_to,password,last_status,last_error,created_at,updated_at,user_id)
    VALUES(0,'smtp','smtp.2925.com',465,'ssl','','','','','',?,?,?) ON CONFLICT(user_id) DO NOTHING`).run(time,time,id)
  return db.prepare('SELECT * FROM Agent_external_email_account WHERE user_id=?').get(id)!
}
function view(row:Row,status=false) {
  const {user_id,password,...data}=present(row)
  data.enabled=Boolean(data.enabled)
  data.password_set=Boolean(password)
  if (status) {
    data.ready=Boolean(data.enabled&&data.username&&data.default_to&&data.password_set&&data.smtp_host&&data.smtp_port)
    for (const key of ['id','created_at','updated_at']) delete data[key]
    for (const key of ['username','default_to']) {
      const v=String(data[key])
      data[key]=v?v.split('@')[0]!.slice(0,2)+'***@'+v.split('@')[1]:''
    }
  }
  return data
}
function edit(db:DatabaseSync,id:number,now:number,input:unknown,isSecret:boolean) {
  const changes=(isSecret?secret:config).parse(input)
  account(db,id,now)
  const fields=Object.keys(changes).map(key=>key+'=?')
  fields.push('updated_at=?')
  db.prepare('UPDATE Agent_external_email_account SET '+fields.join(',')+' WHERE user_id=?')
    .run(...Object.values(changes).map(v=>typeof v==='boolean'?Number(v):String(v)),stamp(now),id)
  return reply(view(account(db,id,now)))
}
function record(store:IdentityStore,row:Row,test:boolean,status:string,error:string) {
  const time=stamp(Date.now())
  store.transaction(db=>db.prepare(`UPDATE Agent_external_email_account SET last_status=?,last_error=?,
    ${test?'last_test_at':'last_send_at'}=?,updated_at=? WHERE id=? AND user_id=?`).run(status,error,time,time,row.id!,row.user_id!))
}
async function deliver(store:IdentityStore,row:Row,body:unknown,test:boolean,send:MailDelivery) {
  const input=z.object({}).passthrough().parse(body)
  if (test) {
    input.subject||='MonAgent 外部邮件测试'
    input.content||='这是一封来自 MonAgent 的外部邮件测试。'
  }
  const m=message.parse(input)
  const invalid=(error:string)=>reply({error,status:view(row,true)},400)
  if (!row.enabled||!row.password||!row.username) return invalid('请启用并配置外部邮件账号。')
  const to=m.to?.length?m.to:[String(row.default_to)]
  if (!to[0]) return invalid('缺少收件邮箱。')
  const username=address.parse(row.username)
  const security=z.enum(['ssl','starttls','plain']).parse(row.smtp_security)
  const host=String(row.smtp_host),port=Number(row.smtp_port)
  let rejected
  try {
    rejected=await send({...m,host,port,security,username,password:String(row.password),to:to.map(v=>address.parse(v))})
  } catch {
    record(store,row,test,'failed','SMTP 投递未确认')
    return reply({error:'SMTP 投递结果未知，请勿自动重发。'},502)
  }
  const sent=!Object.keys(rejected).length
  record(store,row,test,sent?'succeeded':'partial_failed',sent?'':'部分收件人被拒绝')
  return reply({sent,from:username,to,rejected,provider:'smtp',smtp_host:host,smtp_port:port,request_id:m.request_id})
}
export async function mailRequest(store:IdentityStore,token:string,method:string,path:string,body:unknown,send:MailDelivery=smtp,expectedUser?:string) {
  const action=mailPath.exec(path)![1]
  const denied=failure(401,'登录已失效。')
  if ((action==='my'&&['PATCH','PUT'].includes(method))||(action==='secret'&&method==='POST'))
    return store.authenticated(token,(db,id,now)=>edit(db,id,now,body,action==='secret'))??denied
  const row=store.authenticated(token,(db,id,now)=>{
    if (expectedUser !== undefined && String(id) !== expectedUser) throw new Error('邮件账号不匹配')
    return account(db,id,now)
  })
  if (!row) return denied
  if (method==='GET'&&(action==='my'||action==='status')) return reply(view(row,action==='status'))
  if (method==='POST'&&(action==='send'||action==='test')) return deliver(store,row,body,action==='test',send)
  return failure(405,'请求方法不允许。')
}
