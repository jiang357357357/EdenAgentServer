import type { IncomingMessage } from 'node:http'
import type { WebSocket } from 'ws'
import { z } from 'zod'
import type { IdentityStore } from '../../modules/accounts/index.ts'
import { connect,register,authorize,sync,mapping,allowed,agentMode,progress,turn,Uploads,control,ingest,resume,type Bot } from '../../modules/external-qq/index.ts'
import { stamp } from '../../modules/external-service/index.ts'
import { DeliveryBus,type Active } from './external-qq-bus.ts'
import { QqHttp,type QqOptions } from './external-qq-http.ts'

export const qqRoute=/^\/ws\/qq_devices\/(?:login|bot\/(\d{5,11}))\/$/
const frame=z.object({command:z.string(),subCommand:z.string().optional(),data:z.record(z.string(),z.unknown()).default({})})
const parse=(raw:unknown)=>frame.parse(JSON.parse(String(raw)))
const send=(ws:WebSocket,data:unknown)=>{if (ws.readyState===1) ws.send(JSON.stringify(data))}
const authCommands=['napcatActionBot','qzonePublishBot','napcatEvent','napcatEventResume','qqCommand']
const receipts=['napcatActionBot','qzonePublishBot','sendMessageBot','historyBot']
export class QqGateway extends DeliveryBus {
  readonly http:QqHttp
  private activeAuth=0
  private files=new WeakMap<Active,Uploads>()
  private workers=new Set<number>()
  constructor(store:IdentityStore,private options:QqOptions,private base:string) {
    super(store)
    this.http=new QqHttp(store,options,this)
  }
  accept(ws:WebSocket,req:IncomingMessage,url:URL) {
    if (req.headers.origin||this.activeAuth>=8) return ws.close(4403)
    const bot=qqRoute.exec(url.pathname)?.[1]
    const timer=setTimeout(()=>ws.close(4408),15000)
    ws.once('close',()=>clearTimeout(timer))
    if (!bot) return ws.once('message',raw=>void this.login(ws,raw))
    const device=String(req.headers['x-mon-device-id']??''),secret=String(req.headers['x-mon-device-credential']??'')
    this.activeAuth++
    void connect(this.store.transaction.bind(this.store),bot,device,secret,()=>ws.readyState===1)
      .then(session=>{
        clearTimeout(timer)
        this.drop(session.id)
        this.listen({...session,ws},secret)
      }).catch(()=>ws.close(4401)).finally(()=>this.activeAuth--)
  }
  private async login(ws:WebSocket,raw:unknown) {
    if (this.activeAuth>=8) return ws.close(4429)
    this.activeAuth++
    try {
      const msg=parse(raw)
      if (msg.command!=='QQBot'||msg.subCommand!=='register') throw Error()
      const result=await register(this.store.transaction.bind(this.store),msg.data,this.base,()=>ws.readyState===1)
      if (result.data.device_credential&&this.live.get(result.id)?.device===result.device) this.drop(result.id)
      send(ws,{command:'register',subCommand:'success',data:result.data})
      ws.close(1000)
    } catch {
      send(ws,{command:'register',subCommand:'error',data:{message:'配对码或凭据无效'}})
      ws.close(4401)
    } finally {this.activeAuth--}
  }
  private listen(active:Active,secret:string) {
    const {ws,id}=active
    this.files.set(active,new Uploads())
    this.live.set(id,active)
    let last=Date.now(),pending=0
    const timer=setInterval(()=>{
      try {
        if (Date.now()-last>120000||!this.store.transaction(active.current)) ws.close(4401)
        else if (ws.readyState===1) ws.ping()
      } catch {ws.close(1011)}
    },30000)
    ws.on('pong',()=>{last=Date.now()})
    ws.once('close',()=>{clearInterval(timer);this.release(active)})
    ws.on('message',raw=>{
      last=Date.now()
      if (pending>=16) return ws.close(4429)
      pending++
      void this.receive(active,secret,raw).catch(()=>ws.close(1011)).finally(()=>pending--)
    })
    send(ws,{command:'connection',subCommand:'confirm',data:active.data})
  }
  private async receive(active:Active,secret:string,raw:unknown) {
    let msg:z.infer<typeof frame>|undefined
    try {
      msg=parse(raw)
      const {command,data}=msg
      if (authCommands.includes(command)&&(data.device_id!==active.device||data.device_credential!==secret)) throw Error()
      const bot=this.store.transaction(active.current)
      if (!bot) return active.ws.close(4401)
      if (receipts.includes(command)) {
        this.resolve(active.id,command,msg.subCommand==='success'?data:{...data,status:'failed'})
        return
      }
      const mode=command==='chat'&&this.store.transaction(db=>agentMode(db,bot,data))
      const valid=()=>active.ws.readyState===1&&this.store.transaction(db=>!!active.current(db)&&allowed(db,bot,data)&&agentMode(db,bot,data)===mode)
      const output=this.route(active,bot,command,data,valid)
      if (output) send(active.ws,typeof output==='function'?await output():output)
    } catch {
      if (msg?.command==='qqCommand') {
        send(active.ws,{command:'qqCommand',subCommand:'error',data:{request_id:msg.data.request_id,
          status:'failed',content:'命令参数无效或会话未获准，请检查权限或发送 /帮助 查看用法。'}})
        return
      }
      send(active.ws,{command:msg?.command==='chat'?'error':msg?.command??'error',subCommand:'error',
        data:{request_id:msg?.data.request_id,store_request_id:msg?.data.store_request_id,status:'failed',message:'请求无效或会话未获准'}})
    }
  }
  private async wake(active:Active,bot:Bot,data:Record<string,unknown>,current:()=>boolean) {
    const valid=()=>current()&&this.store.transaction(db=>!!active.current(db)&&allowed(db,bot,data)&&agentMode(db,bot,data))
    if (!valid()) throw Error('未授权唤醒')
    const response=this.route(active,bot,'chat',data,valid)
    if (typeof response!=='function') throw Error('会话不可用')
    const reply=await response()
    return valid()?z.object({data:z.object({content:z.string()})}).parse(reply).data.content:''
  }
  private route(active:Active,bot:Bot,command:string,data:Record<string,unknown>,valid:()=>boolean) {
    const tx=this.store.transaction.bind(this.store)
    if (command==='napcatEvent'||command==='napcatEventResume') {
      const ack=command==='napcatEvent'?tx(db=>ingest(db,bot,data)):undefined
      if (!this.workers.has(bot.id)) {
        this.workers.add(bot.id)
        void resume(tx,bot,this,(data,current)=>this.wake(active,bot,data,current)).catch(()=>active.ws.close(1011)).finally(()=>this.workers.delete(bot.id))
      }
      return ack
    }
    if (command==='fileUpload') return this.files.get(active)!.receive(data)
    if (command==='qqCommand') {
      const channel=this.options.qqBridge?.(bot.owner_id)
      return tx(db=>control({db,user:bot.owner_id,body:data,url:new URL(this.base),method:'POST',now:Date.now(),
        availability:channel?.availability?.bind(channel),
        commit:work=>tx(currentDb=>{
          if (active.ws.readyState!==1||!active.current(currentDb)) throw Error('设备连接已失效')
          return work(currentDb,bot.owner_id)
        }),
        bus:this,base:this.base,mediaRoot:this.store.mediaRoot,after:()=>{throw Error()},permission:channel?.permissionMode.bind(channel)},bot,channel))
    }
    if (command==='ping') return {command:'pong',data:{status:'alive'}}
    if (command==='keywordsHost') return {command:'keywordsBot',subCommand:'success',data:{keywords:JSON.parse(String(bot.keywords))}}
    return tx(db=>{
      if (command==='bot_info') return sync(db,bot.id,data)
      if (command==='bot_status') {
        db.prepare('UPDATE qq_bot SET status=?,last_seen=? WHERE id=?').run(data.online===true?'online':'offline',stamp(Date.now()),bot.id)
        return
      }
      if (command==='mappingHost') return {command:'mappingBot',subCommand:'success',data:mapping(db,bot.id)}
      if (command==='accessCheck') return {command,subCommand:'success',data:{request_id:data.request_id,...authorize(db,bot.id,data)}}
      return turn(db,bot,command,data,this.options.qqBridge,valid,this.files.get(active)!,progress(this.store,bot,this,valid),this.options.qqNormal,this.store.mediaRoot)
    })
  }
  close() {
    // 4409 permanently retires a displaced BotCore. A server restart must allow reconnect.
    for (const id of this.live.keys()) this.drop(id,1012)
  }
}
