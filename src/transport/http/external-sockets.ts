import type { StartupVideo } from './external-esp-video.ts'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer } from 'ws'
import type { IdentityStore } from '../../modules/accounts/index.ts'
import type { DeviceFactory } from '../../modules/external-devices/index.ts'
import { EspGateway, espRoute } from './external-esp.ts'
import { GeneralGateway, generalRoute, type GeneralDispatch } from './external-general.ts'
import { mobileVoicePath, MobileVoiceGateway, relayControl, relaySettings, type RelayControl, type VoiceFactory } from './external-mobile.ts'
import type { SharedOptions } from './external-shared.ts'
import type { MailDelivery } from '../../modules/external-mail/index.ts'
import type { OsTools } from '../../modules/os/index.ts'
import { bindLocalGateway, failure } from '../../modules/external-service/index.ts'
import { qqPath } from '../../modules/external-qq/index.ts'
import { espPath } from './external-esp.ts'

import { QqGateway,qqRoute } from './external-qq.ts'
import type { QqOptions } from './external-qq-http.ts'
export type ExternalOptions=QqOptions & {secretKey:string;publicBase?:string;device?:DeviceFactory;startupVideo?:StartupVideo;voice?:VoiceFactory;relay?:RelayControl;
  dispatch?:GeneralDispatch;shared?:SharedOptions;mail?:MailDelivery;music?:Pick<OsTools,'call'>}
const active=new WeakMap<IdentityStore,{qq:QqGateway;esp:EspGateway;options:ExternalOptions}>()
export function externalServices(store:IdentityStore) {return active.get(store)}

export function createExternalSockets(store:IdentityStore,options:ExternalOptions) {
  if (!options.secretKey||active.has(store)) throw new Error('外部服务需要唯一实例和服务密钥')
  const esp=new EspGateway(store,options.secretKey,options.publicBase??store.source,options.device,options.startupVideo)
  const mobile=new MobileVoiceGateway(store,options.voice)
  const general=new GeneralGateway(store,options.dispatch)
  const qq=new QqGateway(store,options,options.publicBase??store.source)
  const bots=new WebSocketServer({noServer:true,maxPayload:8*1024*1024,perMessageDeflate:false})
  const sockets=new WebSocketServer({noServer:true,maxPayload:256*1024,perMessageDeflate:false})
  active.set(store,{qq,esp,options})
  const unbind = bindLocalGateway(store,async (token,method,url,body) => {
    if (url.pathname===relaySettings) return relayControl(method,body,options.relay)
    if (qqPath.test(url.pathname)) return qq.http.local(method,url,body,token)
    if (!espPath(url.pathname)) return failure(404,'业务接口不存在')
    if (Buffer.byteLength(JSON.stringify(body??{}))>1048576) return failure(413,'请求体过大')
    return await esp.http(token,method,url,body) ?? failure(401,'登录已失效')
  })
  let closed=false
  function upgrade(req:IncomingMessage,socket:Duplex,head:Buffer) {
    const path=req.url?.split('?')[0]??''
    const handler=qqRoute.test(path)?qq:path===mobileVoicePath?mobile:espRoute.test(path)?esp:generalRoute.test(path)?general:null
    if (closed||!handler) return false
    const url=new URL(req.url!,store.source)
    if (url.pathname!==path) {socket.destroy();return true}
    const server=handler===qq?bots:sockets
    server.handleUpgrade(req,socket,head,ws=>{
      ws.on('error',()=>ws.terminate())
      try {handler.accept(ws,req,url)} catch {ws.close(1011)}
    })
    return true
  }
  function close() {
    if (closed) return
    closed=true
    active.delete(store)
    unbind()
    options.relay?.close()
    for (const ws of sockets.clients) ws.terminate()
    esp.parking.close()
    qq.close()
    for (const ws of bots.clients) ws.terminate()
    bots.close()
    sockets.close()
  }
  return {upgrade,close}
}
