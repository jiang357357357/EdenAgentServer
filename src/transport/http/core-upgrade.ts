import { businessSocket } from './business-socket.ts'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { createExternalSockets, type ExternalOptions } from './external-sockets.ts'
import type { AccountRuntimes } from '../../bootstrap/account-runtimes.ts'
import { mobileRecognition } from './mobile-recognition.ts'
import { deviceVideo } from './device-video.ts'
import { mobileRelay } from './external-relay.ts'
import { WebSocketServer } from 'ws'
import type { IdentityStore } from '../../modules/accounts/index.ts'
import { recognitionProfile } from '../../modules/mon/index.ts'
import { startRecognition } from '../../modules/voice/index.ts'
import { maintenanceActive } from '../../modules/maintenance/index.ts'
import type { ServerConfig } from '../../bootstrap/config.ts'

export function coreUpgrades(http:Server,store:IdentityStore,config:ServerConfig,runtimes?:AccountRuntimes,
  music?:ExternalOptions['music'],shared?:ExternalOptions['shared'],
  bindings:Pick<ExternalOptions,'qqIdentity'|'qqBridge'|'device'>={}, unified=false) {
  const env = config.coreEnvFile ? parseEnv(readFileSync(config.coreEnvFile,'utf8')) : {}
  const secretKey = env.EDEN_AGENT_DEVICE_SECRET ?? env.MONCORE_DJANGO_SECRET_KEY
  if (shared && !secretKey) throw new Error('共享资料库接管缺少服务密钥')
  const port=(http.address() as AddressInfo).port
  const publicBase = config.deviceBase ?? 'http://127.0.0.1:'+port
  const external = secretKey ? createExternalSockets(store,{...bindings,secretKey,publicBase,
    startupVideo:deviceVideo(config.videoRuntimeRoot),
    ...(config.mobileRelayProfile ? {relay:mobileRelay(config.mobileRelayProfile,port,secretKey)} : {}),
    ...(music ? {music} : {}),
    ...(shared ? {shared} : {}),
    ...(runtimes ? {voice:mobileRecognition(store,runtimes)} : {})}) : undefined
  const connected = new Set<Duplex>()
  const stt = new WebSocketServer({noServer:true,maxPayload:2*1024*1024,perMessageDeflate:false})
  let closed = false
  http.on('upgrade',(req,socket,head)=>{
    if (unified && !businessSocket(req.url)) return
    socket.on('error',()=>socket.destroy())
    try {
      if (closed || maintenanceActive(config.monWorkspaceRoot)) return socket.destroy()
      if (req.headers.origin && !config.allowedOrigins.includes(req.headers.origin)) return socket.destroy()
      if (external?.upgrade(req,socket,head)) {
        if (!socket.destroyed) {
          connected.add(socket)
          socket.once('close',()=>connected.delete(socket))
        }
        return
      }
      if (!/^\/ws\/stt\/realtime\/?(?:\?|$)/.test(req.url ?? '')) return socket.destroy()
      if (stt.clients.size>=4) return socket.destroy()
      const token = new URL(req.url!,'http://localhost').searchParams.get('token') ?? ''
      const owner = store.authenticated(token,(_,user)=>user)
      if (!owner) return socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      stt.handleUpgrade(req,socket,head,client=>{
        startRecognition(client,async id=>{
          const result = store.authenticated(token,(db,user)=>user===owner ? recognitionProfile(db,user,id) : undefined)
          if (!result) throw new Error('账号已切换')
          return result
        })
      })
    } catch { socket.destroy() }
  })
  return {
    busy:()=>stt.clients.size+connected.size,
    close(){
      closed = true
      external?.close()
      for (const socket of connected) socket.destroy()
      for (const client of stt.clients) client.terminate()
      stt.close()
    },
  }
}
