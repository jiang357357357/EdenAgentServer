import test from 'node:test'
import assert from 'node:assert/strict'
import { MonClient } from '@eden/integrations'
import { fixture } from './external-fixture.ts'

test('skill installations use the existing Mon client and retain ownership on update',async t=>{
  const f=await fixture(t)
  const client=new MonClient(f.source,f.alice)
  const path='/api/agent/skills/'
  const record={external_installation_id:'demo',skill_name:'say-hello',source_type:'local',content_hash:'abc'}
  await client.post(path,record)
  assert.equal((await f.call(path,record)).status,200)
  assert.equal((await client.getCollection(path+'?device_id=local')).length,1)
  assert.equal((await f.call(path+'demo/',undefined,f.bob)).status,404)
  await client.patch(path+'demo/',{enabled:false,trust_status:'blocked',skill_name:'changed'})
  f.restart()
  const row=(await f.call(path+'demo/')).data
  assert.equal(row.enabled,false)
  assert.equal(row.skill_name,'say-hello')
  assert.equal((await f.call(path,{...record,skill_name:'Bad'})).status,400)
  assert.equal((await f.call(path+'demo/',undefined,f.alice,'DELETE')).status,204)
})
test('VTU selected workspace and layout validation',async t=>{
  const f=await fixture(t)
  const path='/api/vtu-workspaces/'
  const row=(await f.call(path+'current/')).data
  assert.equal(row.character_id,1)
  assert.equal((await f.call(path+row.id+'/',undefined,f.bob)).status,404)
  const edit=(characterId:number,scale:number)=>f.call(path+'current/',{character_layout:{slots:[{characterId,scale}]}},f.alice,'PATCH')
  assert.equal((await edit(2,100)).status,400)
  assert.equal((await edit(1,999)).status,400)
  assert.equal((await edit(1,100)).status,200)
  await f.call(path,{name:'Second',is_default:true})
  f.restart()
  assert.equal((await f.call(path+'current/')).data.name,'Second')
  assert.equal((await f.call(path+row.id+'/')).data.is_default,false)
})
test('channel writes use the existing archive and reject foreign links',async t=>{
  const f=await fixture(t)
  f.store.transaction(db=>db.exec(`INSERT INTO Agent_session_map(id,user_id,source,external_session_id,title,status,created_at,updated_at,
    director_policy,mode,session_events_payload) VALUES(1,1,'channel','channel-1','demo','active',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,'{}','single','[]');
    INSERT INTO channel_conversation_link(id,channel,scope,scope_id,last_message_id,created_at,updated_at,owner_user_id,agent_session_id)
    VALUES(1,'demo','direct','test','',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,1,1)`))
  const path='/api/messages/channel/'
  const input={conversation_link:1,content:'test',sender_platform_id:'user'}
  assert.equal((await f.call(path+'user/',input,f.bob)).status,403)
  assert.equal((await f.call(path+'character/',{...input,character_sender:2})).status,403)
  assert.equal((await f.call(path+'user/',input)).status,201)
  assert.equal((await f.call(path+'character/',{...input,character_sender:1})).status,201)
  assert.equal((await f.call(path+'event/',{conversation_link:1,event_type:'join'})).status,201)
  assert.equal((await f.call(path+'user/?conversation_link_id=1')).data.length,1)
  assert.equal((await f.call(path+'event/',undefined,f.bob)).data.length,0)
  assert.equal(f.store.transaction(db=>db.prepare('SELECT count(*) n FROM Agent_message_map').get()?.n),3)
})
