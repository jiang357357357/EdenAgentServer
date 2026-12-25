import { spawn } from 'node:child_process'
import { randomBytes,timingSafeEqual } from 'node:crypto'
import { existsSync,lstatSync,readFileSync,realpathSync,unlinkSync,writeFileSync } from 'node:fs'
import { dirname,parse,resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { z } from 'zod'
import { proof,type RelayControl } from './external-mobile.ts'

const fields=z.object({origin:z.string().url(),sshHost:z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.-]*$/),
  sshUser:z.string().regex(/^[a-z_][a-z0-9_-]*$/),sshPort:z.number().int().min(1).max(65535).default(22),
  relayPort:z.number().int().min(1024).max(65535).default(44011),identity:z.string().min(1),
  knownHosts:z.string().min(1),hostDeviceId:z.string().default('')})
type Profile=z.infer<typeof fields>
function profile(path:string) {
  const p=fields.parse(JSON.parse(readFileSync(path,'utf8')))
  const url=new URL(p.origin)
  if (url.protocol!=='https:'||url.username||url.password||url.pathname!=='/'||url.search||url.hash||url.port==='0')
    throw Error('中继地址无效')
  return {...p,origin:url.origin}
}
function file(folder:string,name:string) {
  const target=resolve(folder,name),stat=lstatSync(target)
  if (!stat.isFile()||stat.nlink!==1||realpathSync(target)!==target||/["%\r\n]/.test(target)) throw Error('SSH 文件路径异常')
  return target
}
export function tunnelArguments(path:string,port:number,p:Profile) {
  const key=file(dirname(path),p.identity),hosts=file(dirname(path),p.knownHosts).replaceAll('\\','/')
  if (process.platform!=='win32'&&(lstatSync(key).mode&0o077)) throw Error('SSH 私钥权限过宽')
  return ['-F','none','-T','-N','-p',String(p.sshPort),'-l',p.sshUser,'-i',key,'-o','BatchMode=yes',
    '-o','IdentitiesOnly=yes','-o','StrictHostKeyChecking=yes','-o','UserKnownHostsFile="'+hosts+'"',
    '-o','GlobalKnownHostsFile=none','-o','ForwardAgent=no','-o','ExitOnForwardFailure=yes','-o','ServerAliveInterval=15',
    '-o','ServerAliveCountMax=3','-o','ConnectTimeout=8','-R','127.0.0.1:'+p.relayPort+':127.0.0.1:'+port,p.sshHost]
}
async function verify(secret:string,origin:string,signal:AbortSignal) {
  const challenge=randomBytes(32).toString('base64url')
  const response=await fetch(origin+'/api/devices/mobile/relay-proof/?challenge='+challenge,{
    redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(4000)])})
  if (!response.ok||!response.body) return false
  const reader=response.body.getReader()
  let data=''
  try {
    while (data.length<=512) {
      const chunk=await reader.read()
      if (chunk.done) break
      data+=Buffer.from(chunk.value).toString()
    }
  } finally {await reader.cancel()}
  if (data.length>512) return false
  const actual=z.string().regex(/^[a-f0-9]{64}$/).parse(JSON.parse(data).proof)
  const expected=(proof(secret,challenge).data as {proof:string}).proof
  return timingSafeEqual(Buffer.from(actual),Buffer.from(expected))
}
async function tunnel(args:string[],ready:()=>Promise<boolean>,signal:AbortSignal,online:(state:boolean)=>void) {
  const child=spawn('ssh',args,{windowsHide:true,stdio:'ignore',shell:false})
  const stopped=new AbortController()
  const stop=()=>stopped.abort()
  child.once('exit',stop).once('error',stop)
  const combined=AbortSignal.any([signal,stopped.signal])
  try {
    for (let errors=0;errors<4&&!combined.aborted;) {
      await wait(errors?3000:5000,undefined,{signal:combined})
      const up=await ready().catch(()=>false)
      errors=up?0:errors+1
      if (!combined.aborted) online(up)
    }
  } finally {if (!stopped.signal.aborted) child.kill()}
}
export function mobileRelay(path:string,port:number,secret:string,start=tunnel):RelayControl {
  const parts=parse(path)
  const marker=resolve(parts.dir,parts.name+'.enabled')
  if (path===marker||!secret||!Number.isInteger(port)||port<1||port>65535) throw Error('中继参数无效')
  let running:AbortController|undefined
  let phase='disabled'
  function stop() {running?.abort();running=undefined;phase='disabled'}
  async function maintain(p:Profile,signal:AbortSignal) {
    while (!signal.aborted) {
      try {
        await start(tunnelArguments(path,port,p),()=>verify(secret,p.origin,signal),signal,up=>{
          if (!signal.aborted) phase=up?'ready':'connecting'
        })
      } catch { /* Retry only while explicitly enabled. */ }
      if (signal.aborted) return
      phase='error'
      await wait(15000,undefined,{signal}).catch(()=>{})
    }
  }
  let desired:Profile|undefined
  function setEnabled(enabled:boolean) {
    if (!enabled) {
      if (existsSync(marker)) unlinkSync(marker)
      stop();desired=undefined;return
    }
    if (running&&phase!=='error') return
    const p=profile(path)
    tunnelArguments(path,port,p)
    if (!existsSync(marker)) writeFileSync(marker,'',{flag:'wx',mode:0o600})
    stop()
    running=new AbortController()
    desired=p
    phase='connecting'
    void maintain(p,running.signal)
  }
  if (existsSync(marker)) {
    try {setEnabled(true)} catch {phase='error'}
  }
  return {setEnabled,close:stop,status:()=>{
    let p=desired
    try {p??=profile(path)} catch { /* No configured endpoint. */ }
    return {configured:existsSync(path),enabled:!!running,phase,message:phase==='error'?'中继尚未连通，请检查配置与密钥权限':'',
      origin:phase==='ready'?p?.origin:'',configuredOrigin:p?.origin??'',hostDeviceId:p?.hostDeviceId??''}
  }}
}
