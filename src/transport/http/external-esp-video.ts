import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import type { WebSocket } from 'ws'

const dimension=z.number().int().min(1).max(480).default(240)
const offset=z.number().int().min(0).max(480).default(0)
const input=z.object({width:dimension,height:dimension,x:offset,y:offset,fps:z.number().positive().max(30).default(10),
  max_frames:z.number().int().min(1).max(3000).nullish()})
type Params=z.infer<typeof input>
export type StartupVideo=(source:string,params:Params,signal:AbortSignal)=>Promise<{total:number;frames:AsyncIterable<Buffer>}>
type Output=(type:string,domain:string,action:string,data:unknown)=>void
export class VideoTransfer {
  private pending?: (action:string,data:unknown)=>void
  constructor(private ws:WebSocket,private send:Output,private valid:()=>boolean) {}
  receive(action:string,data:unknown) {this.pending?.(action,data)}
  private async handshake(action:string,data:unknown,event:string,status:string,signal:AbortSignal,index?:number) {
    signal.throwIfAborted()
    const limit=AbortSignal.any([signal,AbortSignal.timeout(event==='ready'?2000:3000)])
    await new Promise<void>((resolve,reject)=>{
      const abort=()=>reject(Error('设备未确认'))
      limit.addEventListener('abort',abort,{once:true})
      this.pending=(name,value)=>{
        const result=z.object({status:z.literal(status),frame_index:z.number().optional()}).safeParse(value)
        if (name!==event||!result.success||index!==undefined&&result.data.frame_index!==index) return
        limit.removeEventListener('abort',abort)
        resolve()
      }
      this.send('req','image',action,data)
    })
    delete this.pending
    if (!this.valid()) throw Error('设备归属已变')
  }
  async run(decode:StartupVideo,source:string,data:unknown) {
    const params=input.parse(data)
    const controller=new AbortController()
    const stop=()=>controller.abort()
    this.ws.once('close',stop)
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(300000)])
    try {
      const {frames,total}=await decode(source,params,signal)
      const total_frames=z.number().int().min(1).max(params.max_frames??3000).parse(total)
      if (!this.valid()) throw Error('设备归属已变')
      const {width,height,x,y,fps}=params
      await this.handshake('enter_animation',{width,height,x,y,fps,total_frames},'screen_switched','switched',signal)
      let count=0
      for await (const bytes of frames) {
        const start=Date.now()
        if (bytes.length!==width*height*2) throw Error('视频帧大小无效')
        await this.frame(bytes,count++,signal)
        if (count===total_frames) break
        await delay(Math.max(1,1000/fps-(Date.now()-start)),undefined,{signal})
      }
      this.send('req','image','animation_complete',{total_frames:count})
      if (count!==total_frames) throw Error('视频帧不完整')
      return {status:'accepted'}
    } finally {stop();this.ws.off('close',stop)}
  }
  private async frame(bytes:Buffer,frame_index:number,signal:AbortSignal) {
    await this.handshake('ready_to_send',{frame_index,frame_size:bytes.length},'ready','ready',signal)
    for (let i=0;i<bytes.length;i+=32768) {
      this.ws.send(Buffer.concat([Buffer.from('IMG'),bytes.subarray(i,i+32768)]))
      await delay(1,undefined,{signal})
    }
    await this.handshake('frame_complete',{frame_index},'display_refreshed','refreshed',signal,frame_index)
  }
}
