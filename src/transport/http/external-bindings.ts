import { randomUUID } from 'node:crypto'
import { serviceSignature,type MonServiceIdentity } from '@eden/integrations'
import type { AccountRuntimes } from '../../bootstrap/account-runtimes.ts'
import { audioAdapter,recording,type Speech } from './external-esp-audio.ts'
import type { IdentityStore } from '../../modules/accounts/index.ts'
import type { ExternalOptions } from './external-sockets.ts'

/** Internal Agent port, never the public device base or a request-supplied Host. */
export function voiceClient(identity:MonServiceIdentity,port:number) {
  if (!Number.isInteger(port)||port<1||port>65535) throw Error('Agent 监听端口无效')
  const path='/internal/channels/voice'
  const send=async(raw:unknown,signal?:AbortSignal)=>{
    const body=Buffer.from(JSON.stringify(raw)),nonce=randomUUID(),time=String(Math.floor(Date.now()/1000))
    const signature=serviceSignature(identity.secret,'moncore','voice:submit',time,nonce,path,body)
    const result=await fetch('http://127.0.0.1:'+port+path,{method:'POST',redirect:'error',body,
      headers:{'content-type':'application/json','x-mon-service-id':'moncore','x-mon-service-scope':'voice:submit',
        'x-mon-service-timestamp':time,'x-mon-service-nonce':nonce,'x-mon-service-signature':signature},
      signal:signal?AbortSignal.any([signal,AbortSignal.timeout(30000)]):AbortSignal.timeout(30000)})
    if (!result.ok) {await result.body?.cancel();throw Error('Agent 未接受设备任务')}
    return await result.json()
  }
  return {tasks:send,dispatch:send}
}
export async function externalBindings(runtimes:AccountRuntimes,identity:MonServiceIdentity,agentPort:number,store:IdentityStore,speech?:Speech)
  :Promise<Pick<ExternalOptions,'qqIdentity'|'qqBridge'|'device'>> {
  const account=runtimes.serviceAccount()
  if (!account||account.userId!==identity.userId||account.coreBaseUrl!==identity.coreBaseUrl) throw Error('设备服务身份不匹配')
  const runtime=await runtimes.get(account)
  const voice=voiceClient(identity,agentPort)
  const device={...voice,media:audioAdapter(voice.dispatch,recording(store),speech)}
  return {qqIdentity:identity,qqBridge:id=>String(id)===account.userId?runtime.services.qqChannelBridge:undefined,
    device:id=>String(id)===account.userId?device:undefined}
}
