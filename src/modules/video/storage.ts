import path from 'node:path'
import os from 'node:os'

/** Windows media tools require short working paths; originals remain in account-owned Blob storage. */
export function videoStorageLocation(dataRoot: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env) {
  if (platform !== 'win32') return { root: path.join(dataRoot, 'video-context'), namespace: undefined }
  return { root: path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Eden', 'VideoCache'), namespace: path.resolve(dataRoot) }
}
