import { mkdtempSync,writeFileSync,rmSync,existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mobileRelay } from '../../src/transport/http/external-relay.ts'
import { relaySettings } from '../../src/transport/http/external-mobile.ts'
import { fixture } from './external-fixture.ts'

test('relay configuration, strict host verification, restart and shutdown with injected tunnel',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'eden-relay-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const path=join(dir,'mobile-relay.json'),marker=join(dir,'mobile-relay.enabled')
  for (const name of ['mobile-relay.id','known_hosts']) writeFileSync(join(dir,name),'fixture',{mode:0o600})
  const profile={origin:'https://relay.invalid',sshHost:'relay.invalid',sshUser:'eden',
    identity:'mobile-relay.id',knownHosts:'known_hosts'}
  let runs=0,closed=0
  const create=()=>mobileRelay(path,54321,'mock',async(args,_,signal,online)=>{
    assert.ok(args.includes('StrictHostKeyChecking=yes'))
    assert.ok(args.includes('127.0.0.1:44011:127.0.0.1:54321'))
    runs++
    online(true)
    await new Promise<void>(resolve=>signal.addEventListener('abort',()=>{closed++;resolve()}))
  })
  const relay=create()
  const f=await fixture(t,{relay})
  writeFileSync(path,JSON.stringify({...profile,sshHost:'-invalid'}))
  assert.equal((await f.call(relaySettings,{enabled:true})).status,409)
  writeFileSync(path,JSON.stringify(profile))
  assert.equal((await f.call(relaySettings,{enabled:true})).data.phase,'ready')
  assert.equal(existsSync(marker),true)
  relay.close()
  const restored=create()
  assert.equal(runs,2)
  await restored.setEnabled(false)
  assert.equal(existsSync(marker),false)
  assert.equal(closed,2)
})
