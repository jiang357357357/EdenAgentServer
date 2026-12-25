import { agentDatabase } from '@eden/store'
import { monServiceConfig } from './mon-service-config.ts'
import { workspaceAccountFile } from './workspace-account.ts'
import { verifyServiceSchema } from '../modules/accounts/index.ts'
import { monServiceIdentity } from './mon-identity.ts'
import type { MonServiceIdentity } from '@eden/integrations'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync, renameSync } from 'node:fs'
import { z } from 'zod'
import { runtimeOriginSchema, configuredModelSchema } from '@eden/api'
import type { RuntimeOrigin } from '@eden/api'
import type { RuntimeModel } from '@eden/runtime-pi'
import { configuredExternalCommandSandbox } from '@eden/execution'
import { webConfig, type WebConfig } from '../modules/web/index.ts'
import { workspaceIdentity } from './workspace-identity.ts'
import { osConfig, workspaceForLocalCapabilities } from './os-config.ts'
import type { OsConfig } from '../modules/os/index.ts'
import { IdentityStore } from '../modules/accounts/index.ts'

export interface ServerConfig {
  coreHttpPort?: number | undefined
  coreEnvFile?: string | undefined
  deviceBase?: string | undefined
  mobileRelayProfile?: string | undefined
  coreShared?: boolean
  identityStore?: IdentityStore | undefined
  locationRoot?: string | undefined
  videoRuntimeRoot?: string | undefined
  desktopBrokerRoot?: string | undefined
  os?: OsConfig | undefined
  monWorkspaceRoot?: string
  workspaceId?: string
  account?: import('../modules/accounts/index.ts').Account | undefined
  coreBaseUrl?: string | undefined
  defaultWorkspaceRoot?: string
  privateDataRoots?: string[]
  origin: RuntimeOrigin
  host: '127.0.0.1'
  port: number
  dataRoot: string
  databasePath: string
  token: string
  allowedOrigins: string[]
  model: RuntimeModel | undefined
  selfAwakeScheduleFile?: string | undefined
  monIdentity?: MonServiceIdentity | undefined
  maxBlobBytes?: number
  externalCommandSandbox?: ReturnType<typeof configuredExternalCommandSandbox>
  terminalSettingsPath?: string
  systemSkillRoots?: string[]
  web: WebConfig
  activity?: { requests: number }
  maintenance?: boolean
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): ServerConfig {
  const origin = runtimeOriginSchema.parse(env.EDEN_AGENT_RUNTIME_ORIGIN ?? 'local')
  const defaultPort = origin === 'mon' ? 40092 : 40093
  const port = z.coerce.number().int().min(0).max(65535).parse(env.EDEN_AGENT_PORT ?? defaultPort)
  env = listenerEnvironment(origin,env,port)
  const dataRoot = path.resolve(env.EDEN_AGENT_DATA_ROOT ?? path.join(cwd, 'Data', 'realms', origin))
  const workspace = workspaceIdentity(env, cwd)
  const ownWorkspace = workspaceForLocalCapabilities(workspace.monWorkspaceRoot, dataRoot, env)
  const monConfig = monServiceConfig(origin, dataRoot, env, ownWorkspace)
  const identity = monServiceIdentity(origin, monConfig.env)
  const coreBaseUrl = serviceSource(origin, monConfig.env)
  const identityStore = configuredIdentityStore(coreBaseUrl, env,
    monConfig.externalDeployment ? undefined : ownWorkspace)
  const os = origin === 'mon' && !monConfig.externalDeployment ? osConfig(workspace.monWorkspaceRoot, dataRoot, identity, env, identityStore) : undefined
  const token = capabilityToken(env)
  const coreHttpPort = servicePort(origin,env,identityStore,monConfig.externalDeployment)
  const coreShared = sharedOwner(env,origin,ownWorkspace,monConfig.externalDeployment,identityStore,coreHttpPort)
  const allowedOrigins = (env.EDEN_AGENT_ALLOWED_ORIGINS ?? 'http://127.0.0.1:40091,http://localhost:40091,edenagent://app').split(',').map(value => value.trim()).filter(Boolean)
  return {
    activity: { requests: 0 },
    identityStore,
    coreHttpPort, coreShared,
    deviceBase: deviceBase(origin,env.EDEN_AGENT_DEVICE_BASE_URL),
    mobileRelayProfile: relayProfile(origin,env,ownWorkspace),
    coreEnvFile: deviceEnvironment(env,ownWorkspace,monConfig.externalDeployment),
    locationRoot: locationResourceRoot(env, cwd, workspace.monWorkspaceRoot),
    videoRuntimeRoot: optionalAbsolutePath(env.EDEN_AGENT_VIDEO_RUNTIME_ROOT),
    os,
    desktopBrokerRoot: optionalAbsolutePath(env.EDEN_AGENT_DESKTOP_BROKER_ROOT),
    ...workspace,
    origin, host: '127.0.0.1', port, dataRoot, databasePath: agentDatabase(dataRoot), token,
    allowedOrigins, coreBaseUrl, monIdentity: identity, selfAwakeScheduleFile: os ? path.join(os.wakeDir, 'state.json') : monConfig.scheduleStateFile, maxBlobBytes: z.coerce.number().int().min(1).max(1024 * 1024 * 1024).parse(env.EDEN_AGENT_MAX_BLOB_BYTES ?? 32 * 1024 * 1024),
    externalCommandSandbox: configuredExternalCommandSandbox(env, origin),
    terminalSettingsPath: path.resolve(cwd, env.EDEN_AGENT_TERMINAL_SETTINGS_PATH ?? path.join('Data', 'terminal-settings.json')),
    systemSkillRoots: z.array(z.string().min(1).max(4096).refine(value => path.isAbsolute(value), 'System skill roots must be absolute')).max(16)
      .parse(JSON.parse(env[`EDEN_AGENT_${origin.toUpperCase()}_SYSTEM_SKILL_ROOTS`] ?? '[]')),
    model: origin === 'local' ? localModel(env) : undefined,
    web: webConfig(env, cwd),
  }
}

function relayProfile(origin:RuntimeOrigin,env:NodeJS.ProcessEnv,workspace?:string) {
  // A second, test-only listener must never restore an installation's live relay.
  if (origin!=='mon' || env.EDEN_AGENT_STANDALONE!=='1') return
  if (env.EDEN_MOBILE_RELAY_PROFILE) {
    if (!path.isAbsolute(env.EDEN_MOBILE_RELAY_PROFILE)) throw Error('需要手机中继配置绝对路径')
    return env.EDEN_MOBILE_RELAY_PROFILE
  }
  if (workspace && !env.EDEN_AGENT_CORE_SQLITE) return path.join(workspace,'Config','ENV','mobile-relay.json')
}

function deviceBase(origin:RuntimeOrigin,value?:string) {
  if (origin !== 'mon' || !value) return
  const url = new URL(value)
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
    !(url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1','localhost','[::1]'].includes(url.hostname))))
    throw new Error('设备入口须为 HTTPS 站点或本机回环地址')
  return url.origin
}

function deviceEnvironment(env:NodeJS.ProcessEnv,workspace?:string,external?:boolean) {
  if (env.EDEN_AGENT_CORE_ENV_FILE) return path.resolve(env.EDEN_AGENT_CORE_ENV_FILE)
  if (!workspace || external || env.EDEN_AGENT_CORE_SQLITE!==undefined) return
  const file = path.join(workspace,'Config','ENV','core.env')
  return existsSync(file) ? file : undefined
}

function listenerEnvironment(origin:RuntimeOrigin,env:NodeJS.ProcessEnv,port:number) {
  if (origin !== 'mon' || env.EDEN_AGENT_STANDALONE !== '1' || env.MON_CORE_BASE_URL || !port) return env
  return {...env,MON_CORE_BASE_URL:'http://127.0.0.1:'+(env.EDEN_AGENT_CORE_HTTP_PORT ?? port)}
}

function serviceSource(origin: RuntimeOrigin, env: NodeJS.ProcessEnv) {
  return origin === 'mon' ? env.MON_CORE_BASE_URL ?? 'http://127.0.0.1:40011' : undefined
}

function sharedOwner(env:NodeJS.ProcessEnv,origin:RuntimeOrigin,workspace?:string,external?:boolean,
  store?:IdentityStore,port?:number) {
  const enabled = env.EDEN_AGENT_CORE_SHARED === undefined
    ? env.EDEN_AGENT_STANDALONE === '1' && !!workspace && !external
    : env.EDEN_AGENT_CORE_SHARED === '1'
  if (origin !== 'mon' || !enabled) return false
  if (!workspace || external || !port || !store || new URL(store.source).href !== 'http://127.0.0.1:' + port + '/')
    throw new Error('共享资料库接管需要本机工作区、服务库和同地址的业务监听端口')
  return true
}

function servicePort(origin:RuntimeOrigin,env:NodeJS.ProcessEnv,store?:IdentityStore,external?:boolean) {
  const port=env.EDEN_AGENT_CORE_HTTP_PORT
  if (origin!=='mon' || env.EDEN_AGENT_STANDALONE!=='1') {
    if (!store || port===undefined) return undefined
    return z.coerce.number().int().min(1).max(65535).parse(port)
  }
  if (!store || external) throw Error('独立运行需要绑定本机服务库')
  const url=new URL(store.source)
  if (url.protocol!=='http:' || url.hostname!=='127.0.0.1' || !url.port || (port!==undefined && String(port)!==url.port))
    throw Error('独立运行需要使用与本机服务地址相同的回环端口')
  verifyServiceSchema(store)
  return Number(url.port)
}

function configuredIdentityStore(source:string|undefined,env:NodeJS.ProcessEnv,workspace?: string) {
  const file = env.EDEN_AGENT_CORE_SQLITE
  if (!source || file === 'off') return undefined
  const local = file===undefined ? workspaceAccountFile(workspace,source,env.EDEN_AGENT_STANDALONE==='1') : undefined
  const db = file ?? local?.db
  const media = env.EDEN_AGENT_CORE_MEDIA ?? local?.mediaRoot
  return db === undefined ? undefined : new IdentityStore(source,db,media)
}

function locationResourceRoot(env: NodeJS.ProcessEnv, cwd: string, root?: string) {
  const explicit = env.MON_LOCATION_RESOURCE_ROOT?.trim()
  if (explicit) return path.resolve(cwd, explicit)
  const portable = env.MONCORE_PORTABLE_ROOT?.trim()
  if (portable) return path.resolve(cwd, portable, 'Data/Core/Resources/Location/cn')
  if (!root) return undefined
  const standard = path.join(root,'Data/Core/Resources/Location/cn')
  if (env.EDEN_AGENT_STANDALONE === '1' || existsSync(standard)) return standard
  return existsSync(path.join(root,'Core/manage.py')) ? path.join(root,'Core/Data/Resources/Location/cn') : standard
}

function optionalAbsolutePath(value: string | undefined) { return value ? path.resolve(value) : undefined }

function capabilityToken(env: NodeJS.ProcessEnv) {
  const token = env.EDEN_AGENT_CAPABILITY_TOKEN ?? randomBytes(32).toString('base64url')
  if (!/^[A-Za-z0-9_-]{32,}$/.test(token)) throw new Error('Capability token must contain at least 32 URL-safe characters')
  return token
}

function localModel(env: NodeJS.ProcessEnv): RuntimeModel | undefined {
  if (!env.EDEN_AGENT_MODEL) return undefined
  const [provider, ...parts] = env.EDEN_AGENT_MODEL.split('/')
  const id = parts.join('/')
  if (!provider || !id) throw new Error('EDEN_AGENT_MODEL must use provider/model')
  const apiKey = env[`${provider.toUpperCase().replaceAll('-', '_')}_API_KEY`]
  const baseUrl = env.EDEN_AGENT_BASE_URL ?? (provider === 'openai' ? env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1' : undefined)
  if (!baseUrl) throw new Error('Set EDEN_AGENT_BASE_URL explicitly for a non-OpenAI provider')
  return configuredModelSchema.parse({
    provider, id, baseUrl,
    contextWindow: z.coerce.number().int().positive().parse(env.EDEN_AGENT_CONTEXT_WINDOW ?? 262144),
    maxTokens: z.coerce.number().int().positive().parse(env.EDEN_AGENT_MAX_OUTPUT_TOKENS ?? env.EDEN_AGENT_MAX_TOKENS ?? 4096),
    ...(env.EDEN_AGENT_MODEL_COST ? { cost: JSON.parse(env.EDEN_AGENT_MODEL_COST) } : {}),
    ...(apiKey ? { apiKey } : {}),
  })
}

export function persistToken(config: ServerConfig): void {
  mkdirSync(config.dataRoot, { recursive: true, mode: 0o700 })
  const temporary = path.join(config.dataRoot, `.capability-${randomBytes(8).toString('hex')}`)
  writeFileSync(temporary, config.token, { mode: 0o600, flag: 'wx' })
  renameSync(temporary, path.join(config.dataRoot, 'capability.token'))
}
