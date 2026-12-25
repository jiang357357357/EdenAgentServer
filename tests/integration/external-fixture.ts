import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { IdentityStore } from '../../src/modules/accounts/index.ts'
import { handleExternalRequest } from '../../src/transport/http/external-routes.ts'
import { createExternalSockets, type ExternalOptions } from '../../src/transport/http/external-sockets.ts'

export async function fixture(t:TestContext,options:Partial<ExternalOptions>={}) {
  const dir=mkdtempSync(join(tmpdir(),'eden-external-'))
  const file=join(dir,'temporary.sqlite3')
  const alice=randomBytes(20).toString('hex'), bob=randomBytes(20).toString('hex')
  let store:IdentityStore
  let sockets:ReturnType<typeof createExternalSockets>|undefined
  const server=createServer(async(req,res)=>{
    try {
      if (!await handleExternalRequest(store,req,res)) {
        const chunks=[]
        for await (const chunk of req) chunks.push(chunk)
        res.writeHead(418).end(Buffer.concat(chunks))
      }
    } catch (error) { t.diagnostic(String(error)); res.writeHead(500).end() }
  })
  t.after(async()=>{
    sockets?.close()
    await new Promise<void>(resolve=>server.close(()=>resolve()))
    rmSync(dir,{recursive:true,force:true})
  })
  execFileSync(process.execPath,[fileURLToPath(new URL('../../../Script/Project/init_core_database.mjs',import.meta.url)),file])
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
  const source='http://127.0.0.1:'+(server.address() as AddressInfo).port
  store=new IdentityStore(source,file,dir)
  const configure=()=>createExternalSockets(store,{secretKey:'test-only-secret',...options})
  sockets=configure()
  server.on('upgrade',(req,socket,head)=>{
    if (!sockets?.upgrade(req,socket,head)) socket.destroy()
  })
  store.transaction(db=>{
    for (const [id,key] of [[1,alice],[2,bob]] as const) {
      db.prepare(`INSERT INTO users_user(id,username,password,role,is_staff,is_superuser,date_joined)
        VALUES(?,?,'!','user',0,0,CURRENT_TIMESTAMP)`).run(id,'test'+id)
      db.prepare('INSERT INTO authtoken_token(key,user_id,created) VALUES(?,?,CURRENT_TIMESTAMP)').run(key,id)
      db.prepare(`INSERT INTO characters_character(id,creator_id,name,description,personality,social_relations,
        background,appearance,system_prompt,conversation_history_limit,created_at,updated_at,long_term_memory_limit,
        long_term_memory_merge_count,short_term_memory_limit,short_term_memory_merge_count,signature,visual_preference,
        agent_alias,agent_visual_layout,background_context,model_scenes,live2d)
        VALUES(?,?,'Test','','','','','','',20,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,20,5,10,5,'','','','','{}','{}','')`).run(id,id)
    }
  })
  async function call(path:string,body?:unknown,token=alice,method=body===undefined?'GET':'POST') {
    const response=await fetch(source+path,{method,headers:{'content-type':'application/json',
      ...(token?{authorization:'Token '+token}:{'x-agent-account-id':'1'})},
      ...(body===undefined?{}:{body:JSON.stringify(body)})})
    const raw=await response.text()
    return {status:response.status,data:raw?JSON.parse(raw):null}
  }
  return {call,alice,bob,source,get store(){return store},restart(){
    sockets?.close()
    store=new IdentityStore(source,file,dir)
    sockets=configure()
  }}
}
