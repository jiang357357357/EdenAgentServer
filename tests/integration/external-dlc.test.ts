import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { createHash,randomUUID } from 'node:crypto'
import test from 'node:test'
import assert from 'node:assert/strict'
import { SharedWorkspaceRemote,SharedRemoteError } from '../../src/modules/shared-workspace/remote.ts'

const root=new URL('../../../../',import.meta.url)
const python=fileURLToPath(new URL(process.platform==='win32'?'Core/.venv/Scripts/python.exe':'Core/.venv/bin/python',root))
const script=fileURLToPath(new URL('DLC/SharedWorkspace/server/tests/http_fixture.py',root))
test('optional v1 center: agent device, members, commit replay, conflict, history, revoke',
  {skip:!existsSync(python)||!existsSync(script),timeout:90000},async t=>{
  const child=spawn(python,['-B','-X','utf8',script],{windowsHide:true,stdio:['pipe','pipe','inherit']})
  const exit=once(child,'exit')
  t.after(async()=>{
    child.stdin.end('stop\n')
    const timer=setTimeout(()=>child.kill(),15000)
    try {assert.equal((await exit)[0],0)} finally {clearTimeout(timer)}
  })
  const lines=createInterface({input:child.stdout})
  const [line]=await once(lines,'line',{signal:AbortSignal.timeout(60000)})
  const {url,token}=JSON.parse(line)
  assert.equal(new URL(url).hostname,'127.0.0.1')
  const id=randomUUID()
  const remote=new SharedWorkspaceRemote(async()=>({coreBaseUrl:url,token,accountKey:'test'}),
    ()=>AbortSignal.timeout(5000),fetch,async()=>id)
  const status=(n:number)=>(e:unknown)=>e instanceof SharedRemoteError&&e.status===n
  const caps=await remote.request<{protocolVersion:number}>('GET','capabilities')
  assert.equal(caps.protocolVersion,1)
  const space=(await remote.request<{space:{id:string}}>('POST','spaces',{name:'回环资料库'})).space.id
  const base='spaces/'+space+'/'
  await remote.request('GET','devices')
  await remote.request('GET',base+'members')
  const bytes=Buffer.from('eden')
  const sha256=createHash('sha256').update(bytes).digest('hex')
  await remote.upload(space,sha256,bytes)
  const v={operationId:randomUUID(),fileId:randomUUID(),path:'test.txt',baseRevision:0,deleted:false,sha256,size:4}
  const result=await remote.request('POST',base+'commit',v)
  assert.deepEqual(await remote.request('POST',base+'commit',v),result)
  await assert.rejects(remote.request('POST',base+'commit',{...v,operationId:randomUUID()}),status(409))
  assert.equal(Buffer.from(await remote.download(space,sha256)).toString(),'eden')
  assert.equal((await remote.request<{cursor:number}>('GET',base+'changes')).cursor,1)
  assert.equal((await remote.request<{versions:unknown[]}>('GET',base+'files/'+v.fileId+'/history')).versions.length,1)
  await remote.request('DELETE','devices/'+id)
  await assert.rejects(remote.request('GET',base+'members'),status(403))
})
