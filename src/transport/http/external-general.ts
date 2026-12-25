import type { IncomingMessage } from 'node:http'
import type { WebSocket } from 'ws'
import { z } from 'zod'
import type { IdentityStore } from '../../modules/accounts/index.ts'

export const generalRoute=/^\/ws\/(?!(?:esp32|qq_devices|stt)\/)([\w.-]+)\/([\w.-]+)\/([\w.-]+)\/?$/
export type GeneralDispatch=(event:{module:string;route:string;direction:'default';id:string;user:number;message:Record<string,unknown>},
  emit:(message:unknown)=>void,signal:AbortSignal)=>Promise<void>
const envelope=z.object({type:z.string().min(1).max(128)}).passthrough()
export class GeneralGateway {
  private readonly peers=new Map<string,WebSocket>()
  constructor(private readonly store:IdentityStore,private readonly dispatch?:GeneralDispatch) {}
  accept(ws:WebSocket,req:IncomingMessage,url:URL) {
    const [,module,route,id]=generalRoute.exec(url.pathname)! as unknown as [string,string,string,string]
    const token=/^Token ([a-f0-9]{40}|[a-f0-9]{64})$/.exec(req.headers.authorization??'')?.[1]
    const owner=()=>{
      try {
        return this.store.transaction(db=>{
          const rows=db.prepare('SELECT id FROM users_user WHERE ws_session_id=? LIMIT 2').all(id)
          return rows.length===1?Number(rows[0]!.id):undefined
        })
      } catch {return undefined}
    }
    const user=owner()
    if (!user||req.headers.origin||id.length>100) return ws.close(4401)
    const valid=()=>owner()===user&&(!req.headers.authorization||!!token&&this.store.authenticated(token,(_,n)=>n===user))
    if (!valid()) return ws.close(4401)
    const key=JSON.stringify([module,route,user])
    this.peers.get(key)?.close(4001)
    this.peers.set(key,ws)
    const control=new AbortController()
    const check=setInterval(()=>{
      try {if (!valid()) ws.close(4401)} catch {ws.close(1011)}
    },15000)
    ws.once('close',()=>{
      clearInterval(check);control.abort()
      if (this.peers.get(key)===ws) this.peers.delete(key)
    })
    const emit=(msg:unknown)=>{
      if (this.peers.get(key)===ws&&ws.readyState===1&&valid()) ws.send(JSON.stringify(msg))
    }
    ws.on('message',async(data,binary)=>{
      try {
        if (binary||!valid()||this.peers.get(key)!==ws) return ws.close(4401)
        const message=envelope.parse(JSON.parse(data.toString()))
        if (message.type==='heartbeat'&&message.payload==='ping') return emit({type:'heartbeat',payload:'pong'})
        if (!this.dispatch) return emit({type:'error',payload:{message:'业务路由未接入'}})
        await this.dispatch({module,route,id,user,direction:'default',message},emit,control.signal)
      } catch {ws.close(1008)}
    })
  }
}
