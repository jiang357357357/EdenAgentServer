import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync,rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MonClient } from '@eden/integrations'
import { fixture } from './external-fixture.ts'
import { CoreSharedWorkspaceClient } from '../../src/modules/shared-workspace/core-client.ts'

test('mail credentials are scoped and write-only, delivery uses the saved recipient',async t=>{
  const receipts:string[][]=[]
  const f=await fixture(t,{mail:async m=>{receipts.push(m.to);return {}}})
  const root='/api/agent/external-email/'
  const client=new MonClient(f.source,f.alice)
  await client.patch(root+'my/',{enabled:true,username:'test@example.org',default_to:'owner@example.org'})
  const secret=await f.call(root+'secret/',{password:'test-only'})
  assert.equal(secret.data.password_set,true)
  assert.equal(secret.data.password,undefined)
  assert.equal((await f.call(root+'status/',undefined,f.bob)).data.ready,false)
  assert.equal((await f.call(root+'status/')).data.username,'te***@example.org')
  assert.equal((await f.call(root+'send/',{subject:'hi',content:'message',request_id:'case'})).data.request_id,'case')
  assert.equal((await f.call(root+'test/',{to:'x@example.org;y@example.org'})).data.sent,true)
  assert.equal((await f.call(root+'send/',{subject:'bad\r\nheader',content:'body'})).status,400)
  assert.deepEqual(receipts,[['owner@example.org'],['x@example.org','y@example.org']])
  f.restart()
  assert.equal((await f.call(root+'status/')).data.last_status,'succeeded')
})

test('music search only calls music tools and refuses non-media origins',async t=>{
  const f=await fixture(t,{music:{call:async(name)=>({success:true,data:name==='search_music'?Array(10).fill('track'):['qq']})}})
  const root='/api/interaction/'
  assert.equal((await f.call(root+'music/search/?query=test&page=2')).data.next_cursor,'3')
  assert.deepEqual((await f.call(root+'music/platforms/')).data.data,['qq'])
  assert.equal((await f.call(root+'session/init/',undefined,'')).data.is_bound,false)
  const session=await f.call(root+'session/init/')
  assert.equal((await f.call(root+'session/init/')).data.session_id,session.data.session_id)
  const response=await fetch(f.source+'/api/external/music/proxy/?url=http://127.0.0.1/')
  assert.equal(response.status,502)
})

test('existing shared workspace client requires both account and local desktop credentials',async t=>{
  const root=mkdtempSync(join(tmpdir(),'eden-shared-test-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const f=await fixture(t,{shared:{root,worker:{async forToken(){
    return {routes:{'sharedWorkspace.status':async()=>({ready:true})}}
  }}}})
  const path='/api/devices/shared-workspace/status/'
  assert.equal((await f.call(path,{})).status,403)
  const client=new CoreSharedWorkspaceClient(root)
  const detach=client.attach(async()=>({coreBaseUrl:f.source,accountKey:'test',token:f.alice}))
  try {assert.deepEqual(await client.request('sharedWorkspace.status',{}),{ready:true})}
  finally {detach()}
  await assert.rejects(client.request('sharedWorkspace.status',{}))
})
