import { cpus, freemem, homedir, hostname, platform, release, totalmem, uptime } from 'node:os'
import { statfs } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { IdentityStore } from '../accounts/index.ts'

export const metricsPath='/api/system/metrics/'
const gb=(v:number)=>Math.round(v/1024**3*100)/100
const percent=(used:number,total:number)=>total>0?Math.min(100,Math.max(0,Math.round(used*1000/total)/10)):null

function ticks() {
  const cores=cpus()
  let idle=0,total=0
  for (const {times} of cores) {
    idle+=times.idle
    total+=times.idle+times.user+times.sys+times.nice+times.irq
  }
  return {idle,total,cores:cores.length}
}

async function sample() {
  const mount=path.parse(homedir()).root
  const start=ticks()
  const [disk]=await Promise.all([statfs(mount),delay(150)])
  const end=ticks(),elapsed=end.total-start.total
  const memory=totalmem(),free=freemem()
  const used=(disk.blocks-disk.bfree)*disk.bsize,available=disk.bavail*disk.bsize
  return {captured_at:new Date().toISOString(),hostname:hostname(),platform:platform()+' '+release(),
    uptime_seconds:Math.floor(uptime()),resources:{
      cpu:{percent:percent(elapsed-(end.idle-start.idle),elapsed),logical_cores:end.cores,physical_cores:null,temperature_c:null},
      memory:{used_gb:gb(memory-free),total_gb:gb(memory),available_gb:gb(free),percent:percent(memory-free,memory)},
      disk:{mount,used_gb:gb(used),total_gb:gb(disk.blocks*disk.bsize),free_gb:gb(available),percent:percent(used,used+available)},
      network:{rx_kbps:null,tx_kbps:null,bytes_recv:null,bytes_sent:null},gpu:null,
    }}
}

let pending:ReturnType<typeof sample>|undefined
export async function systemMetrics(store:IdentityStore,token:string,method:string) {
  if (method!=='GET') return {status:405,data:{}}
  if (!store.authenticated(token,()=>true)) return {status:401,data:{detail:'请先登录'}}
  pending??=sample().finally(()=>{pending=undefined})
  return {status:200,data:await pending}
}
