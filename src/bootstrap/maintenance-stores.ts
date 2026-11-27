import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { EdenDatabase } from '@eden/store'
import { accountKey } from '../modules/accounts/index.ts'
import { assertLocalPath, readMaintenance } from '../modules/maintenance/index.ts'
import { openRuntime, type RuntimeScope } from './runtime-scope.ts'
import type { ServerConfig } from './config.ts'

export function maintenanceContext(config: ServerConfig) {
  const root = config.monWorkspaceRoot, marker = readMaintenance(root)
  if (!root || !marker) throw new Error('维护启动需要当前安装的有效维护标记')
  const realms = path.join(root, 'Data', 'Agent', 'realms')
  if (config.origin !== 'mon' || path.resolve(config.dataRoot) !== path.join(realms, 'mon')) throw new Error('安装维护由当前伊甸园宿主统一接管两个世界')
  assertLocalPath(config.dataRoot)
  if (config.os) {
    const relative = path.relative(path.join(root, 'Data', 'Os', 'DB'), config.os.databasePath)
    if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) throw new Error('本地能力数据库超出事务备份范围，请使用完整包升级')
    assertLocalPath(config.os.databasePath)
  }
  return { root, marker }
}

function checkDatabase(filename: string, origin: 'mon' | 'local') {
  assertLocalPath(filename)
  const db = new EdenDatabase(filename, origin)
  try {
    const result = db.connection.prepare('PRAGMA quick_check').all()
    if (result.some(row => Object.values(row)[0] !== 'ok')) throw new Error('Agent 数据库完整性校验失败')
  } finally { db.close() }
}

async function openAccount(config: ServerConfig, origin: 'mon' | 'local', accountRoot: string, directory: string) {
  const storage = path.join(accountRoot, 'storage'), filename = path.join(storage, 'eden-agent.db')
  if (!existsSync(filename)) return undefined
  checkDatabase(filename, origin)
  const account = JSON.parse(readFileSync(path.join(accountRoot, 'account.json'), 'utf8'))
  if (typeof account.userId !== 'string' || !account.userId || account.userId.length > 128 || typeof account.coreBaseUrl !== 'string' || account.key !== accountKey(account.coreBaseUrl, account.userId) || createHash('sha256').update(account.key).digest('hex') !== directory) throw new Error('维护账户目录身份不匹配')
  return openRuntime({ ...config, origin, account, dataRoot: storage, databasePath: filename,
    defaultWorkspaceRoot: path.join(accountRoot, 'workspace'), systemSkillRoots: [path.join(accountRoot, 'skills')], monIdentity: undefined })
}

async function openRealm(config: ServerConfig, root: string, origin: 'mon' | 'local', runtimes: RuntimeScope[]) {
  const dataRoot = path.join(root, 'Data', 'Agent', 'realms', origin), legacy = path.join(dataRoot, 'eden-agent.db')
  if (existsSync(legacy)) checkDatabase(legacy, origin)
  if (origin === 'local') runtimes.push(await openRuntime({ ...config, origin, account: undefined, monIdentity: undefined,
    os: undefined, dataRoot, databasePath: legacy, defaultWorkspaceRoot: path.join(dataRoot, 'workspace') }))
  const accounts = path.join(dataRoot, 'accounts')
  if (!existsSync(accounts)) return
  assertLocalPath(accounts)
  for (const entry of readdirSync(accounts, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue
    const runtime = await openAccount(config, origin, path.join(accounts, entry.name), entry.name)
    if (runtime) runtimes.push(runtime)
  }
}

export async function openMaintenanceStores(config: ServerConfig, root: string): Promise<RuntimeScope[]> {
  config = { ...config, maintenance: true }
  const runtimes: RuntimeScope[] = []
  try {
    for (const origin of ['mon', 'local'] as const) await openRealm(config, root, origin, runtimes)
    return runtimes
  } catch (error) { for (const runtime of runtimes.reverse()) await runtime.close(); throw error }
}
