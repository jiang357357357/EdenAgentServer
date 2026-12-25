import { timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { join } from 'node:path'
import { jsonValue, type JsonValue } from '@eden/api'
import { failure,reply } from '../../modules/external-service/index.ts'
import { local } from './external-mobile.ts'
import { SharedWorkspaceWorker } from './shared-workspace-worker-runtime.ts'

export const bridgePath=/^\/api\/devices\/shared-workspace\/([A-Za-z0-9.]+)\/$/
export type SharedOptions={
  root:string
  worker:{forToken(token:string):Promise<{routes:Record<string,(params:JsonValue)=>Promise<unknown>>}>}
}
export function sharedBridge(source:string,root:string,dataRoot:string) {
  const worker=new SharedWorkspaceWorker(source,root,dataRoot)
  return {root,worker,close:()=>worker.close()}
}
export async function bridge(req:IncomingMessage,name:string,token:string,body:unknown,options?:SharedOptions) {
  if (req.method!=='POST') return failure(405,'请求方法不允许。')
  if (!options) return failure(503,'共享资料库服务未配置。')
  const provided=req.headers['x-eden-shared-desktop']
  if (!local(req)||typeof provided!=='string'||!/^[a-f0-9]{64}$/.test(provided)) return failure(403,'需要本机桌面授权。')
  const expected=await readFile(join(options.root,'Data','SharedWorkspace','desktop.key'),'utf8').then(v=>v.trim(),()=>'')
  if (!/^[a-f0-9]{64}$/.test(expected)||!timingSafeEqual(Buffer.from(provided),Buffer.from(expected)))
    return failure(403,'共享资料库桌面授权无效。')
  if (!body||typeof body!=='object'||Array.isArray(body)||'sessionId' in body) return failure(400,'共享资料库请求必须使用账号作用域。')
  const method='sharedWorkspace.'+name
  try {
    const account=await options.worker.forToken(token)
    const routes:Record<string,(value:JsonValue)=>Promise<unknown>>=account.routes
    if (!Object.hasOwn(routes,method)) return failure(404,'共享资料库方法不存在。')
    return reply(await routes[method]!(jsonValue.parse(body)))
  } catch {return failure(400,'共享资料库操作失败，请刷新确认操作状态。')}
}
