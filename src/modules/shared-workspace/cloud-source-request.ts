import type { SharedLanOwner } from './lan-owner.ts'

export async function requestCloudSource(owner: SharedLanOwner, hostDeviceId: string, method: string, route: string, body?: unknown) {
  if (owner.posture.read().mode !== 'cloud') throw new Error('请切换到云主机共享后操作云端源目录')
  const runtime = await owner.ensure()
  const host = (await runtime.hosts()).hosts.find(item => item.deviceId === hostDeviceId)
  if (!host?.dedicated || host.local || !host.canManage || !host.reachable) throw new Error('只能管理当前已连接且已授权的云主机目录')
  if (!route.endsWith('/members') && host.directorySources !== true)
    throw new Error('云主机共享服务需要更新，当前版本不支持云端源目录；现有资料和同步不会被改写')
  if (route === 'directories/create' && host.directoryCreate !== true)
    throw new Error('云主机共享服务需要更新，当前版本尚不支持新建文件夹；请选择已有文件夹或更新共享服务')
  return runtime.hostRequest(hostDeviceId, method, route, body)
}
