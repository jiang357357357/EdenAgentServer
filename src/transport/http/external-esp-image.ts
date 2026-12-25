import { VideoTransfer,type StartupVideo } from './external-esp-video.ts'
import { readFile,realpath,stat } from 'node:fs/promises'
import { resolve,sep } from 'node:path'
import { z } from 'zod'
import type { WebSocket } from 'ws'
import type { IdentityStore } from '../../modules/accounts/index.ts'
import type { Ticket } from '../../modules/external-devices/index.ts'
import { positive,stamp } from '../../modules/external-service/index.ts'

const input=z.object({image_type:z.enum(['user_avatar','character_avatar']),character_id:positive.optional(),
  width:positive.pipe(z.number().max(480)).default(240),height:positive.pipe(z.number().max(480)).default(240),
  x:z.number().int().min(0).max(480).default(0),y:z.number().int().min(0).max(480).default(0)})
type Header={width:number;height:number;x:number;y:number;image_type:string;character_id?:string}
type Output=(type:string,domain:string,action:string,data:unknown)=>void
async function rgb565(source:Buffer,header:Header) {
  const { default: sharp } = await import('sharp')
  const pixels=await sharp(source,{limitInputPixels:16000000}).rotate().resize(header.width,header.height)
    .flatten({background:'#ffffff'}).toColourspace('srgb').removeAlpha().raw().toBuffer()
  const result=Buffer.alloc(header.width*header.height*2)
  for (let i=0;i<pixels.length;i+=3) {
    const n=((pixels[i]!>>3)<<11)|((pixels[i+1]!>>2)<<5)|(pixels[i+2]!>>3)
    result.writeUInt16LE(n,(i/3)*2)
  }
  return result
}
export class DeviceImage {
  private pending:{bytes:Buffer;header:Header;valid:()=>boolean;until:number}|undefined
  private busy=false
  constructor(private store:IdentityStore,private t:Ticket,private ws:WebSocket,private send:Output) {}
  private device() {
    return this.store.transaction(db=>db.prepare(`SELECT d.owner_id,d.esp_startup_video_url,d.esp_capabilities FROM esp32_device d JOIN esp32_device_session s
      ON s.device_id=d.id WHERE d.id=? AND s.id=? AND s.connected=1 AND s.expires_at>?`).get(this.t.device,this.t.generation,stamp(Date.now())))
  }
  private transfer:VideoTransfer|undefined
  receive(action:string,data:unknown) {
    if (this.transfer) this.transfer.receive(action,data)
    else if (action==='ready') this.ready()
  }
  async video(decode:StartupVideo|undefined,data:unknown) {
    if (this.busy||this.pending&&this.pending.until>Date.now()) throw Error('传输中')
    const row=this.device()
    const source=row?.esp_startup_video_url
    if (!decode||!row?.owner_id||typeof source!=='string'||!/^https?:\/\//i.test(source)) throw Error('无开机视频')
    this.busy=true
    this.transfer=new VideoTransfer(this.ws,this.send,()=>{
      const current=this.device()
      return current?.owner_id===row.owner_id&&current?.esp_startup_video_url===source
    })
    try {return await this.transfer.run(decode,source,data)}
    finally {this.busy=false;this.transfer=undefined}
  }
  async claim(raw:unknown) {
    const caps=JSON.parse(String(this.device()?.esp_capabilities??'[]'))
    if (!caps.includes('display.rgb565')||caps.includes('display.claim.text')) return
    const v=z.object({claim_id:z.uuid(),display_code:z.string().regex(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/)}).parse(raw)
    const valid=()=>!this.device()?.owner_id&&this.store.transaction(db=>!!db.prepare(
      'SELECT 1 FROM esp32_device_claim WHERE id=? AND consumed=0 AND expires_at>?')
      .get(v.claim_id.replaceAll('-',''),stamp(Date.now())))
    const text=Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="240" height="240">
      <rect width="240" height="240" fill="#162233"/><g text-anchor="middle" fill="white">
      <text x="120" y="78" font-size="20">EDEN</text><text x="120" y="140" font-size="30">${v.display_code}</text></g></svg>`)
    await this.prepare(text,{width:240,height:240,x:0,y:0,image_type:'device_claim_code'},valid)
  }
  async request(data:unknown) {
    const v=input.parse(data),owner=this.device()?.owner_id
    if (!this.store.mediaRoot||!owner) throw Error('设备未绑定')
    const character=v.image_type==='character_avatar'
    const id=character?positive.parse(v.character_id):0
    const lookup=()=>this.store.transaction(db=>character
      ?db.prepare('SELECT avatar FROM characters_character WHERE id=? AND creator_id=?').get(id,owner)?.avatar
      :db.prepare('SELECT avatar_url FROM user_preferences_userpreference WHERE user_id=?').get(owner)?.avatar_url)
    const value=lookup()
    if (typeof value!=='string'||!value) throw Error('头像不存在')
    const root=await realpath(this.store.mediaRoot)
    const path=await realpath(resolve(root,value.replace(/^\/media\//,'')))
    if (!path.startsWith(root+sep)||!/\.(?:png|webp|jpe?g)$/i.test(path)||(await stat(path)).size>8388608) throw Error('无效头像')
    const {character_id,...header}=v
    await this.prepare(await readFile(path),character?{...header,character_id:String(character_id)}:header,
      ()=>this.device()?.owner_id===owner&&lookup()===value)
  }
  private async prepare(bytes:Buffer,header:Header,valid:()=>boolean) {
    if (this.busy||this.pending&&this.pending.until>Date.now()) throw Error('图片传输中')
    this.busy=true
    try {
      const encoded=await rgb565(bytes,header)
      if (this.ws.readyState!==1||!valid()) return
      this.pending={header,bytes:encoded,valid,until:Date.now()+5000}
      this.send('req','image','push.start',{...header,total_size:encoded.length,pixel_format:'rgb565'})
    } finally {this.busy=false}
  }
  ready() {
    const item=this.pending
    this.pending=undefined
    if (!item||item.until<Date.now()||!item.valid()) return
    for (let i=0;i<item.bytes.length;i+=4096)
      this.ws.send(Buffer.concat([Buffer.from('IMG'),item.bytes.subarray(i,i+4096)]))
    this.send('event','image','push.end',{...item.header,total_size:item.bytes.length})
  }
}
