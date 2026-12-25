import { get } from 'node:https'
import type { IncomingMessage } from 'node:http'
import { publicEndpoint } from '../../modules/mon/index.ts'
import { deviceFrames, defaultVideoRuntimeRoot } from '../../modules/video/index.ts'
import type { StartupVideo } from './external-esp-video.ts'

async function download(source:string,signal:AbortSignal) {
  const url=new URL(source)
  if (url.protocol!=='https:'||url.username||url.password||url.port) throw Error('开机视频需要公网 HTTPS 地址')
  const pinned=await publicEndpoint(url)
  signal.throwIfAborted()
  const response=await new Promise<IncomingMessage>((resolve,reject)=>{
    get(url,{agent:false,signal,family:pinned.family,
      lookup:(_host,_opts,callback)=>callback(null,pinned.address,pinned.family)},resolve).once('error',reject)
  })
  const limit=24*1024*1024
  if (response.statusCode!==200||Number(response.headers['content-length'])>limit) {
    response.destroy()
    throw Error('无法下载开机视频')
  }
  const chunks:Buffer[]=[]
  let size=0
  for await (const chunk of response) {
    size+=chunk.length
    if (size>limit) throw Error('开机视频过大')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

export function deviceVideo(root=defaultVideoRuntimeRoot()):StartupVideo {
  let busy=false
  return async(source,params,signal)=>{
    if (busy) throw Error('正在传输开机视频')
    busy=true
    const release=()=>{ busy=false }
    try {
      const bytes=await download(source,AbortSignal.any([signal,AbortSignal.timeout(15000)]))
      const result=await deviceFrames(root,bytes,params,signal)
      signal.throwIfAborted()
      // VideoTransfer always aborts on completion, disconnect or a failed screen handshake.
      signal.addEventListener('abort',release,{once:true})
      return result
    } catch (error) { release(); throw error }
  }
}
