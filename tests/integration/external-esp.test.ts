import assert from 'node:assert/strict'
import { once } from 'node:events'
import { join } from 'node:path'
import sharp from 'sharp'
import test from 'node:test'
import { WebSocket } from 'ws'
import { MonClient } from '@eden/integrations'
import { fixture } from './external-fixture.ts'
import { deviceRoutes } from '../../src/transport/rpc/device.routes.ts'
import { accountKey, withAccount } from '../../src/modules/accounts/index.ts'

function socket(url:string) {
  const ws=new WebSocket(url)
  const frames:string[]=[]
  ws.on('message',(data,binary)=>frames.push(binary?JSON.stringify({header:data.toString().slice(0,3),size:Buffer.byteLength(data as Buffer)}):data.toString()))
  async function read() {
    if (!frames.length) await once(ws,'message',{signal:AbortSignal.timeout(3000)})
    return JSON.parse(frames.shift()!)
  }
  function send(domain:string,action:string,data:unknown={},more:object={}) {
    ws.send(JSON.stringify({v:2,id:'one',domain,action,type:'req',data,...more}))
  }
  return {ws,read,send}
}
const path='/api/devices/esp32/devices/'
const agent='/api/agent/devices/esp32/'
test('device registration, one-time ticket, claim, command delivery, rotation and ownership',{timeout:15000},async t=>{
  const f=await fixture(t,{startupVideo:async source=>{
    assert.equal(source,'https://fixture.invalid/video')
    return {total:1,frames:(async function*(){yield Buffer.alloc(128)})()}
  },device:owner=>owner!==1?undefined:{
    tasks:async raw=>raw,dispatch:async()=>({status:'completed',text:'mock answer'})}})
  const login=socket(f.source.replace('http:','ws:')+'/ws/esp32/login/')
  await once(login.ws,'open')
  login.send('auth','register',{device_id:'aabbccddeeff'})
  const info=(await login.read()).data
  login.ws.close()
  assert.ok(info.device_secret)
  const url=info.device_ws_url+'?token='+info.session_token
  let device=socket(url)
  assert.equal((await device.read()).action,'ready')
  const code=(await device.read()).data.display_code
  const other=socket(url)
  assert.equal((await once(other.ws,'close'))[0],4401)
  const response=await f.call(path+'claim/',{code})
  assert.equal(response.status,200)
  assert.equal(response.data.owner,1)
  assert.equal(response.data.esp_auth_secret_hash,undefined)
  assert.equal((await device.read()).action,'claim.completed')
  assert.equal((await f.call(path+'claim/',{code},f.bob)).status,400)
  const detail=path+response.data.id+'/'
  assert.equal((await f.call(detail,undefined,f.bob)).status,404)
  device.send('character','list')
  assert.deepEqual((await device.read()).data.characters.map((c:{id:string})=>c.id),['1'])
  await sharp({create:{width:8,height:8,channels:3,background:'white'}}).png().toFile(join(f.store.mediaRoot!,'test.png'))
  f.store.transaction(db=>db.exec("UPDATE characters_character SET avatar='test.png'"))
  device.send('image','request',{image_type:'character_avatar',character_id:2})
  assert.equal((await device.read()).type,'err')
  device.send('image','request',{image_type:'character_avatar',character_id:1,width:8,height:8})
  assert.equal((await device.read()).action,'push.start')
  assert.equal((await device.read()).type,'ack')
  device.send('image','ready',{}, {type:'event'})
  assert.deepEqual(await device.read(),{header:'IMG',size:131})
  assert.equal((await device.read()).action,'push.end')
  f.store.transaction(db=>db.exec("UPDATE esp32_device SET esp_startup_video_url='https://fixture.invalid/video'"))
  device.send('video','startup.request',{width:481})
  assert.equal((await device.read()).type,'err')
  device.send('video','startup.request',{width:8,height:8,url:'https://wrong.invalid'})
  assert.equal((await device.read()).action,'enter_animation')
  device.send('image','screen_switched',{status:'switched'},{type:'event'})
  assert.equal((await device.read()).action,'ready_to_send')
  device.send('image','ready',{status:'ready'},{type:'event'})
  assert.deepEqual(await device.read(),{header:'IMG',size:131})
  assert.equal((await device.read()).action,'frame_complete')
  device.send('image','display_refreshed',{status:'refreshed',frame_index:0},{type:'event'})
  assert.equal((await device.read()).action,'animation_complete')
  assert.equal((await device.read()).type,'ack')
  device.send('task','list',{user_id:'2'})
  assert.equal((await device.read()).data.user_id,'1')
  device.send('device','info',{esp_capabilities:['control.device.status','control.call.incoming']})
  assert.equal((await device.read()).type,'ack')
  const client=new MonClient(f.source,f.alice)
  const routes=deviceRoutes(f.alice,f.store)
  const devices=await withAccount({coreBaseUrl:f.source,userId:'1',key:accountKey(f.source,'1')},
    ()=>routes['devices.hardware.list']({}))
  assert.partialDeepStrictEqual(devices,[{id:response.data.id}])
  assert.equal((await client.getCollection(agent)).length,1)
  const cmd={request_id:'test',action:'device.status',device_id:response.data.id}
  const issued=await f.call(agent+'commands/',cmd)
  assert.equal(issued.status,202)
  const wire=await device.read()
  assert.equal(wire.id,issued.data.id)
  assert.equal((await f.call(agent+'commands/',cmd)).data.created,false)
  device.send('device','status',{ok:true},{type:'ack',ack_id:wire.id})
  device.send('conn','ping')
  assert.equal((await device.read()).action,'ping')
  assert.equal((await f.call(agent+'commands/'+wire.id+'/')).data.status,'succeeded')
  const call={...cmd,request_id:'call',action:'call.start',arguments:{character_id:1}}
  const dial=await f.call(agent+'commands/',call)
  assert.equal(dial.status,202)
  const invite=(await device.read()).data
  device.send('call','accept',{invite_id:invite.invite_id})
  const answer=[await device.read(),await device.read(),await device.read()]
  assert.ok(answer.some(m=>m.data.status==='accepted'))
  assert.equal((await f.call(agent+'commands/'+dial.data.id+'/')).data.call.status,'active')
  const session_id=answer.find(m=>m.action==='active').data.session_id
  device.ws.close()
  await once(device.ws,'close')
  const again=socket(f.source.replace('http:','ws:')+'/ws/esp32/login/')
  await once(again.ws,'open')
  again.send('auth','register',{device_id:'aabbccddeeff',device_secret:info.device_secret})
  const fresh=(await again.read()).data
  again.ws.close()
  device=socket(fresh.device_ws_url+'?token='+fresh.session_token)
  assert.equal((await device.read()).data.resume_window_ms,15000)
  device.send('call','resume',{session_id:session_id+1,muted:false})
  assert.equal((await device.read()).action,'ended')
  device.send('call','resume',{session_id,muted:false})
  assert.equal((await device.read()).action,'resumed')
  device.send('call','hangup')
  await device.read()
  await device.read()
  assert.equal((await f.call(agent+'commands/'+dial.data.id+'/')).data.call.status,'ended')
  assert.equal((await f.call(detail+'rotate_secret/',{})).status,403)
  f.store.transaction(db=>db.exec('UPDATE users_user SET is_staff=1 WHERE id=1'))
  const closing=once(device.ws,'close')
  assert.equal((await f.call(detail+'rotate_secret/',{})).status,200)
  assert.equal((await closing)[0],4401)
  assert.equal((await f.call(agent+'commands/',{...cmd,request_id:'offline'})).status,409)
  assert.equal((await f.call(detail+'unclaim/',{})).status,200)
  assert.equal((await f.call(agent)).data.count,0)
  assert.equal((await f.call(detail,undefined,f.alice,'DELETE')).status,204)
})
