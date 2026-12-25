import type { WebSocket } from 'ws'
import { QQ_FILE_TRANSFER_TIMEOUT_MS } from '@eden/api'
import { stamp } from '../../modules/external-service/index.ts'
import type { IdentityStore } from '../../modules/accounts/index.ts'
import type { QqBus,connect } from '../../modules/external-qq/index.ts'
type Dict=Record<string,unknown>
export type Active=Awaited<ReturnType<typeof connect>>&{ws:WebSocket}
export class DeliveryBus implements QqBus {
  readonly live=new Map<number,Active>()
  private pending=new Map<string,(data:Dict)=>void>()
  private used=new Map<string,number>()
  constructor(readonly store:IdentityStore) {}
  online(id:number) {return this.live.get(id)?.ws.readyState===1}
  push(id:number,message:unknown) {
    const ws=this.live.get(id)?.ws
    if (ws?.readyState!==1) return false
    ws.send(JSON.stringify(message))
    return true
  }
  release(active:Active) {
    if (this.live.get(active.id)!==active) return
    this.live.delete(active.id)
    for (const [key,done] of this.pending) if (key.startsWith(active.id+'/')) done({})
    try {
      this.store.transaction(db=>db.prepare("UPDATE qq_bot SET status='offline',active_ws_channel='' WHERE id=? AND active_ws_channel=?")
        .run(active.id,active.channel))
    } catch {console.warn('QQ 连接已关闭，离线标记写入失败')}
  }
  drop(id:number,code:4409|1012=4409) {
    const active=this.live.get(id)
    if (!active) return
    this.release(active)
    active.ws.close(code)
  }
  resolve(id:number,ack:string,data:Dict) {
    const {device_id,device_credential,...safe}=data
    this.pending.get([id,ack,data.request_id].join('/'))?.(safe)
  }
  private finishAction(id:number,key:string,data:Dict) {
    const status=data.status==='success'?'success':data.status==='failed'?'failed':'unknown'
    try {
      this.store.transaction(db=>db.prepare("UPDATE qq_bot_event SET handling=?,updated_at=? WHERE bot_id=? AND action_request_id=? AND handling='processing'")
        .run(status,stamp(Date.now()),id,key))
    } catch { /* A pending request is never automatically retried. */ }
  }
  private authorized(active:Active,validate?:()=>boolean) {
    return !!this.store.transaction(active.current)&&(!validate||validate())
  }
  async request(id:number,ack:string,request:string,messages:unknown[],validate?:()=>boolean):Promise<Dict> {
    const key=[id,ack,request].join('/')
    const active=this.live.get(id)
    for (const [name,end] of this.used) if (end<Date.now()) this.used.delete(name)
    if (!active||this.used.has(key)||this.used.size>=8192||this.pending.size>=64) return {}
    this.used.set(key,Date.now()+600000)
    return new Promise(resolve=>{
      const done=(data:Dict)=>{
        this.pending.delete(key)
        clearTimeout(timer)
        if (ack==='napcatActionBot') this.finishAction(id,request,data)
        resolve(data)
      }
      const timer=setTimeout(()=>done({}),messages.length>1?QQ_FILE_TRANSFER_TIMEOUT_MS:30000)
      this.pending.set(key,done)
      const send=(i:number)=>{
        if (!this.pending.has(key)||i===messages.length) return
        if (active.ws.readyState!==1||this.live.get(id)!==active) return done({})
        try {
          if ((i===0||i===messages.length-1)&&!this.authorized(active,validate)) return done({})
          active.ws.send(JSON.stringify(messages[i]),err=>err?done({}):send(i+1))} catch {done({})}
      }
      send(0)
    })
  }
}
