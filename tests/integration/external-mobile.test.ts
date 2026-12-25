import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash,randomBytes,randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { WebSocket } from 'ws'
import { fixture } from './external-fixture.ts'
import { MobilePairings } from '../../src/modules/accounts/index.ts'
import { generalRoute } from '../../src/transport/http/external-general.ts'

test('relay proof and settings never use private actor headers',async t=>{
  let enabled=false
  const f=await fixture(t,{relay:{status:()=>({enabled}),setEnabled:v=>{enabled=v},close(){enabled=false}}})
  const prefix='/api/devices/mobile/relay-'
  assert.equal((await f.call(prefix+'proof/?challenge=x',undefined,'')).status,400)
  const url=prefix+'proof/?challenge='+randomBytes(32).toString('base64url')
  const proof=(await f.call(url,undefined,'')).data.proof
  assert.match(proof,/^[0-9a-f]{64}$/)
  assert.equal((await f.call(url,undefined,'')).data.proof,proof)
  assert.equal((await f.call(prefix+'settings/',{enabled:true},'')).status,401)
  assert.equal((await f.call(prefix+'settings/',{enabled:'true'})).status,400)
  assert.equal((await f.call(prefix+'settings/',{enabled:true})).data.enabled,true)
})
test('mobile directory voice is paired, single-owner and revocable',{timeout:7000},async t=>{
  let closed=0
  const f=await fixture(t,{voice:async(pair,session,call,emit)=>{
    assert.equal(pair.account.userId,'1')
    assert.equal(session,'test')
    emit({ready:true})
    return {audio:chunk=>emit({accepted:chunk.length}),stop(){},close(){closed++}}
  }})
  const code=randomBytes(32).toString('base64url')
  f.store.transaction(db=>db.prepare(`INSERT INTO Users_mobilepairing(id,user_id,invite_digest,expires_at,device_name)
    VALUES(?,1,?,datetime('now','+2 minutes'),'')`).run(randomUUID().replaceAll('-',''),createHash('sha256').update(code).digest('hex')))
  const pair=MobilePairings.claim(f.store,{code,device_name:'test'})
  assert.ok('credential' in pair.data)
  const authorization='EdenMobile '+pair.data.credential
  const connect=()=>new WebSocket(f.source.replace('http:','ws:')+'/api/devices/mobile/directory/?agent_call=test',{headers:{authorization}})
  const ws=connect()
  await once(ws,'open')
  ws.send('{"command":"start"}')
  assert.equal(JSON.parse(String((await once(ws,'message'))[0])).ready,true)
  assert.equal((await once(connect(),'close'))[0],4429)
  ws.send(Buffer.alloc(128))
  assert.equal(JSON.parse(String((await once(ws,'message'))[0])).accepted,128)
  MobilePairings.disconnect(f.store,authorization)
  ws.send(Buffer.alloc(128))
  assert.equal((await once(ws,'close'))[0],4401)
  assert.equal((await once(connect(),'close'))[0],4401)
  assert.equal(closed,1)
})
test('reserved WS routes pass through, generic events use the server-bound identity',{timeout:7000},async t=>{
  for (const path of ['/ws/stt/realtime/','/ws/stt/realtime/test/','/ws/esp32/device/test/','/ws/qq_devices/bot/test/'])
    assert.equal(generalRoute.test(path),false)
  const f=await fixture(t,{dispatch:async(event,emit)=>emit({user:event.user})})
  const id=randomUUID()
  f.store.transaction(db=>db.prepare('UPDATE users_user SET ws_session_id=? WHERE id=1').run(id))
  const ws=new WebSocket(f.source.replace('http:','ws:')+'/ws/test/demo/'+id+'/')
  await once(ws,'open')
  ws.send('{"type":"heartbeat","payload":"ping"}')
  assert.equal(JSON.parse(String((await once(ws,'message'))[0])).payload,'pong')
  ws.send('{"type":"test","user":2}')
  assert.equal(JSON.parse(String((await once(ws,'message'))[0])).user,1)
  f.store.transaction(db=>db.exec('UPDATE users_user SET ws_session_id=NULL'))
  ws.send('{"type":"test"}')
  assert.equal((await once(ws,'close'))[0],4401)
})
