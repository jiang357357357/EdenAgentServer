import { randomInt,randomUUID } from 'node:crypto'
import type { DatabaseSync,SQLOutputValue } from 'node:sqlite'
import { z } from 'zod'
import { positive,stamp } from '../external-service/index.ts'
import type { IdentityStore } from '../accounts/index.ts'

type Row=Record<string,SQLOutputValue>
type Ticket={device:number;generation:string;mac:string}
type Data=Record<string,unknown>
type Emit=(domain:string,action:string,data:unknown)=>void
type Scope={user_id:string;device_id:string;character_id:number;call_id:string;process_id:number}
export type DeviceAdapter={
  tasks:(input:unknown)=>Promise<unknown>
  dispatch:(input:unknown)=>Promise<unknown>
  media?:(context:Scope,domain:string,action:string,data:unknown,emit:Emit,binary:(bytes:Buffer)=>void,signal:AbortSignal)=>Promise<unknown>
}
export type DeviceFactory=(owner:number)=>DeviceAdapter|undefined
export function characters(db:DatabaseSync,device:Row,data:Data) {
  if ('world_id' in data) throw Error('无效参数')
  const page=positive.parse(data.page??1),page_size=Math.min(16,positive.parse(data.page_size??data.limit??8))
  const owner=device.owner_id??null
  const total=Number(db.prepare('SELECT count(*) n FROM characters_character WHERE creator_id=?').get(owner)!.n)
  const rows=db.prepare('SELECT id,name FROM characters_character WHERE creator_id=? ORDER BY (id=?) DESC,id LIMIT ? OFFSET ?')
    .all(owner,device.current_assistant_id??null,page_size,(page-1)*page_size)
  const total_pages=Math.max(1,Math.ceil(total/page_size))
  const characters=rows.map(r=>({id:String(r.id),character_id:String(r.id),name:r.name,online:true,
    selected:r.id===device.current_assistant_id,avatar_type:'character_avatar'}))
  return {characters,page,page_size,total,total_pages,has_previous:page>1,has_next:page<total_pages}
}
function owner(db:DatabaseSync,t:Ticket) {
  const device=db.prepare(`SELECT d.owner_id,d.current_assistant_id FROM esp32_device d JOIN esp32_device_session s
    ON s.device_id=d.id WHERE d.id=? AND s.id=? AND s.connected=1 AND s.expires_at>? AND d.owner_id IS NOT NULL`)
    .get(t.device,t.generation,stamp(Date.now()))
  if (!device) throw Error('设备未绑定')
  return Number(device.owner_id)
}
function reserve(db:DatabaseSync,t:Ticket,user:number,action:string,data:Data) {
  const time=stamp(Date.now())
  const invite=action==='start'?null:z.uuid().parse(data.invite_id).replaceAll('-','')
  const row=db.prepare(`SELECT i.character_id,c.arguments FROM esp32_call_invite i JOIN esp32_device_command c ON c.id=i.command_id
    WHERE i.device_id=? AND i.command_id=? AND i.owner_id=? AND i.status IN ('ringing','pending') AND i.expires_at>?`)
    .get(t.device,invite,user,time)
  if (invite&&!row) throw Error('邀请已失效')
  if (action==='decline') {
    db.prepare("UPDATE esp32_call_invite SET status='declined',ended_at=?,ended_reason='declined' WHERE command_id=?").run(time,invite)
    return
  }
  const id=positive.parse(row?.character_id??data.character_id)
  const character=db.prepare('SELECT name FROM characters_character WHERE creator_id=? AND id=?').get(user,id)
  if (!character||owner(db,t)!==user) throw Error('无权呼叫角色')
  const session=randomInt(1,2**47)
  db.prepare('DELETE FROM esp32_call_lease WHERE device_id=? AND deadline<=?').run(t.device,time)
  db.prepare(`INSERT INTO esp32_call_lease(device_id,generation,owner_id,call_id,invite_id,deadline,paused) VALUES(?,?,?,?,?,?,0)`)
    .run(t.device,t.generation,user,session,invite,stamp(Date.now()+60000))
  if (invite) db.prepare("UPDATE esp32_call_invite SET status='accepted',call_session_id=?,answered_at=? WHERE command_id=?")
    .run(session,time,invite)
  const scope:Scope={user_id:String(user),device_id:t.mac,character_id:id,process_id:session,call_id:randomUUID()}
  return {session,invite,scope,contact:{name:character.name,character_id:String(id)},opening:row?JSON.parse(String(row.arguments)).handoff?.suggested_opening:undefined}
}
type Call=NonNullable<ReturnType<typeof reserve>>&{adapter:DeviceAdapter;abort:AbortController;active:boolean;muted:boolean}
export class CallParking {
  readonly paused=new Map<number,{session:number;timer:NodeJS.Timeout;previous:DeviceCalls}>()
  private shutdown=false
  put(id:number,session:number,previous:DeviceCalls) {
    if (this.shutdown) return false
    this.cancel(id)
    const timer=setTimeout(()=>this.cancel(id),15000)
    timer.unref()
    this.paused.set(id,{session,previous,timer})
    return true
  }
  cancel(id:number) {
    const saved=this.paused.get(id)
    if (!saved) return
    clearTimeout(saved.timer)
    this.paused.delete(id)
    void saved.previous.close('resume_expired').catch(()=>{})
  }
  close() {
    this.shutdown=true
    for (const id of this.paused.keys()) this.cancel(id)
  }
}
export class DeviceCalls {
  private current:Call|undefined
  constructor(private store:IdentityStore,private t:Ticket,private factory:DeviceFactory|undefined,
    private emit:Emit,private binary:(bytes:Buffer)=>void,private parking:CallParking) {}
  disconnect() {
    const call=this.current
    if (call?.active&&this.valid(call)&&this.parking.put(this.t.device,call.session,this)) {
      this.store.transaction(db=>db.prepare('UPDATE esp32_call_lease SET deadline=?,paused=1 WHERE generation=? AND call_id=?')
        .run(stamp(Date.now()+15000),this.t.generation,call.session))
      call.abort.abort()
      return
    }
    void this.close().catch(()=>{})
  }
  private resume(user:number,data:Data) {
    const saved=this.parking.paused.get(this.t.device)
    const call=saved?.previous.current
    if (!saved||!call||this.current||call.session!==data.session_id||String(user)!==call.scope.user_id)
      return this.emit('call','ended',{reason:'resume_unavailable'})
    const change=this.store.transaction(db=>db.prepare(`UPDATE esp32_call_lease SET paused=0,deadline=?,generation=?
      WHERE device_id=? AND generation=? AND paused=1 AND call_id=? AND owner_id=? AND deadline>?`)
      .run(stamp(Date.now()+60000),this.t.generation,this.t.device,saved.previous.t.generation,call.session,user,stamp(Date.now())))
    if (!change.changes) return this.emit('call','ended',{reason:'resume_unavailable'})
    saved.previous.current=undefined
    this.parking.cancel(this.t.device)
    this.current={...call,muted:data.muted===true,abort:new AbortController()}
    this.emit('call','resumed',{session_id:call.session})
  }
  private valid(call:Call) {
    if (this.current!==call||call.abort.signal.aborted) return false
    return this.store.transaction(db=>!!db.prepare(`SELECT 1 FROM esp32_call_lease l JOIN esp32_device d ON d.id=l.device_id
      JOIN esp32_device_session s ON s.id=l.generation WHERE d.owner_id=l.owner_id AND l.generation=? AND l.call_id=?
      AND s.connected=1 AND s.expires_at>? AND l.deadline>?`).get(this.t.generation,call.session,stamp(Date.now()),stamp(Date.now())))
  }
  async close(reason='disconnected') {
    const call=this.current
    if (!call) return
    this.current=undefined
    call.abort.abort()
    this.store.transaction(db=>{
      db.prepare('DELETE FROM esp32_call_lease WHERE generation=? AND call_id=?').run(this.t.generation,call.session)
      db.prepare(`UPDATE esp32_call_invite SET status='ended',ended_at=?,ended_reason=?
        WHERE command_id=? AND call_session_id=? AND ended_at IS NULL`).run(stamp(Date.now()),reason,call.invite,call.session)
    })
    await call.adapter.dispatch({...call.scope,action:'close',request_id:'opening'})
  }
  private async open(action:string,data:Data,user:number,adapter?:DeviceAdapter) {
    if (!adapter&&action!=='decline') throw Error('通话未接入')
    const info=this.store.transaction(db=>reserve(db,this.t,user,action,data))
    if (!info) return {status:'declined'}
    const call={...info,active:false,muted:false,adapter:adapter!,abort:new AbortController()}
    this.current=call
    try {
      const result=await call.adapter.dispatch({...call.scope,action:'submit',request_id:'opening',suggested_opening:call.opening})
      if (!this.valid(call)) throw Error('通话已失效')
      if (call.invite) this.store.transaction(db=>db.prepare("UPDATE esp32_call_invite SET status='active' WHERE command_id=? AND status='accepted'").run(call.invite))
      void this.answer(call,result).catch(()=>this.close('failed')).catch(()=>{})
      return action==='accept'?{status:'accepted'}:{status:'dialing',contact:call.contact}
    } catch (error) {
      if (this.current===call) await this.close('failed')
      throw error
    }
  }
  private async answer(call:Call,initial:unknown) {
    let value=initial
    for (let i=0;i<90&&this.valid(call);i++) {
      const {status,text}=z.object({status:z.string(),text:z.string().optional()}).parse(value)
      if (status==='completed') {
        call.active=true
        if (text) this.emit('assistant','response',{text,content:text,turn_id:0})
        this.emit('call','active',{session_id:call.session,contact:call.contact})
        if (text&&call.adapter.media) void this.media('audio','opening',text).catch(()=>{})
        return
      }
      if (['failed','closed','missing'].includes(status)) break
      await new Promise(resolve=>setTimeout(resolve,500))
      if (!this.valid(call)) return
      value=await call.adapter.dispatch({...call.scope,action:'status',request_id:'opening'})
    }
    if (this.current===call) {await this.close('unanswered');this.emit('call','ended',{reason:'unanswered'})}
  }
  async request(domain:string,action:string,data:Data) {
    const user=this.store.transaction(db=>owner(db,this.t))
    const adapter=this.factory?.(user)
    if (domain==='task'&&adapter&&['list','allow','deny','stop'].includes(action)) {
      const result=await adapter.tasks({...data,user_id:String(user),device_id:this.t.mac,page:data.page??0,action})
      if (this.store.transaction(db=>owner(db,this.t))!==user) throw Error('设备已解绑')
      return result
    }
    if (domain==='call'&&action==='resume') return this.resume(user,data)
    if (domain==='call'&&['start','accept','decline'].includes(action)) return this.open(action,data,user,adapter)
    if (domain==='call'&&action==='hangup') {
      if (data.session_id&&String(data.session_id)!==String(this.current?.session)) throw Error('会话不匹配')
      await this.close('device_hangup')
      this.emit('call','ended',{reason:'device_hangup'})
      return {status:'ended'}
    }
    return this.media(domain,action,data)
  }
  async media(domain:string,action:string,data:unknown) {
    const call=this.current
    if (call&&domain==='call'&&action==='mute') {
      call.muted=z.boolean().parse((data as Data).muted)
      return {muted:call.muted}
    }
    if (!call?.active) throw Error('通话尚未接通')
    if (call?.muted&&domain==='audio'&&action==='binary') return
    if (!call?.adapter.media||!this.valid(call)) throw Error('媒体未接入')
    return call.adapter.media(call.scope,domain,action,data,(...args)=>{if (this.valid(call)) this.emit(...args)},
      bytes=>{if (this.valid(call)) this.binary(bytes)},call.abort.signal)
  }
}
