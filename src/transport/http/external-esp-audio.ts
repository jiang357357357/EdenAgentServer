import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import type { IdentityStore } from '../../modules/accounts/index.ts'
import type { DeviceAdapter } from '../../modules/external-devices/index.ts'
import { recognitionProfile } from '../../modules/mon/index.ts'
import { transcribeWav } from '../../modules/voice/index.ts'

type Media=NonNullable<DeviceAdapter['media']>
type Scope=Parameters<Media>[0]
type Emit=Parameters<Media>[4]
type Context={scope:Scope;emit:Emit;binary:(data:Buffer)=>void;signal:AbortSignal}
export type Speech=(scope:Scope,text:string,signal:AbortSignal)=>Promise<Buffer|null>
function wave(pcm:Buffer) {
  const h=Buffer.alloc(44)
  h.write('RIFF');h.writeUInt32LE(36+pcm.length,4);h.write('WAVEfmt ',8);h.writeUInt32LE(16,16)
  h.writeUInt16LE(1,20);h.writeUInt16LE(1,22);h.writeUInt32LE(16000,24);h.writeUInt32LE(32000,28)
  h.writeUInt16LE(2,32);h.writeUInt16LE(16,34);h.write('data',36);h.writeUInt32LE(pcm.length,40)
  return Buffer.concat([h,pcm])
}
export function recording(store:IdentityStore) {
  return async(scope:Scope,bytes:Buffer,signal:AbortSignal)=>{
    const user=Number(scope.user_id)
    const {config}=store.readOnly(db=>{
      const row=db.prepare('SELECT stt_config_id FROM characters_character WHERE creator_id=? AND id=?').get(user,scope.character_id)
      if (!row) throw Error('绑定角色已失效')
      return recognitionProfile(db,user,row.stt_config_id?Number(row.stt_config_id):undefined)
    })
    const result=await transcribeWav(config,wave(bytes),signal)
    if (!result.success||!result.text.trim()) throw Error('没有识别到语音')
    return result.text.trim()
  }
}
function validatePlayback(pcm:Buffer) {
  if (!pcm.length||pcm.length%2||pcm.length>16*1024*1024) throw Error('播放数据无效')
}
class AudioCall {
  private chunks:Buffer[]|undefined
  private length=0
  private generation=0
  private playback=0
  private confirmation:AbortController|undefined
  private pending=0
  private request=''
  constructor(private ctx:Context,private dispatch:DeviceAdapter['dispatch'],
    private recognize:ReturnType<typeof recording>,private speech?:Speech) {}
  receive(domain:string,action:string,raw:unknown) {
    if (domain==='call'&&action==='interrupt') return this.cancel()
    if (domain!=='audio') throw Error('不支持该媒体类型')
    if (action==='binary') return this.add(raw)
    if (action==='play.completed') return this.confirm(raw)
    if (action==='opening') return this.play(z.string().parse(raw),this.generation)
    if (action==='record.start'&&!this.chunks&&!this.request&&!this.pending) {
      this.chunks=[];this.length=0
      return {status:'recording'}
    }
    if (action==='record.stop'&&this.chunks&&this.length) {
      const bytes=Buffer.concat(this.chunks)
      this.chunks=undefined
      const id=this.request=randomUUID()
      void this.run(bytes,id,++this.generation).catch(()=>{
        if (this.request===id&&!this.ctx.signal.aborted) this.ctx.emit('assistant','state',{state:'error'})
      }).finally(()=>{if (this.request===id) this.request=''})
      return {status:'stopped'}
    }
    throw Error('录音状态无效')
  }
  private confirm(raw:unknown) {
    if (!this.confirmation||this.pending!==z.object({playback_id:z.number().positive()}).parse(raw).playback_id) return
    this.pending=0
    this.request=''
    this.confirmation.abort()
    this.confirmation=undefined
  }
  private add(raw:unknown) {
    if (!this.chunks||!Buffer.isBuffer(raw)||raw.length%2||this.length+raw.length>8*1024*1024||this.chunks.length>=8192)
      throw Error('无效录音数据')
    this.chunks.push(raw)
    this.length+=raw.length
  }
  private async cancel() {
    const request_id=this.request
    this.request='';this.chunks=undefined;this.generation++
    if (this.pending) this.ctx.emit('audio','play.abort',{playback_id:this.pending})
    this.pending=0
    this.confirmation?.abort()
    if (request_id) await this.dispatch({...this.ctx.scope,request_id,action:'cancel'})
    return {status:'interrupted'}
  }
  private async run(bytes:Buffer,request_id:string,serial:number) {
    const {scope,emit,signal}=this.ctx
    const text=await this.recognize(scope,bytes,signal)
    if (signal.aborted||serial!==this.generation) return
    const query={...scope,request_id}
    let response=await this.dispatch({...query,action:'submit',text})
    for (let n=0;n<240&&serial===this.generation&&!signal.aborted;n++) {
      const state=z.object({status:z.string(),text:z.string().optional()}).parse(response)
      if (state.status==='completed'&&state.text) {
        emit('assistant','response',{text:state.text,content:state.text})
        return this.play(state.text,serial)
      }
      if (['failed','closed','missing','canceled'].includes(state.status)) break
      await delay(500,undefined,{signal})
      if (serial!==this.generation) return
      response=await this.dispatch({...query,action:'status'})
    }
    throw Error('通话未完成')
  }
  private async play(text:string,serial:number) {
    if (!this.speech) return
    const {scope,signal,binary,emit}=this.ctx
    const pcm=await this.speech(scope,text,signal)
    if (pcm===null) return
    if (signal.aborted||serial!==this.generation) return
    validatePlayback(pcm)
    this.confirmation=undefined
    const playback_id=this.pending=++this.playback
    const header={playback_id,file_size:pcm.length,chunk_count:Math.ceil(pcm.length/4096)}
    emit('audio','play.start',{...header,encoding:'pcm_s16le',sample_rate:32000,channels:1,bits_per_sample:16})
    for (let i=0;i<pcm.length;i+=4096) {
      if (signal.aborted||serial!==this.generation) return
      binary(Buffer.concat([Buffer.from('MIC'),pcm.subarray(i,i+4096)]))
      if (i+4096<pcm.length) await delay(64,undefined,{signal})
    }
    const confirmation=this.confirmation=new AbortController()
    const wait={signal:AbortSignal.any([signal,confirmation.signal]),ref:false}
    emit('audio','play.end',header)
    await delay(2000+Math.ceil(pcm.length/64),undefined,wait).catch(()=>{})
    if (signal.aborted||this.pending!==playback_id) return
    emit('audio','play.check',{playback_id})
    await delay(2000,undefined,wait).catch(()=>{})
    if (!signal.aborted&&this.pending===playback_id) {this.pending=0;emit('audio','play.abort',{playback_id})}
  }
}
export function audioAdapter(dispatch:DeviceAdapter['dispatch'],recognize:ReturnType<typeof recording>,speech?:Speech):Media {
  const calls=new WeakMap<AbortSignal,AudioCall>()
  return async(scope,domain,action,data,emit,binary,signal)=>{
    signal.throwIfAborted()
    let call=calls.get(signal)
    if (!call) {
      call=new AudioCall({scope,emit,binary,signal},dispatch,recognize,speech)
      calls.set(signal,call)
    }
    return call.receive(domain,action,data)
  }
}
