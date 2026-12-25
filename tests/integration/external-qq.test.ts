import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { WebSocket } from 'ws'
import { MonClient } from '@eden/integrations'
import { qqSharedContextSchema } from '@eden/api'
import { fileTarget } from '../../src/modules/mon/qq-file-delivery.ts'
import { sendNapcatRequest } from '../../src/modules/mon/napcat-transport.ts'
import { fixture } from './external-fixture.ts'
import { append } from '../../src/modules/external-qq/history.ts'

const base='/api/devices/qq_bot/',one=base+'1/'
const qq='123456',peer='234567',device='mock-device'
async function message(ws:WebSocket) {
  const [raw]=await once(ws,'message',{signal:AbortSignal.timeout(5000)})
  return JSON.parse(String(raw))
}
async function pair(source:string,token:string) {
  const ws=new WebSocket(source.replace('http','ws')+'/ws/qq_devices/login/')
  await once(ws,'open')
  ws.send(JSON.stringify({command:'QQBot',subCommand:'register',
    data:{qq_number:qq,pairing_token:token,device_id:device,contacts:[{user_id:peer}]}}))
  return message(ws)
}
function connect(url:string,secret:string) {
  return new WebSocket(url,{headers:{'X-Mon-Device-ID':device,'X-Mon-Device-Credential':secret}})
}
const permit={target_type:'user',target_qq_number:peer,permission_level:'super_admin'}
test('QQ ownership, card preview, duplicate history and automation revisions',async t=>{
  const {call,bob,restart,store}=await fixture(t)
  store.transaction(db=>db.prepare("UPDATE characters_character SET avatar=? WHERE id=1").run('characters/avatars/role 1.png'))
  assert.equal((await call(base+'create/',{bot_id:qq},'')).status,401)
  assert.equal((await call(base+'create/',{bot_id:qq,assistant:2})).status,400)
  assert.equal((await call(base+'create/',{bot_id:qq,assistant:1})).status,201)
  const profile=(await call(base+'?owner_only=true')).data.data[0]
  assert.equal(profile.character_avatar_url,'/media/characters/avatars/role%201.png')
  assert.equal('bound_avatar' in profile,false)
  assert.equal((await call(one,undefined,bob)).status,404)
  assert.equal((await call(one+'access-rule/',permit)).status,200)
  const incoming={user_id:peer,message_id:'1000',message_type:'private',plain_text:'test',bot_id:qq}
  for (let i=0;i<2;i++) assert.equal((await call(base+'nonebot/message/store/',incoming)).status,200)
  restart()
  assert.equal((await call(one+'messages/')).data.data.messages.length,1)
  assert.equal((await call(one+'actions/')).data.data.count,161)
  const style={layout:'classic',accent_color:'#acdeaa',background_color:'#eeeeee',hero_color:'#333333',image_source:'none'}
  assert.equal((await call(one+'card-preview/',{kind:'reply',style})).data.data.page_count,1)
  const expected_version=(await call(one+'automation/')).data.data.rules_version
  const rules=[{name:'auto',enabled:true,kind:'poke_reply',target_type:'user',target_id:peer,options:{message:'hello'}}]
  assert.equal((await call(one+'automation/',{expected_version,rules},undefined,'PUT')).status,200)
  assert.equal((await call(one+'automation/',{expected_version,rules},undefined,'PUT')).status,409)
  assert.equal((await call(one+'delete/',{},undefined,'DELETE')).status,200)
})

test('QQ help filters commands and usages by scope and ACL and retains text when rendering fails',async t=>{
  const {call,source,store}=await fixture(t)
  const token=(await call(base+'pairing/create/',{})).data.data.token
  const {bot_url,device_credential}=(await pair(source,token)).data
  const ws=connect(bot_url,device_credential)
  t.after(()=>ws.terminate())
  await message(ws)
  let n=0
  async function ask(args='',group_id='') {
    const request_id='guide'+(++n)
    ws.send(JSON.stringify({command:'qqCommand',data:{name:'help',arguments:args,group_id,user_id:peer,
      request_id,device_id:device,device_credential}}))
    const {data}=await message(ws)
    assert.equal(data.request_id,request_id)
    return data
  }
  const grant=async(permission_level:string)=>assert.equal((await call(one+'access-rule/',{...permit,permission_level})).status,200)
  await grant('allowed')
  const simple=await ask()
  assert.match(simple.content,/日常对话/)
  assert.doesNotMatch(simple.content,/记忆|QQ操作|权限|切换/)
  assert.equal(simple.images_base64.length,1)
  const png=Buffer.from(simple.images_base64[0],'base64')
  assert.ok(png.length<=1500000)
  assert.equal(png.subarray(0,8).toString('hex'),'89504e470d0a1a0a')
  assert.doesNotMatch((await ask('/语音')).content,/语音 开启/)
  assert.equal((await ask('QQ操作')).content,(await ask('未知')).content)
  assert.match((await ask('','345678')).content,/群聊摘要/)
  await grant('admin')
  assert.match((await ask('语音')).content,/语音 开启/)
  assert.doesNotMatch((await ask()).content,/QQ操作|权限/)
  await grant('super_admin')
  assert.match((await ask('QQ')).content,/QQ操作/)
  assert.match((await ask('发动态')).content,/仅自己/)
  assert.doesNotMatch((await ask('','345678')).content,/QQ操作|说说/)
  store.transaction(db=>db.prepare('UPDATE qq_bot SET card_style=? WHERE id=1').run('{"accent_color":"bad"}'))
  const fallback=await ask()
  assert.equal(fallback.images_base64,undefined)
  assert.match(fallback.content,/智能体管理/)
  assert.match(fallback.content,/QQ自动化/)
  ws.close()
})
test('QQ service restart allows BotCore to resume with the existing credentials',async t=>{
  const api=await fixture(t)
  const token=(await api.call(base+'pairing/create/',{})).data.data.token
  const {bot_url,device_credential}=(await pair(api.source,token)).data
  for (let i=0;i<2;i++) {
    const ws=connect(bot_url,device_credential)
    assert.equal((await message(ws)).subCommand,'confirm')
    const closed=once(ws,'close')
    api.restart()
    assert.equal((await closed)[0],1012)
  }
  const ws=connect(bot_url,device_credential)
  assert.equal((await message(ws)).subCommand,'confirm')
  ws.send(JSON.stringify({command:'ping',data:{}}))
  assert.equal((await message(ws)).command,'pong')
  ws.close()
})
test('QQ single use pairing, channel replacement, real MonClient target, file ack and signed action',async t=>{
  const identity={secret:'mock-only',coreBaseUrl:'',userId:'1'}
  const {call,bob,source,alice}=await fixture(t,{qqIdentity:identity})
  const token=(await call(base+'pairing/create/',{})).data.data.token
  const paired=await pair(source,token)
  assert.equal(paired.subCommand,'success')
  assert.equal((await pair(source,token)).subCommand,'error')
  assert.equal((await pair(source,(await call(base+'pairing/create/',{},bob)).data.data.token)).subCommand,'error')
  const {bot_url,device_credential}=paired.data
  const bad=connect(bot_url,'invalid-credential')
  assert.equal((await once(bad,'close'))[0],4401)
  const previous=connect(bot_url,device_credential)
  assert.equal((await message(previous)).subCommand,'confirm')
  const closed=once(previous,'close')
  const ws=connect(bot_url,device_credential)
  assert.equal((await message(ws)).subCommand,'confirm')
  assert.equal((await closed)[0],4409)
  const mapped=message(ws)
  await call(one+'access-rule/',permit)
  assert.deepEqual((await mapped).data.contacts,[peer])
  const client=new MonClient(source,alice),signal=AbortSignal.timeout(10000)
  assert.equal((await fileTarget(client,signal,{bot:'1',number:peer})).botQq,qq)
  assert.equal((await fileTarget(client,signal)).online,true)
  const phases:string[]=[]
  ws.on('message',raw=>{
    const {command,data}=JSON.parse(String(raw))
    if (command==='sendMessageHost') {
      phases.push(data.file_phase)
      if (data.file_phase==='finish') ws.send(JSON.stringify({command:'sendMessageBot',subCommand:'success',
        data:{...data,status:'sent',api:'upload_private_file'}}))
    }
    if (command==='napcatActionHost') ws.send(JSON.stringify({command:'napcatActionBot',subCommand:'success',
      data:{...data,device_id:device,device_credential,status:'success',result:{version:'mock'}}}))
  })
  const bytes=Buffer.alloc(100000)
  const body={request_id:'upload-1',target_type:'friend',bot_qq:qq,target_qq_number:peer,filename:'example.txt',
    sha256:createHash('sha256').update(bytes).digest('hex'),byte_length:bytes.length,content_base64:bytes.toString('base64')}
  assert.equal((await call(one+'send-file/',{...body,byte_length:1})).status,400)
  assert.equal((await call(one+'send-file/',body)).data.data.confirmed,true)
  assert.deepEqual(phases,['start','chunk','chunk','finish'])
  const params={action:'get_version_info',params:{},request_id:'info'}
  assert.equal((await call(one+'actions/execute/',{...params,mode:'write'})).status,403)
  const result=await sendNapcatRequest({identity,baseUrl:source,path:base+'actions/execute/',resource:'mock',
    qqContext:{session_id:'test',contact_qq:peer,bot_qq:qq}},params,signal)
  assert.equal(result.status,'success')
  ws.close()
  await once(ws,'close')
  assert.equal((await call(one)).data.data.status,'offline')
})
test('QQ mode, permission and status commands return only confirmed Chinese settings',async t=>{
  let mode='takeover'
  let available=false
  let onCheck=()=>{}
  let approval:unknown={resolved:false,reason:'none'}
  const {call,source,store}=await fixture(t,{qqBridge:()=>({
    availability:async()=>{onCheck();return {available,character_id:'1'}},
    cancelGroupInput:async()=>({cancelled:false}),
    permissionMode:(raw:unknown)=>{
      const next=(raw as {mode?:string}).mode
      if (next&&next!=='full_access') mode=next
      return {mode}
    },
    submit:async()=>({}),status:()=>({}),resolvePermission:()=>approval,stage:async()=>({}),upload:async()=>({}),
  })})
  const token=(await call(base+'pairing/create/',{})).data.data.token
  const {bot_url,device_credential}=(await pair(source,token)).data
  const group='333333'
  await call(one+'access-rule/',permit)
  await call(one+'access-rule/',{target_type:'group',target_qq_number:group,permission_level:'allowed'})
  const ws=connect(bot_url,device_credential)
  t.after(()=>ws.terminate())
  await message(ws)
  let n=0
  async function ask(name:string,args='',group_id='',status='success',reply_to_id='') {
    const request_id='settings'+(++n)
    ws.send(JSON.stringify({command:'qqCommand',data:{name,arguments:args,group_id,user_id:peer,reply_to_id,
      request_id,device_id:device,device_credential}}))
    const {data}=await message(ws)
    assert.equal(data.request_id,request_id)
    assert.equal(data.status,status,data.content)
    return data.content
  }
  assert.match(await ask('模式','智能体','','failed'),/绑定角色/)
  assert.equal((await call(one+'update/',{assistant:1,character:1},undefined,'PUT')).status,200)
  assert.match(await ask('模式','智能体','','failed'),/没有可用模型/)
  assert.match(await ask('模式','智能体',group,'failed'),/没有可用模型/)
  assert.match(await ask('模式'),/普通模式/)
  assert.match(await ask('审批','同意','','failed'),/引用/)
  store.transaction(db=>append(db,1,peer,false,'assistant','approval',
    {permission_request_id:'055d4354-b38e-49a6-89da-823b8d54bbc8'},'900'))
  assert.match(await ask('审批','同意','','failed','900'),/已处理/)
  approval={}
  assert.match(await ask('审批','同意','','unknown','900'),/未确认/)
  approval={resolved:true,decision:'allow'}
  assert.equal(await ask('审批','同意','','success','900'),'已同意该请求。')
  assert.match(await ask('取消','',group,'failed','888'),/没有可取消/)
  assert.match(await ask('语音','无效','','failed'),/语音 开启/)
  assert.match(await ask('QQ能力'),/下一页/)
  assert.match(await ask('QQ能力','查询 2'),/查询 2\//)
  assert.match(await ask('QQ能力','send_like'),/user_id.*（必填）/)
  assert.match(await ask('QQ自动化'),/^自动化规则共/)
  assert.match(await ask('QQ事件'),/没有匹配/)
  assert.match(await ask('QQ操作','send_like {','','failed'),/参数格式/)
  assert.match(await ask('QQ操作','send_like []','','failed'),/命令参数无效/)
  for (const status of ['published','unknown']) {
    ws.send(JSON.stringify({command:'qqCommand',data:{name:'说说',arguments:'fixture',user_id:peer,
      request_id:'post-'+status,device_id:device,device_credential}}))
    const post=await message(ws)
    assert.equal(post.command,'qzonePublishHost')
    ws.send(JSON.stringify({command:'qzonePublishBot',subCommand:'success',
      data:{request_id:post.data.request_id,device_id:device,device_credential,status}}))
    const {data}=await message(ws)
    assert.equal(data.status,status==='published'?'success':'unknown')
    assert.equal(data.content,status==='published'?'说说已发布。':'未确认执行结果，请先核对状态。')
  }
  available=true
  onCheck=()=>store.transaction(db=>{db.exec('UPDATE qq_bot SET assistant_id=NULL,character_id=NULL WHERE id=1')})
  assert.match(await ask('模式','智能体','','failed'),/绑定已变更/)
  assert.match(await ask('模式'),/普通模式/)
  onCheck=()=>{}
  assert.equal((await call(one+'update/',{assistant:1,character:1},undefined,'PUT')).status,200)
  assert.equal(await ask('模式','智能体'),'已开启当前私聊智能体模式。')
  assert.equal(await ask('模式','查看'),'当前私聊使用智能体模式。')
  assert.equal(await ask('状态'),'当前私聊使用智能体模式。审批权限为命令审批。')
  assert.equal(await ask('权限','受限审批'),'当前私聊审批权限为受限审批。')
  assert.equal(await ask('权限','完全访问','','failed'),'审批设置未确认')
  assert.equal(await ask('权限'),'当前私聊审批权限为受限审批。')
  assert.equal(await ask('模式','智能体',group),'已开启本群智能体模式。')
  assert.equal(await ask('模式','普通',group),'已关闭本群智能体模式。')
  assert.equal(await ask('模式','',group),'本群使用普通模式。')
  const state=(await call(one+'agent-settings/?scope=user&target_qq='+peer)).data.data
  assert.equal(state.enabled,true)
  assert.equal(state.protocol,'qq-agent-settings.v1')
  assert.ok(state.version)
})
test('BotCore controls and attachments respect mode, ACL, current owner and revocation',async t=>{
  const requests:unknown[]=[]
  const bridge={
    availability:async()=>({available:true,character_id:'1'}),
    submit:async(raw:unknown)=>{requests.push(raw);return {input_id:'test-input'}},
    status:()=>({status:'completed',text:'agent'}),permissionMode:()=>({mode:'restricted'}),
    resolvePermission:()=>({}),stage:async()=>({}),upload:async()=>({
      blobId:'055d4354-b38e-49a6-89da-823b8d54bbc8',filename:'readme.txt',mime:'text/plain'}),
  }
  const {call,source}=await fixture(t,{qqBridge:user=>user===1?bridge:undefined,
    qqNormal:async v=>({content:'normal-'+v.user})})
  const token=(await call(base+'pairing/create/',{})).data.data.token
  const {bot_url,device_credential}=(await pair(source,token)).data
  await call(one+'access-rule/',permit)
  assert.equal((await call(one+'update/',{assistant:1,character:1},undefined,'PUT')).status,200)
  const ws=connect(bot_url,device_credential)
  await message(ws)
  function send(command:string,data:unknown) {ws.send(JSON.stringify({command,data}))}
  const auth={device_id:device,device_credential}
  const control={name:'帮助',user_id:peer,request_id:'help'}
  send('qqCommand',control)
  assert.equal((await message(ws)).subCommand,'error')
  send('qqCommand',{...control,...auth})
  assert.equal((await message(ws)).data.status,'success')
  const chat={request_id:'1',qq_number:peer,content:'hello'}
  send('chat',chat)
  assert.equal((await message(ws)).data.content,'normal-1')
  assert.equal(requests.length,0)
  const target={scope:'user',target_qq:peer}
  const state=(await call(one+'agent-settings/?scope=user&target_qq='+peer)).data.data
  const input={...target,setting:'enabled',value:true,expected_version:state.version}
  assert.equal((await call(one+'agent-settings/',input,undefined,'PUT')).status,200)
  assert.equal((await call(one+'agent-settings/',input,undefined,'PUT')).status,409)
  const upload_id='a'.repeat(32)
  send('fileUpload',{phase:'start',upload_id,filename:'readme.txt',size:1,request_id:'2',
    message_id:'202',sha256:createHash('sha256').update('a').digest('hex'),qq_number:peer})
  send('fileUpload',{phase:'chunk',upload_id,content_base64:'YQ=='})
  send('fileUpload',{phase:'finish',upload_id})
  send('chat',{...chat,request_id:'2',metadata:{onebot_message_id:'202',file_upload_ids:[upload_id]}})
  assert.equal((await message(ws)).data.content,'agent')
  assert.equal(requests.length,1)
  const submitted=requests[0] as {user_id:string;attachments:unknown[]}
  assert.equal(submitted.user_id,'1')
  assert.equal(submitted.attachments.length,1)
  const group='333333'
  const mapped=message(ws)
  await call(one+'access-rule/',{target_type:'group',target_qq_number:group,permission_level:'allowed'})
  await mapped
  const rules=[{name:'group',kind:'group_agent',enabled:true,target_type:'group',target_id:group,options:{}}]
  assert.equal((await call(one+'automation/',{rules},undefined,'PUT')).status,200)
  const groupChat={...chat,qq_number:group,is_group:true,request_id:'in-group',metadata:{sender_user_id:peer}}
  send('chat',groupChat)
  assert.equal((await message(ws)).data.content,'normal-1')
  send('chat',{...groupChat,request_id:'mention',metadata:{...groupChat.metadata,to_me:true}})
  assert.equal((await message(ws)).data.content,'agent')
  const shared=requests[1] as {context:unknown;allow_actions:boolean}
  assert.equal(qqSharedContextSchema.parse(shared.context).operator_qq,peer)
  assert.equal(shared.allow_actions,false)
  const event={...auth,event_id:'test-notice',event:{self_id:qq,post_type:'notice',notice_type:'notify',user_id:peer}}
  for (const status of ['stored','duplicate']) {
    send('napcatEvent',event)
    assert.equal((await message(ws)).data.status,status)
  }
  const changed=message(ws)
  await call(one+'access-rule/',{...permit,permission_level:'blocked'})
  await changed
  send('chat',{...chat,request_id:'3'})
  assert.equal((await message(ws)).subCommand,'error')
  send('chat',{...groupChat,request_id:'blocked-mention',metadata:{...groupChat.metadata,to_me:true}})
  assert.equal((await message(ws)).subCommand,'error')
  assert.equal(requests.length,2)
  ws.close()
  await once(ws,'close')
})
test('QQ automation validates the source, deduplicates events, and does not replay stale requests',async t=>{
  const {call,source}=await fixture(t)
  const token=(await call(base+'pairing/create/',{})).data.data.token
  const {bot_url,device_credential}=(await pair(source,token)).data
  const auth={device_id:device,device_credential}
  await call(one+'access-rule/',permit)
  await call(one+'update/',{character:1},undefined,'PUT')
  const ws=connect(bot_url,device_credential)
  await message(ws)
  const seen:string[]=[]
  ws.on('message',raw=>{
    const {command,data}=JSON.parse(String(raw))
    if (command==='napcatActionHost') {
      seen.push(data.action)
      ws.send(JSON.stringify({command:'napcatActionBot',subCommand:'success',data:{...auth,
        action:data.action,request_id:data.request_id,status:'success'}}))
    }
    if (command==='sendMessageHost') {
      seen.push(data.content)
      ws.send(JSON.stringify({command:'sendMessageBot',subCommand:'success',data:{...data,status:'sent'}}))
    }
  })
  const rules=[
    {kind:'profile_sync',name:'profile',enabled:true,target_type:'account',target_id:qq,options:{fields:['nickname']}},
    {kind:'poke_reply',name:'poke',enabled:true,target_type:'user',target_id:peer,cooldown_seconds:0,options:{message:'hi {user_id}'}},
  ]
  assert.equal((await call(one+'automation/',{rules},undefined,'PUT')).status,200)
  const event={self_id:qq,post_type:'notice',notice_type:'notify',sub_type:'poke',target_id:qq,user_id:peer}
  for (const [event_id,time] of [['recent',Date.now()/1000],['recent',Date.now()/1000],['stale',1]]) {
    ws.send(JSON.stringify({command:'napcatEvent',data:{...auth,event_id,event:{...event,time}}}))
  }
  let items=[]
  for (let i=0;i<50;i++) {
    const result=await call(one+'events/?type=notify')
    items=result.data.data.items
    if (items.length===2&&items[1].automation[0]?.status==='success') break
    await new Promise(resolve=>setTimeout(resolve,20))
  }
  assert.equal(items.length,2)
  assert.equal(items[1].automation[0].status,'success')
  assert.deepEqual(seen,['set_qq_profile','hi '+peer])
  ws.close()
  await once(ws,'close')
})
