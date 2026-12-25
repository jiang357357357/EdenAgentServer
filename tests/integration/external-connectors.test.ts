import assert from 'node:assert/strict'
import test from 'node:test'
import { fixture } from './external-fixture.ts'

const root='/api/agent/connectors/'
const reg={connector_key:' Test-App ',identity_key:'one',user_id:2}
test('external HTTP ownership, registration, thread binding and durable state',async t=>{
  const f=await fixture(t)
  const {call,bob}=f
  assert.equal((await call('/api/agent/sessions/',reg)).status,418)
  assert.deepEqual((await call('/api/agent/sessions/',reg)).data,reg)
  assert.equal((await call(root,reg,'')).status,401)
  assert.equal((await call(root,{...reg,connector_key:'!'})).status,400)
  const first=await call(root,reg)
  assert.equal(first.status,201)
  assert.equal(first.data.connector_key,'test-app')
  const path=root+first.data.id+'/'
  assert.equal((await call(root,reg)).status,200)
  assert.equal((await call(root)).data.count,1)
  assert.equal((await call(root,undefined,bob)).data.count,0)
  assert.equal((await call(path,undefined,bob)).status,404)
  assert.equal((await call(path,{desired_state:'connected'},f.alice,'PATCH')).data.desired_state,'connected')
  assert.equal((await call(path+'report_state/',{runtime_state:'online'})).data.runtime_state,'online')
  const bind=(id:string)=>call(path+'bind_thread/',{thread_key:'game',session_external_id:id})
  assert.equal((await bind('first')).data.session_external_id,'first')
  f.restart()
  assert.equal((await bind('second')).data.session_external_id,'first')
  assert.ok((await call(path)).data.last_connected_at)
  f.store.transaction(db=>db.prepare("UPDATE authtoken_token SET created=datetime('now','-2 days') WHERE key=?").run(bob))
  assert.equal((await call(root,undefined,bob)).status,401)
})

test('publish deduplication, lease ownership, retry, expiry and atomic settlement',async t=>{
  const f=await fixture(t)
  const {call,bob}=f
  const path=root+(await call(root,reg)).data.id+'/'
  const publish=(id:string,at?:string)=>call(path+'publish/',{external_event_id:id,event_type:'test',available_at:at})
  const results=await Promise.all([publish('one'),publish('one')])
  assert.deepEqual(results.map(r=>r.status).sort(),[200,201])
  const id=results[0]!.data.id
  await publish('two',new Date(Date.now()+60000).toISOString())
  const status=root+'event_status/?event_id='+id
  assert.equal((await call(status,undefined,bob)).status,404)
  const claim=()=>call(root+'claim_events/',{assistant:1})
  assert.equal((await call(root+'claim_events/',{assistant:2})).status,404)
  assert.equal((await call(root+'claim_events/',{assistant:1,limit:101})).status,400)
  const lease=(await claim()).data
  assert.equal(lease.events.length,1)
  assert.equal((await claim()).data.events.length,0)
  const batch={event_ids:[id],lease_id:lease.lease_id}
  const finish=root+'complete_events/'
  assert.equal((await call(finish,batch,bob)).status,409)
  assert.equal((await call(finish,{...batch,event_ids:[id,999]})).status,409)
  assert.equal((await call(root+'release_events/',{...batch,error:'retry'})).data.released,1)
  const second=(await claim()).data
  assert.equal(second.events[0].attempts,2)
  assert.equal(second.events[0].last_error,'retry')
  f.store.transaction(db=>db.prepare("UPDATE Agent_connector_event SET lease_expires_at=datetime('now','-1 minute') WHERE id=?").run(id))
  assert.equal((await call(finish,{...batch,lease_id:second.lease_id})).status,409)
  const third=(await claim()).data
  assert.equal(third.events[0].attempts,3)
  assert.equal((await call(finish,batch)).status,409)
  assert.equal((await call(finish,{...batch,lease_id:third.lease_id})).data.completed,1)
  f.restart()
  assert.equal((await call(status)).data.status,'completed')
  assert.equal((await publish('one')).data.newly_created,false)
  assert.equal((await call(path,undefined,f.alice,'DELETE')).status,204)
  assert.equal((await call(status)).status,404)
})
