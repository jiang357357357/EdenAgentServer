import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { VoiceChannelHttp } from '../../src/transport/http/voice-channel.ts'
import { voiceClient } from '../../src/transport/http/external-bindings.ts'
import { audioAdapter } from '../../src/transport/http/external-esp-audio.ts'

test('existing Agent voice gateway verifies device task context and signed call submissions',async t=>{
  const identity={secret:'isolated-fixture',userId:'1',coreBaseUrl:'http://127.0.0.1'}
  const seen=new Set<string>()
  const channel=new VoiceChannelHttp('mon',{identity,
    consumeNonce(value:string) {assert.equal(seen.has(value),false);seen.add(value)},
    tasks:async(raw:unknown)=>({task:raw}),dispatch:async(raw:unknown)=>({call:raw}),close:async()=>{}
  } as unknown as ConstructorParameters<typeof VoiceChannelHttp>[1])
  const server=createServer((req,res)=>{if (!channel.handle(req,res)) res.writeHead(404).end()})
  t.after(async()=>{await channel.close();server.close();await once(server,'close')})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const address=server.address()
  assert.ok(address&&typeof address==='object')
  const client=voiceClient(identity,address.port)
  const task={user_id:'1',action:'list',page:0,device_id:'fake'}
  const call={user_id:'1',action:'close',device_id:'fake'}
  assert.deepEqual(await client.tasks(task),{task})
  assert.deepEqual(await client.dispatch(call),{call})
  await assert.rejects(voiceClient({...identity,secret:'invalid'},address.port).tasks(task))
  assert.equal(seen.size,2)
})
test('ESP PCM recording, Agent reply, playback confirmation and cancellation',async()=>{
  const frames:string[]=[]
  const scope={user_id:'1',character_id:1,call_id:'fixture',device_id:'mock',process_id:1}
  const controller=new AbortController()
  const audio=audioAdapter(async raw=>{
    assert.equal((raw as {text:string}).text,'mock input')
    return {status:'completed',text:'mock response'}
  },async(_,pcm)=>{
    assert.equal(pcm.length,128)
    return 'mock input'
  },async(_,text)=>{
    assert.equal(text,'mock response')
    return Buffer.alloc(256)
  })
  function send(action:string,data:unknown={}) {
    return audio(scope,'audio',action,data,(domain,event)=>frames.push(domain+'.'+event),
      bytes=>frames.push(bytes.subarray(0,3).toString()+bytes.length),controller.signal)
  }
  await assert.rejects(send('binary',Buffer.alloc(2)))
  assert.deepEqual(await send('record.start'),{status:'recording'})
  await send('binary',Buffer.alloc(128))
  assert.deepEqual(await send('record.stop'),{status:'stopped'})
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(frames,['assistant.response','audio.play.start','MIC259','audio.play.end'])
  await send('play.completed',{playback_id:9})
  await assert.rejects(send('record.start'))
  await send('play.completed',{playback_id:1})
  assert.deepEqual(await send('record.start'),{status:'recording'})
  controller.abort()
  await assert.rejects(send('record.start'))
})
