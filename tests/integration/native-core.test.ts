import { websocketProtocol, tokenProtocolPrefix } from '@eden/api'
import { AccountRuntimes } from '../../src/bootstrap/account-runtimes.ts'
import { accountKey } from '../../src/modules/accounts/index.ts'
import { NativeCatalog } from '../../src/modules/mon/index.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type AddressInfo } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import { WebSocket } from 'ws'
import { readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig } from '../../src/bootstrap/config.ts'
import { startServer } from '../../src/bootstrap/container.ts'

const initializer = fileURLToPath(new URL('../../../Script/Project/init_core_database.mjs',import.meta.url))

test('standard local account resumes the old directory without opening a network listener',async t=>{
  const root=mkdtempSync(path.join(tmpdir(),'eden-account-resume-'))
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:3}))
  const file=path.join(root,'service.sqlite3')
  const created=spawnSync(process.execPath,[initializer,file],{encoding:'utf8'})
  assert.equal(created.status,0,created.stderr)
  const coreBaseUrl='http://127.0.0.1:40011',userId='1',key=accountKey(coreBaseUrl,userId)
  const folder=path.join(root,'accounts',createHash('sha256').update(key).digest('hex'))
  mkdirSync(path.join(folder,'workspace'),{recursive:true})
  const metadata=path.join(folder,'account.json')
  writeFileSync(metadata,JSON.stringify({coreBaseUrl,userId,key}))
  const config=loadConfig({EDEN_AGENT_DATA_ROOT:root,EDEN_AGENT_RUNTIME_ORIGIN:'mon',
    EDEN_AGENT_STANDALONE:'1',EDEN_AGENT_CORE_SQLITE:file},root)
  assert.equal(config.coreHttpPort,40092)
  assert.equal(config.port,40092)
  const accounts=new AccountRuntimes(config)
  try {
    await accounts.start()
    assert.equal(accounts.ready(),true)
    assert.deepEqual(JSON.parse(readFileSync(metadata,'utf8')),{key,userId,coreBaseUrl:'http://127.0.0.1:40092'})
  } finally {await accounts.close()}
})

test('standalone Agent hosts a single API port without a Core folder and refuses incomplete schemas',async t=>{
  const root=mkdtempSync(path.join(tmpdir(),'eden-standalone-'))
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:3}))
  const file=path.join(root,'service.sqlite3')
  const created=spawnSync(process.execPath,[initializer,file],{encoding:'utf8'})
  assert.equal(created.status,0,created.stderr)
  const listener=createServer()
  listener.listen(0,'127.0.0.1')
  await once(listener,'listening')
  const port=(listener.address() as AddressInfo).port
  await new Promise<void>(resolve=>listener.close(()=>resolve()))
  const source='http://127.0.0.1:'+port
  const relay=path.join(root,'mobile-relay.json'), secrets=path.join(root,'server.env')
  writeFileSync(path.join(root,'.monconfig'),'')
  writeFileSync(path.join(root,'.monworkspace'),'{}')
  mkdirSync(path.join(root,'Data','SharedWorkspace'),{recursive:true})
  const desktopKey=randomUUID().replaceAll('-','').repeat(2)
  writeFileSync(path.join(root,'Data','SharedWorkspace','desktop.key'),desktopKey)
  writeFileSync(secrets,'MONCORE_DJANGO_SECRET_KEY='+randomUUID())
  writeFileSync(relay,JSON.stringify({origin:'https://relay.example.test',sshHost:'relay.example.test',
    sshUser:'fixture',identity:'missing.id',knownHosts:'missing.known-hosts'}))
  const env={EDEN_AGENT_DATA_ROOT:root,EDEN_AGENT_RUNTIME_ORIGIN:'mon',EDEN_AGENT_PORT:String(port),
    EDEN_MOBILE_RELAY_PROFILE:relay,EDEN_AGENT_CORE_ENV_FILE:secrets,
    EDEN_AGENT_OS_ROOT:path.join(root,'os'),EDEN_AGENT_OS_PORT:'0',
    MON_CORE_BASE_URL:source,EDEN_AGENT_CORE_SQLITE:file,EDEN_AGENT_STANDALONE:'1'}
  assert.throws(()=>loadConfig({...env,EDEN_AGENT_CORE_SQLITE:'off'},root),/本机服务库/)
  assert.throws(()=>loadConfig({...env,EDEN_AGENT_CORE_HTTP_PORT:'0'},root),/回环端口/)
  assert.equal(loadConfig({...env,EDEN_AGENT_RUNTIME_ORIGIN:'local'},root).coreHttpPort,undefined)
  assert.equal(loadConfig({...env,EDEN_AGENT_STANDALONE:'0'},root).mobileRelayProfile,undefined)
  assert.equal(loadConfig({...env,EDEN_AGENT_CORE_SHARED:'0'},root).coreShared,false)
  assert.equal(loadConfig({...env,EDEN_AGENT_STANDALONE:'0'},root).coreShared,false)
  const config=loadConfig(env,root)
  assert.equal(config.coreShared,true)
  const host=await startServer(config)
  try {
    assert.equal(host.corePort,port)
    assert.equal(host.osPort,host.port)
    assert.equal(host.port,port)
    const rpc = new WebSocket('ws://127.0.0.1:'+port+'/rpc',[websocketProtocol,tokenProtocolPrefix+config.token])
    try { await once(rpc,'open',{signal:AbortSignal.timeout(5000)}) } finally { rpc.close() }
    assert.equal(await (await fetch(source+'/__ping')).text(),'pong')
    assert.equal((await fetch(source+'/internal/channels/voice')).status,404)
    assert.equal((await fetch('http://127.0.0.1:'+host.port+'/readyz')).status,200)
    const user={username:'standalone',password:randomUUID()}
    for (const action of ['register','login']) {
      const result=await fetch(source+'/api/users/'+action+'/',{method:'POST',
        headers:{'content-type':'application/json'},body:JSON.stringify(user)})
      assert.equal(result.status,action==='register'?201:200)
      const data=await result.json() as {token:string}
      if (action==='login') {
        const shared=async (method:string,params:object={},key=desktopKey) => {
          const response=await fetch(source+'/api/devices/shared-workspace/'+method+'/',{
            method:'POST',headers:{Authorization:'Token '+data.token,'X-Eden-Shared-Desktop':key,
              'Content-Type':'application/json'},body:JSON.stringify(params)})
          assert.equal(response.status,key===desktopKey?200:403,method)
          return response.json()
        }
        await shared('status',{},'bad')
        await shared('status')
        const directory=await shared('directory.read') as {path:string}
        await shared('hosts',{expectedWorkspacePath:directory.path})
        for (const endpoint of ['devices/esp32/devices/', 'agent/devices/esp32/', 'devices/mobile/',
          'devices/qq_bot/', 'devices/qq_bot/management/', 'agent/external-email/my/', 'agent/external-email/status/',
          'users/me/profile/', 'users/me/activity-presence/', 'agent/settings/my/', 'agent/characters/?summary=1',
          'ai/entities/', 'calls/sessions/', 'memos/', 'system/metrics/', 'core/vendors/ai/']) {
          const response=await fetch(source+'/api/'+endpoint,{headers:{Authorization:'Token '+data.token}})
          assert.equal(response.status,200,endpoint)
          await response.json()
        }
        for (const endpoint of ['tts/configs/', 'stt/configs/', 'characters/?view=roster&page=1&page_size=100']) {
          const response=await fetch('http://127.0.0.1:'+host.port+'/api/'+endpoint,{headers:{
            Authorization:'Bearer '+config.token,'x-eden-account-source':source+'/','x-eden-core-token':data.token}})
          assert.equal(response.status,200,endpoint)
          await response.json()
        }
        const settings=await fetch(source+'/api/devices/mobile/relay-settings/',{headers:{Authorization:'Token '+data.token}})
        const state=await settings.json() as {configuredOrigin:string;enabled:boolean}
        assert.equal(state.configuredOrigin,'https://relay.example.test')
        assert.equal(state.enabled,false)
        const store=config.identityStore!
        const owner={key:accountKey(store.source,'1'),userId:'1',coreBaseUrl:store.source}
        const client=new NativeCatalog(store,owner,data.token)
        const other=new NativeCatalog(store,{...owner,key:accountKey(store.source,'2'),userId:'2'},data.token)
        for (const endpoint of ['devices/esp32/devices/','agent/devices/esp32/','devices/qq_bot/',
          'devices/qq_bot/management/','agent/external-email/status/','devices/mobile/relay-settings/']) {
          const url='/api/'+endpoint
          const expected=await (await fetch(source+url,{headers:{Authorization:'Token '+data.token}})).json()
          const network=t.mock.method(globalThis,'fetch',()=>{throw Error('unexpected HTTP')})
          try {
            assert.deepEqual(await client.get(url),expected,endpoint)
            await assert.rejects(other.get(url),{status:403})
            assert.equal(network.mock.callCount(),0)
          } finally {network.mock.restore()}
        }
      }
    }
  } finally { await host.close() }
  const db=new DatabaseSync(file)
  try {
    db.exec('ALTER TABLE users_user RENAME COLUMN username TO broken_name')
    assert.throws(()=>loadConfig(env,root),/结构/)
    db.exec('DELETE FROM django_migrations WHERE id=(SELECT MAX(id) FROM django_migrations)')
    assert.throws(()=>loadConfig(env,root),/缺少/)
  } finally { db.close() }
})

test('mon cold start and restart without a Django server or Python initializer',async t=>{
  const root = mkdtempSync(path.join(tmpdir(),'eden-core-'))
  let active: Awaited<ReturnType<typeof startServer>> | undefined
  t.after(async()=>{
    try { await active?.close() }
    finally { rmSync(root,{recursive:true,force:true,maxRetries:3}) }
  })
  mkdirSync(path.join(root,'Core'))
  const file = path.join(root,'Core','服务.sqlite3')
  const init = () => spawnSync(process.execPath,[initializer,file],{encoding:'utf8'})
  const created = init()
  assert.equal(created.status,0,created.stderr)
  writeFileSync(path.join(root,'.monconfig'),'')
  writeFileSync(path.join(root,'.monworkspace'),'{}')
  mkdirSync(path.join(root,'Config','ENV'),{recursive:true})
  writeFileSync(path.join(root,'Config','ENV','core.env'),'MONCORE_DJANGO_SECRET_KEY='+randomUUID())
  writeFileSync(path.join(root,'Core','.monconfig'),'[server]\nPORT=1\n[django]\nDB_ENGINE=django.db.backends.sqlite3\nDB_NAME=服务.sqlite3\n')
  const env = {EDEN_AGENT_DATA_ROOT:root, EDEN_AGENT_RUNTIME_ORIGIN:'mon',
    EDEN_AGENT_PORT:'0', EDEN_AGENT_OS_PORT:'0',EDEN_AGENT_OS_ROOT:path.join(root,'os'), MON_CORE_BASE_URL:'http://127.0.0.1:1'}
  assert.equal(loadConfig({...env,EDEN_AGENT_CORE_SQLITE:'off'},root).identityStore,undefined)
  assert.equal(loadConfig({...env,EDEN_AGENT_RUNTIME_ORIGIN:'local'},root).identityStore,undefined)
  assert.equal(loadConfig({...env,MON_CORE_BASE_URL:'http://127.0.0.1:2'},root).identityStore,undefined)
  assert.throws(()=>loadConfig({...env,EDEN_AGENT_DEVICE_BASE_URL:'https://a:b@invalid.example'},root),/设备入口/)
  const start = async (overrides: NodeJS.ProcessEnv = {}) => {
    const config = loadConfig({...env,...overrides}, root)
    assert.ok(config.identityStore)
    active = await startServer({...config,coreHttpPort:0})
    return active
  }
  let server = await start({EDEN_AGENT_CORE_SQLITE:file})
  const request = async (route:string, body?:unknown, token?:string, status=200) => {
    const res = await fetch('http://127.0.0.1:'+server.corePort+'/api/'+route,{
      method:body?'POST':'GET', headers:{'content-type':'application/json',...(token?{authorization:'Token '+token}:{})},
      ...(body?{body:JSON.stringify(body)}:{})})
    assert.equal(res.status,status,route)
    return await res.json() as Record<string,unknown>
  }
  const user = {username:'fixture',password:randomUUID()}
  await request('users/register/',user,undefined,201)
  const login = await request('users/login/',user)
  assert.equal(typeof login.token,'string')
  const token = String(login.token)
  const memo = await request('memos/',{title:'持久化测试',kind:'todo'},token,201)
  await request('devices/esp32/devices/',undefined,token,503)
  await server.close()
  active = undefined
  assert.notEqual(init().status,0)
  server = await start({
    EDEN_AGENT_DEVICE_BASE_URL:'https://devices.example.test',
    MON_SERVICE_SHARED_SECRET:randomUUID(),MON_SERVICE_USER_ID:String((login.user as {id:number}).id)})
  assert.ok(server.osPort)
  const ready = await fetch('http://127.0.0.1:'+server.port+'/readyz')
  assert.equal(ready.status,200,await ready.text())
  const read = await request('memos/'+memo.id+'/',undefined,token)
  assert.equal(read.title,'持久化测试')
  await request('devices/esp32/devices/',undefined,token)
  await verifyHardware(server.corePort!)
  await request('users/logout/',{},token)
  await request('memos/'+memo.id+'/',undefined,token,401)
})

async function verifyHardware(port:number) {
  const socket = new WebSocket('ws://127.0.0.1:'+port+'/ws/esp32/login/')
  const signal = AbortSignal.timeout(5000)
  try {
    await once(socket,'open',{signal})
    socket.send(JSON.stringify({v:2,id:'one',domain:'auth',action:'register',type:'req',data:{device_id:'aabbccddeeff'}}))
    const frame = JSON.parse((await once(socket,'message',{signal}))[0].toString())
    assert.ok(frame.data.device_secret)
    assert.equal(new URL(frame.data.device_ws_url).origin,'wss://devices.example.test')
  } finally { socket.close() }
}
