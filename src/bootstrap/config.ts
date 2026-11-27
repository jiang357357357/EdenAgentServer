import { monServiceConfig } from './mon-service-config.ts'
import { monServiceIdentity } from './mon-identity.ts'
import type { MonServiceIdentity } from '@eden/integrations'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync, renameSync } from 'node:fs'
import { z } from 'zod'
import { runtimeOriginSchema, configuredModelSchema } from '@eden/api'
import type { RuntimeOrigin } from '@eden/api'
import type { RuntimeModel } from '@eden/runtime-pi'
import { configuredExternalCommandSandbox } from '@eden/execution'
import { webConfig, type WebConfig } from '../modules/web/index.ts'
import { workspaceIdentity } from './workspace-identity.ts'
import { osConfig, workspaceForLocalCapabilities } from './os-config.ts'
import { defaultMemoryModelPath } from '../modules/os/index.ts'
import type { OsConfig } from '../modules/os/index.ts'

export interface ServerConfig {
  memoryModelPath?: string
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
  const dataRoot = path.resolve(env.EDEN_AGENT_DATA_ROOT ?? path.join(cwd, 'Data', 'realms', origin))
  const workspace = workspaceIdentity(env, cwd)
  const ownWorkspace = workspaceForLocalCapabilities(workspace.monWorkspaceRoot, dataRoot, env)
  const monConfig = monServiceConfig(origin, dataRoot, env, ownWorkspace)
  const identity = monServiceIdentity(origin, monConfig.env)
  const os = origin === 'mon' && !monConfig.externalDeployment ? osConfig(workspace.monWorkspaceRoot, dataRoot, identity, env) : undefined
  const token = capabilityToken(env)
  const allowedOrigins = (env.EDEN_AGENT_ALLOWED_ORIGINS ?? 'http://127.0.0.1:40091,http://localhost:40091,edenagent://app').split(',').map(value => value.trim()).filter(Boolean)
  return {
    activity: { requests: 0 },
    memoryModelPath: memoryModelPath(env, dataRoot),
    videoRuntimeRoot: optionalAbsolutePath(env.EDEN_AGENT_VIDEO_RUNTIME_ROOT),
    os,
    desktopBrokerRoot: optionalAbsolutePath(env.EDEN_AGENT_DESKTOP_BROKER_ROOT),
    ...workspace,
    origin, host: '127.0.0.1', port, dataRoot, databasePath: path.join(dataRoot, 'eden-agent.db'), token,
    allowedOrigins, coreBaseUrl: origin === 'mon' ? monConfig.env.MON_CORE_BASE_URL ?? 'http://127.0.0.1:40011' : undefined, monIdentity: identity, selfAwakeScheduleFile: os ? path.join(os.wakeDir, 'state.json') : monConfig.scheduleStateFile, maxBlobBytes: z.coerce.number().int().min(1).max(1024 * 1024 * 1024).parse(env.EDEN_AGENT_MAX_BLOB_BYTES ?? 32 * 1024 * 1024),
    externalCommandSandbox: configuredExternalCommandSandbox(env, origin),
    terminalSettingsPath: path.resolve(cwd, env.EDEN_AGENT_TERMINAL_SETTINGS_PATH ?? path.join('Data', 'terminal-settings.json')),
    systemSkillRoots: z.array(z.string().min(1).max(4096).refine(value => path.isAbsolute(value), 'System skill roots must be absolute')).max(16)
      .parse(JSON.parse(env[`EDEN_AGENT_${origin.toUpperCase()}_SYSTEM_SKILL_ROOTS`] ?? '[]')),
    model: origin === 'local' ? localModel(env) : undefined,
    web: webConfig(env, cwd),
  }
}

function optionalAbsolutePath(value: string | undefined) { return value ? path.resolve(value) : undefined }

function memoryModelPath(env: NodeJS.ProcessEnv, dataRoot: string) {
  return path.resolve(env.EDEN_AGENT_MEMORY_MODEL_PATH ?? defaultMemoryModelPath(dataRoot))
}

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
