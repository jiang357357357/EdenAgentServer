import type { StartupVideo } from './external-esp-video.ts'
import { randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { WebSocket } from 'ws'
import type { IdentityStore } from '../../modules/accounts/index.ts'
import { DeviceCalls,CallParking,type DeviceFactory,agentDevices, deviceRequest, DeviceSessions, frame, hardware, provision, type DeviceBus, type Ticket } from '../../modules/external-devices/index.ts'
import { DeviceImage } from './external-esp-image.ts'
import { failure } from '../../modules/external-service/index.ts'

type Send=(type:string,domain:string,action:string,data:unknown,id?:string,ack?:string,code?:number,msg?:string)=>void
function sender(ws:WebSocket):Send {
  let seq=0
  return (type,domain,action,data,id,ack,code=0,msg='ok')=>{
    if (ws.readyState===WebSocket.OPEN)
      ws.send(JSON.stringify({v:2,id:id??randomUUID().replaceAll('-',''),ts:Date.now(),seq:++seq,type,domain,action,
        data,ack_id:ack??null,code,msg}))
  }
}
type Peer={ws:WebSocket;send:Send;ticket:Ticket;calls:DeviceCalls;image:DeviceImage}
export const espRoute=/^\/ws\/esp32\/(?:login|device\/([^/]+))\/$/
export class EspGateway {
  readonly parking=new CallParking()
  readonly sessions:DeviceSessions
  readonly bus:DeviceBus
  private readonly peers=new Map<number,Peer>()
  private hashing=0
  constructor(private readonly store:IdentityStore,key:string,private readonly publicBase:string,private factory?:DeviceFactory,private video?:StartupVideo) {
    this.sessions=new DeviceSessions(store,key)
    this.bus={key,attempts:new Map(),active:id=>this.peers.get(id)?.ws.readyState===WebSocket.OPEN,
      send:(id,...args)=>{
        if (args[2]==='claim.required') void this.peers.get(id)?.calls.close('unclaimed').catch(()=>{})
        this.peers.get(id)?.send(...args)
        if (args[2]==='claim.required') void this.peers.get(id)?.image.claim(args[3]).catch(()=>{})
      },close:id=>this.peers.get(id)?.ws.close(4401)}
  }
  async http(token:string,method:string,url:URL,body:unknown) {
    const effects:Array<()=>void>=[]
    const staff=(db:import('node:sqlite').DatabaseSync,id:number)=>db.prepare('SELECT is_staff FROM users_user WHERE id=?').get(id)?.is_staff===1
    const rotate=url.pathname.endsWith('/rotate_secret/')
    const needs=method==='POST'&&(rotate||url.pathname==='/api/devices/esp32/devices/')
    let p:Awaited<ReturnType<typeof provision>>|undefined
    if (needs) {
      if (!this.store.authenticated(token,staff)) return failure(403,'需要管理员权限。')
      p=await provision(body,rotate)
    }
    const result=this.store.authenticated(token,(db,user,now)=>deviceRequest({db,user,now,method,url,body,
      bus:this.bus,staff:staff(db,user),after:effect=>effects.push(effect)},p))
    if (result) for (const effect of effects) effect()
    return result
  }
  accept(ws:WebSocket,req:IncomingMessage,url:URL) {
    if (req.headers.origin) return ws.close(4403)
    const address=espRoute.exec(url.pathname)?.[1]
    const send=sender(ws)
    if (!address) return this.login(ws,send)
    const token=req.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1]??url.searchParams.get('token')??''
    const ticket=this.sessions.connect(decodeURIComponent(address),token)
    if (!ticket) return ws.close(4401)
    this.bus.close(ticket.device)
    const calls=new DeviceCalls(this.store,ticket,this.factory,(d,a,v)=>send('event',d,a,v),b=>ws.send(b),this.parking)
    const peer={ws,send,ticket,calls,image:new DeviceImage(this.store,ticket,ws,send)}
    this.peers.set(ticket.device,peer)
    const timer=setInterval(()=>{
      try { if (!this.sessions.check(ticket)) ws.close(4401) }
      catch {ws.close(1011)}
    },3000)
    ws.once('close',()=>{
      clearInterval(timer)
      try {calls.disconnect()} catch {void calls.close().catch(()=>{})}
      if (this.peers.get(ticket.device)===peer) this.peers.delete(ticket.device)
      try {this.sessions.disconnect(ticket)} catch {console.warn('ESP32 会话关闭写入失败，将由租约过期回收')}
    })
    this.dispatch(peer)
    ws.on('message',(data,binary)=>{
      if (binary) return this.binary(peer,data)
      try {this.dispatch(peer,frame.parse(JSON.parse(data.toString())))}
      catch {ws.close(1008)}
    })
  }
  private binary(peer:Peer,data:unknown) {
    if (!Buffer.isBuffer(data)||data.length<4) return peer.ws.close(1003)
    const kind=data.subarray(0,3).toString()
    if (kind!=='MIC'&&kind!=='IMG') return peer.ws.close(1003)
    void peer.calls.media(kind==='MIC'?'audio':'image','binary',data.subarray(3)).catch(()=>peer.ws.close(1008))
  }
  private dispatch({ws,send,ticket,calls,image}:Peer,message?:ReturnType<typeof frame.parse>) {
    const result=this.sessions.receive(ticket,message)
    if (result.expired) return ws.close(4401)
    if (result.ready) send('event','conn','ready',result.ready)
    if (result.ack&&message) send('ack',message.domain,message.action,result.ack,undefined,message.id)
    if (result.claim) {
      send('event','auth','claim.required',result.claim)
      void image.claim(result.claim).catch(()=>{})
    }
    if (message?.domain==='image'&&message.action!=='request') return image.receive(message.action,message.data)
    if (message?.type==='event'&&message.domain==='audio'&&message.action==='play.completed') {
      void calls.media(message.domain,message.action,message.data).catch(()=>{})
      return
    }
    if (result.unsupported&&message) {
      const {domain,action,data,id}=message
      const task=this.request(image,calls,domain,action,data)
      void task.then(value=>{if (value!==undefined) send('ack',domain,action,value,undefined,id)})
        .catch(()=>send('err',domain,action,{},undefined,id,1201,'UNSUPPORTED_ACTION'))
    }
  }
  private request(image:DeviceImage,calls:DeviceCalls,domain:string,action:string,data:Parameters<DeviceCalls['request']>[2]) {
    if (domain==='video'&&action==='startup.request') return image.video(this.video,data)
    if (domain==='image'&&action==='request') return image.request(data).then(()=>({status:'accepted'}))
    return calls.request(domain,action,data)
  }
  private login(ws:WebSocket,send:Send) {
    const timer=setTimeout(()=>ws.close(4408),15000)
    ws.once('close',()=>clearTimeout(timer))
    ws.once('message',async(data,binary)=>{
      if (binary||this.hashing>=4) return ws.close(1013)
      this.hashing++
      try {
        const m=frame.parse(JSON.parse(data.toString()))
        if (m.domain!=='auth'||m.action!=='register'||m.type!=='req') return ws.close(1008)
        const auth=await this.sessions.login(m.data)
        if (!auth) return send('err','auth','register',{},undefined,m.id,1001,'AUTH_FAILED')
        if (auth.issued) this.bus.close(auth.device)
        const dest=new URL('/ws/esp32/device/'+auth.mac+'/',this.publicBase)
        dest.protocol=dest.protocol==='https:'?'wss:':'ws:'
        send('ack','auth','register',{device_id:auth.mac,device_secret:auth.issued,device_ws_url:dest.href,
          session_token:auth.token,expires_in:60,server_time:Math.floor(Date.now()/1000)},undefined,m.id)
      } catch {ws.close(1008)}
      finally {this.hashing--}
    })
  }
}
export const espPath=(path:string)=>hardware.test(path)||agentDevices.test(path)
