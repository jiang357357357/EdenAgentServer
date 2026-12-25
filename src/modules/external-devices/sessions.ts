import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import type { IdentityStore } from '../accounts/index.ts'
import { stamp } from '../external-service/index.ts'
import { characters } from './calls.ts'
import { acknowledge } from './commands.ts'
import { insertDevice } from './registry.ts'
import { claimCode, compact, detach, digest, mac, protect, revoke, secret, uuid, validMac, verify } from './security.ts'

const login=z.object({device_id:z.string().trim().regex(validMac).transform(mac),device_secret:z.string().max(256).optional()})
const info=z.object({esp_device_name:z.string().trim().min(1).max(100).optional(),
  esp_model:z.enum(['s3','p4']).optional(),esp_firmware_version:z.string().max(64).optional(),
  esp_protocol_version:z.number().int().min(1).max(32767).optional(),
  esp_capabilities:z.array(z.string().max(128)).max(128).optional()})
export const frame=z.object({v:z.literal(2),type:z.enum(['req','ack','err','event']),id:z.string().min(1).max(128),
  domain:z.string().max(64),action:z.string().max(64),data:z.record(z.string(),z.unknown()).default({}),
  code:z.number().int().default(0),msg:z.string().default(''),ack_id:z.string().max(128).nullish()})
type Frame=z.infer<typeof frame>
export type Ticket={device:number;generation:string;mac:string}
export class DeviceSessions {
  constructor(private readonly store:IdentityStore,private readonly key:string) {}
  async login(data:unknown) {
    const v=login.parse(data)
    const query='SELECT id,owner_id,esp_auth_secret_hash FROM esp32_device WHERE esp_device_id=?'
    const old=this.store.transaction(db=>db.prepare(query).get(v.device_id))
    const issued=v.device_secret?undefined:secret()
    if (issued && old?.owner_id) return
    if (v.device_secret&&(!old||v.device_secret.length<16||!await verify(v.device_secret,String(old.esp_auth_secret_hash)))) return
    const hash=issued?await protect(issued):undefined
    return this.store.transaction(db=>{
      const current=db.prepare(query).get(v.device_id)
      if (current?.id!==old?.id||current?.owner_id!==old?.owner_id||current?.esp_auth_secret_hash!==old?.esp_auth_secret_hash) return
      const now=Date.now(),time=stamp(now)
      const device=current?Number(current.id):insertDevice(db,{esp_device_id:v.device_id,esp_device_name:'ESP32_'+v.device_id.slice(0,8)},hash!,time)
      if (hash&&current) {
        revoke(db,device,time)
        db.prepare('UPDATE esp32_device SET esp_auth_secret_hash=? WHERE id=?').run(hash,device)
      }
      const token=randomBytes(48).toString('base64url')
      db.prepare(`INSERT INTO esp32_device_session(id,device_id,token_digest,expires_at,last_seen,connected,connection_id,created_at)
        VALUES(?,?,?,?,?,0,'',?)`).run(compact(),device,digest(this.key,token),stamp(now+60000),time,time)
      return {device,issued,token,mac:v.device_id}
    })
  }
  connect(address:string,token:string):Ticket|undefined {
    if (!validMac.test(address)||!token) return
    return this.store.transaction(db=>{
      const now=Date.now(),time=stamp(now)
      const row=db.prepare(`SELECT s.id,s.device_id FROM esp32_device_session s JOIN esp32_device d ON d.id=s.device_id
        WHERE d.esp_device_id=? AND s.token_digest=? AND s.connected=0 AND s.ended_at IS NULL AND s.expires_at>?`)
        .get(mac(address),digest(this.key,token),time)
      if (!row) return
      const device=Number(row.device_id),generation=String(row.id)
      db.prepare('UPDATE esp32_device_session SET connected=0,ended_at=? WHERE device_id=? AND ended_at IS NULL AND id<>?').run(time,device,generation)
      db.prepare('UPDATE esp32_device_session SET connected=1,connection_id=?,last_seen=?,expires_at=? WHERE id=?')
        .run(generation,time,stamp(now+60000),generation)
      db.prepare("UPDATE esp32_device SET esp_status='online',esp_last_seen=?,updated_at=? WHERE id=?").run(time,time,device)
      return {device,generation,mac:mac(address)}
    })
  }
  disconnect(ticket:Ticket) {
    this.store.transaction(db=>{
      const time=stamp(Date.now())
      const result=db.prepare('UPDATE esp32_device_session SET connected=0,ended_at=? WHERE id=? AND connected=1')
        .run(time,ticket.generation)
      if (result.changes) db.prepare("UPDATE esp32_device SET esp_status='offline',updated_at=? WHERE id=?").run(time,ticket.device)
    })
  }
  check(ticket:Ticket) {
    return this.store.transaction(db=>!!db.prepare('SELECT 1 FROM esp32_device_session WHERE id=? AND connected=1 AND expires_at>?')
      .get(ticket.generation,stamp(Date.now())))
  }
  receive(ticket:Ticket,message?:Frame):{ready?:unknown;ack?:unknown;claim?:unknown;unsupported?:boolean;expired?:boolean} {
    return this.store.transaction(db=>{
      const now=Date.now(), time=stamp(now), device=ticket.device
      const row=db.prepare(`SELECT d.* FROM esp32_device_session s JOIN esp32_device d ON d.id=s.device_id
        WHERE s.id=? AND s.connected=1 AND s.expires_at>?`).get(ticket.generation,time)
      if (!row) return {expired:true}
      if (!message) return {ready:{device_id:ticket.mac,heartbeat_interval_ms:15000,protocol_version:2,
        connection_generation:uuid(ticket.generation),resume_window_ms:15000},claim:row.owner_id?undefined:claimCode(db,this.key,device,now)}
      return this.process(db,ticket,row,message,now)
    })
  }
  private process(db:import('node:sqlite').DatabaseSync,ticket:Ticket,row:Record<string,import('node:sqlite').SQLOutputValue>,message:Frame,now:number) {
      const time=stamp(now),device=ticket.device
      const {type,domain,action,data,ack_id}=message
      if (type==='ack'||type==='err') {
        if (ack_id) acknowledge(db,device,ack_id,type==='ack',data,message.code,message.msg)
        return {}
      }
      if (type!=='req') return {}
      if (domain==='conn'&&action==='ping') {
        db.prepare('UPDATE esp32_device_session SET last_seen=?,expires_at=? WHERE id=?').run(time,stamp(now+60000),ticket.generation)
        db.prepare('UPDATE esp32_device SET esp_last_seen=? WHERE id=?').run(time,device)
        db.prepare('UPDATE esp32_call_lease SET deadline=? WHERE generation=?').run(stamp(now+60000),ticket.generation)
        return {ack:{server_time:now}}
      }
      if (domain==='conn'&&action==='hello') return {ack:{status:'connected',device_id:ticket.mac}}
      if (domain==='auth'&&action==='claim.start') {
        detach(db,device,time)
        return {ack:{status:'unclaimed'},claim:claimCode(db,this.key,device,now)}
      }
      return this.deviceInfo(db,row,message,time,device)
  }
  private deviceInfo(db:import('node:sqlite').DatabaseSync,row:Record<string,import('node:sqlite').SQLOutputValue>,message:Frame,time:string,device:number) {
      const {domain,action,data}=message
      if (domain==='character'&&action==='list') return {ack:characters(db,row,data)}
      if (domain==='device'&&action==='info') {
        const v=info.parse(data)
        db.prepare(`UPDATE esp32_device SET esp_device_name=?,esp_model=?,esp_firmware_version=?,esp_protocol_version=?,
          esp_capabilities=?,updated_at=? WHERE id=?`).run(v.esp_device_name??row.esp_device_name!,v.esp_model??row.esp_model!,
          v.esp_firmware_version??row.esp_firmware_version!,v.esp_protocol_version??row.esp_protocol_version!,
          JSON.stringify(v.esp_capabilities)??row.esp_capabilities!,time,device)
        return {ack:{status:'updated'}}
      }
      return {unsupported:true}
  }
}
