import { createHash, createHmac } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { WebSocket } from 'ws'
import { z } from 'zod'
import type { AccountRuntimes } from '../../bootstrap/account-runtimes.ts'
import { MobilePairings, withAccount, type IdentityStore } from '../../modules/accounts/index.ts'
import { activeMobileSession } from './mobile-sessions.ts'
import { failure,reply } from '../../modules/external-service/index.ts'

export const mobileVoicePath='/api/devices/mobile/directory/'
export const relayProof='/api/devices/mobile/relay-proof/'
export const relaySettings='/api/devices/mobile/relay-settings/'
export type RelayControl={status:()=>unknown;setEnabled:(enabled:boolean)=>Promise<void>|void;close:()=>void}
type Pair=NonNullable<ReturnType<typeof MobilePairings.resolve>>
type VoiceStream={audio:(chunk:Buffer)=>void;stop:()=>void;close:()=>void}
export type VoiceFactory=(pair:Pair,session:string,call:string|undefined,emit:(event:unknown)=>void,signal:AbortSignal)=>Promise<VoiceStream>

export function mobileVoiceAdapter(runtimes:AccountRuntimes,
  open:(userId:string,config:number,emit:(event:unknown)=>void,signal:AbortSignal)=>Promise<VoiceStream>):VoiceFactory {
  return async(pair,session,call,emit,signal)=>{
    const runtime=await runtimes.get(pair.account)
    return withAccount(pair.account,async()=>{
      signal.throwIfAborted()
      const {sessions,voiceCalls}=runtime.services
      if (!activeMobileSession(sessions.repository,session)) throw new Error('手机会话不可用')
      const config=voiceCalls.configuration(session,call,`mobile:${pair.pairing_id}`).stt_config
      if (!config) throw new Error('未配置语音识别')
      return open(pair.account.userId,config,emit,signal)
    })
  }
}
export function proof(secret:string,challenge:string|null) {
  if (!challenge||!/^[A-Za-z0-9_-]{43}$/.test(challenge)) return reply({error:'手机接入验证参数无效'},400)
  const key=createHash('sha256').update('eden.mobile-relay.proof.v1'+secret).digest()
  return reply({proof:createHmac('sha256',key).update(challenge).digest('hex')})
}
export function local(req:IncomingMessage) {
  return ['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress??'')
}
export async function settings(req:IncomingMessage,body:unknown,relay?:RelayControl) {
  if (!local(req)) return failure(403,'请在本机管理云端接入。')
  return relayControl(req.method,body,relay)
}

export async function relayControl(method:string|undefined,body:unknown,relay?:RelayControl) {
  if (method==='POST') {
    const {enabled}=z.object({enabled:z.boolean()}).parse(body)
    if (!relay&&enabled) return reply({error:'托管接入配置不可用'},409)
    try {await relay?.setEnabled(enabled)} catch {return reply({error:'托管接入配置不可用'},409)}
  } else if (method!=='GET') return failure(405,'请求方法不允许。')
  return reply(relay?.status()??{configured:false,enabled:false,phase:'disabled',message:'',origin:'',configuredOrigin:'',hostDeviceId:''})
}

function selection(url:URL) {
  const sessions=url.searchParams.getAll('agent_call'),calls=url.searchParams.getAll('call_id')
  if (url.searchParams.size>4||sessions.length!==1||calls.length>1) return
  if (!sessions[0]||sessions[0].length>128) return
  if (calls[0]!==undefined&&!z.string().uuid().safeParse(calls[0]).success) return
  return {session:sessions[0],call:calls[0]}
}

export class MobileVoiceGateway {
  private readonly devices=new Set<string>()
  constructor(private readonly store:IdentityStore,private readonly open?:VoiceFactory) {}
  accept(ws:WebSocket,req:IncomingMessage,url:URL) {
    const header=req.headers.authorization??''
    const pair=MobilePairings.resolve(this.store,header)
    const selected=selection(url)
    if (req.headers.origin||!pair||!selected) return ws.close(4401)
    if (!this.open) return ws.close(1013)
    const id=pair.pairing_id
    if (this.devices.has(id)||this.devices.size>=16) return ws.close(4429)
    this.devices.add(id)
    const controller=new AbortController()
    const valid=()=>{
      try {return MobilePairings.resolve(this.store,header)?.pairing_id===id}
      catch {return false}
    }
    const watch=setInterval(()=>{if(!valid()) ws.close(4401)},15000)
    const max=setTimeout(()=>ws.close(1000),180000)
    const emit=(event:unknown)=>{
      if (!valid()) return ws.close(4401)
      if (ws.readyState===WebSocket.OPEN) ws.send(JSON.stringify(event))
    }
    // AgentVoiceInput on Android waits for this before sending the start command.
    emit({type:'connection',status:'connected'})
    let stream:VoiceStream|undefined,requested=false,stopped=false,total=0
    ws.once('close',()=>{
      clearInterval(watch);clearTimeout(max);this.devices.delete(id)
      controller.abort();stream?.close()
    })
    function packet(data:unknown) {
      if (!stream||!Buffer.isBuffer(data)) return ws.close(1008)
      total+=data.length
      if (!data.length||data.length%2||data.length>16384||total>3840000) return ws.close(1009)
      return stream.audio(data)
    }
    ws.on('message',async(data,binary)=>{
      try {
        if (!valid()) return ws.close(4401)
        if (stopped) return ws.close(1008)
        if (binary) return packet(data)
        const raw=data.toString()
        const command=raw.length<512?JSON.parse(raw)?.command:null
        if (command==='stop'&&stream) {stopped=true;return stream.stop()}
        if (command!=='start'||requested) return ws.close(1008)
        requested=true
        const result=await this.open!(pair,selected.session,selected.call,emit,controller.signal)
        if (controller.signal.aborted||!valid()) {result.close();return ws.close(4401)}
        stream=result
      } catch {ws.close(1008)}
    })
  }
}
