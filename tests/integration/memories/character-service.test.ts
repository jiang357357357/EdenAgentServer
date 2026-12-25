import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { accountKey, IdentityStore } from '../../../src/modules/accounts/index.ts'
import { selectedCharacterId } from '../../../src/modules/characters/index.ts'
import { NativeCatalog } from '../../../src/modules/mon/index.ts'
import { memoryBankRequest } from '../../../src/modules/memories/index.ts'
import baseline from '../../../src/modules/accounts/core-schema.json' with { type: 'json' }
import { loadConfig } from '../../../src/bootstrap/config.ts'
import { openCoreService } from '../../../src/transport/http/core-service.ts'

function fixture(t: test.TestContext) {
  const root = mkdtempSync(path.join(tmpdir(),'eden-role-service-'))
  t.after(() => rmSync(root,{recursive:true,force:true}))
  const file = path.join(root,'fixture.sqlite3'), db = new DatabaseSync(file)
  const token = 'a'.repeat(40), coreBaseUrl = 'http://127.0.0.1:40011'
  try {
    db.exec(`CREATE TABLE users_user(id INTEGER PRIMARY KEY);
      INSERT INTO users_user VALUES(1),(2);
      CREATE TABLE users_auth_token(key,user_id,created,last_used_at,expires_at,absolute_expires_at);
      CREATE TABLE authtoken_token(key,user_id,created);
      CREATE TABLE user_agent_settings(user_id,current_character_id,default_character_id,default_model);
      INSERT INTO user_agent_settings VALUES(1,11,12,NULL);
      CREATE TABLE narrative_world(id INTEGER PRIMARY KEY,name);
      CREATE TABLE characters_character(id INTEGER PRIMARY KEY,creator_id,name,created_at,agent_alias,origin_world_id,
        short_term_memory_limit,long_term_memory_limit,ai_talk_entity_id,vision_ai_entity_id,tts_config_id,stt_config_id);
      INSERT INTO characters_character(id,creator_id,name,created_at,short_term_memory_limit,long_term_memory_limit)
        VALUES(11,1,'first',1,3,3),(12,1,'default',2,3,3),(13,1,'latest',2,3,3),(21,2,'other',3,3,3)`)
    db.prepare("INSERT INTO authtoken_token VALUES(?,1,datetime('now'))").run(token)
    db.exec(baseline.ddl.find(sql => sql.startsWith('CREATE TABLE "memory_memo"'))!)
    db.exec(baseline.ddl.find(sql => sql.startsWith('CREATE TABLE "memory_work"'))!)
  } finally { db.close() }
  const store = new IdentityStore(coreBaseUrl,file)
  const owner = { key:accountKey(coreBaseUrl,'1'), userId:'1', coreBaseUrl }
  return { root, store, token, client:new NativeCatalog(store,owner,token) }
}

test('Memory Universe HTTP management and native recall operate on one character record', async t => {
  const { root,store,token,client } = fixture(t)
  const config = loadConfig({EDEN_AGENT_DATA_ROOT:root},root)
  const service = await openCoreService({...config,origin:'mon',identityStore:store,coreHttpPort:0})
  assert.ok(service)
  t.after(() => service.close())
  const request = async (suffix:string,method='GET',input?:unknown,expected=200) => {
    const response = await fetch('http://127.0.0.1:'+service.port+'/api/memories/'+suffix,{
      method, headers:{authorization:'Token '+token,'content-type':'application/json'},
      ...(input === undefined ? {} : {body:JSON.stringify(input)}),
    })
    const raw = await response.text()
    assert.equal(response.status,expected,method+' '+suffix+' '+raw)
    return JSON.parse(raw)
  }
  const recall = async () => JSON.stringify(await client.characterMemory(11,{action:'recall'},new AbortController().signal,()=>{}))
  const input = {character_id:11,title:'早餐',content:'燕麦牛奶',source:'manual',tags:['fact'],memory_type:'long_term'}
  assert.equal((await request('','POST',input)).id,1)
  await request('','POST',input,409)
  await request('?character_id=21','GET',undefined,404)
  assert.equal((await request('?character_id=11&status=all&page=1&page_size=100')).count,1)
  assert.match(await recall(),/燕麦牛奶/)
  await request('1/','PATCH',{title:'晚餐',content:'南瓜汤'})
  await request('1/update-tags/','POST',{tags:['preference']})
  assert.deepEqual((await request('1/')).tags,['preference'])
  assert.match(await recall(),/南瓜汤/)
  await request('1/archive/','POST')
  assert.doesNotMatch(await recall(),/南瓜汤/)
  assert.equal((await request('?character_id=11&status=archived')).count,1)
  await request('1/restore/','POST')
  assert.match(await recall(),/南瓜汤/)
  await request('1/','DELETE')
  await request('1/','GET',undefined,404)
  assert.doesNotMatch(await recall(),/南瓜汤/)
})

test('role selection and model binding share owner-scoped current, default and latest fallback', async t => {
  const {store,client} = fixture(t)
  const current = () => client.get('/api/agent/characters/current/',undefined,'model')
  assert.equal(store.readOnly(db => selectedCharacterId(db,1,'default')),12)
  assert.equal((await current() as {id:number}).id,11)
  store.transaction(db => db.exec('UPDATE user_agent_settings SET current_character_id=21'))
  assert.equal((await current() as {id:number}).id,12)
  store.transaction(db => db.exec('UPDATE user_agent_settings SET default_character_id=99'))
  assert.equal((await current() as {id:number}).id,13)
  assert.equal(store.readOnly(db => selectedCharacterId(db,3,'current')),undefined)
})

test('agent and desktop share memory revisions, preserve review permissions and recheck binding before writes', async t => {
  const {store,token,client} = fixture(t)
  const signal = new AbortController().signal
  const save = {action:'save', items:[{content:'oat milk',kind:'preference'}]}
  const url = '/api/memories/bank/11/'
  await assert.rejects(client.characterMemory(11,save,signal,()=>{throw Error('rebound')}),/rebound/)
  assert.equal(store.readOnly(db=>db.prepare('SELECT count(*) AS n FROM memory_memo').get()?.n),0)
  await assert.rejects(client.characterMemory(21,save,signal,()=>{}),{status:404})
  assert.deepEqual(await client.characterMemory(11,save,signal,()=>{}),{ids:[1]})
  const response = memoryBankRequest(store,token,'POST',url,{action:'lookup',id:1})
  assert.equal(response.status,200)
  const { items } = response.data as {items:{content:string;updated:string}[]}
  assert.equal(items[0]?.content,'oat milk')
  const change = {action:'update',id:1,updated:items[0]!.updated,content:'almond milk'}
  assert.equal(memoryBankRequest(store,token,'POST',url,change).status,200)
  await assert.rejects(client.characterMemory(11,change,signal,()=>{}),{status:409})
  await assert.rejects(client.characterMemory(11,{action:'pin',id:1},signal,()=>{}),{status:400})
  assert.equal(memoryBankRequest(store,token,'POST',url,{action:'pin',id:1}).status,200)
  const recall = await client.characterMemory(11,{action:'recall'},signal,()=>{})
  assert.match(JSON.stringify(recall),/almond milk/)
  assert.doesNotMatch(JSON.stringify(recall),/oat milk/)
})
