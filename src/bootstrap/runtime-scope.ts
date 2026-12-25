import { updateLocalConnections } from '../modules/accounts/index.ts'
import { AccountAuthentication } from "../modules/accounts/index.ts"
import { recoverSessionOwners } from "../modules/accounts/index.ts"
import { UiPreferenceRepository } from "../modules/ui-preferences/index.ts"
import { PromptModeRepository } from "../modules/prompt-mode/index.ts"
import { promptModeRoutes } from "../transport/rpc/prompt-mode.routes.ts"
import { desktopRoutes } from "../transport/rpc/desktop.routes.ts"
import { uiPreferenceRoutes } from "../transport/rpc/ui-preferences.routes.ts"
import { operationRoutes } from "../transport/rpc/operation.routes.ts"
import { commandRoutes } from "../transport/rpc/command.routes.ts"
import { mcpRoutes } from "../transport/rpc/mcp.routes.ts"
import { connectorRoutes } from "../transport/rpc/connector.routes.ts"
import { mediaRoutes } from "../transport/rpc/media.routes.ts"
import { voiceRoutes } from "../transport/rpc/voice.routes.ts"
import { subagentRoutes } from "../transport/rpc/subagent.routes.ts"
import { pluginAssetRoutes } from "../transport/rpc/plugin-assets.routes.ts"
import { pluginMarketRoutes } from "../transport/rpc/plugin-market.routes.ts"
import { skillRoutes } from "../transport/rpc/skill.routes.ts"
import { SelfAwakeHttp } from "../transport/http/self-awake.ts"
import { QqChannelHttp } from "../transport/http/qq-channel.ts"
import { VoiceChannelHttp } from "../transport/http/voice-channel.ts"
import { VoiceChannelBridge } from "../modules/voice/channel.ts"
import { DouyinChannelHttp } from "../transport/http/douyin-channel.ts"
import { NotificationInbox } from "../modules/notifications/inbox.ts"
import { notificationRoutes } from "../transport/rpc/notification.routes.ts"
import { selfAwakeRoutes } from "../transport/rpc/self-awake.routes.ts"
import { jobRoutes } from "../transport/rpc/job.routes.ts"
import { memoRoutes } from "../transport/rpc/memo.routes.ts"
import { EdenDatabase } from "@eden/store"
import { rpcMethods } from "@eden/api"
import { contractHandler } from "../transport/rpc/contract-handler.ts"
import type { ServerConfig } from "./config.ts"
import { acquireProcessLock } from "./process-lock.ts"
import { pluginRoutes } from "../transport/rpc/plugin.routes.ts"
import { pluginUiRoutes } from '../transport/rpc/plugin-ui.routes.ts'
import { permissionRoutes } from "../transport/rpc/permission.routes.ts"
import { workspaceRoutes } from "../transport/rpc/workspace.routes.ts"
import { sharedWorkspaceRoutes } from "../transport/rpc/shared-workspace.routes.ts"
import { modelRoutes } from "../transport/rpc/model.routes.ts"
import { directorRoutes } from "../transport/rpc/director.routes.ts"
import { questionRoutes } from "../transport/rpc/question.routes.ts"
import { createServices } from "./services.ts"
import { startupTimer } from "./startup-timer.ts"
import { maintenanceActive } from '../modules/maintenance/index.ts'
import { logDiagnostic } from '../modules/logging/index.ts'
import { BlobHttp } from "../transport/http/blobs.ts"
import { healthHandler } from "../transport/http/health.ts"
import { memoryExtractionRoutes } from "../transport/rpc/memory-extraction.routes.ts"

function runtimeDatabase(config:ServerConfig) {
  const database = new EdenDatabase(config.databasePath,config.origin,config.account?.key)
  try {
    if (config.account && config.identityStore && config.port === config.coreHttpPort && !config.maintenance)
      updateLocalConnections(database, config.account, config.identityStore.source)
    return database
  } catch (error) {
    database.close()
    throw error
  }
}

export async function openRuntime(config: ServerConfig) {
  const elapsed = startupTimer(config.origin, 'runtime')
  const releaseProcessLock = acquireProcessLock(config.dataRoot)
  if (!config.maintenance && maintenanceActive(config.monWorkspaceRoot)) { releaseProcessLock(); throw new Error('安装维护中，普通宿主启动已阻止') }
  const releaseLock = releaseProcessLock
  let database: EdenDatabase
  try {
    database = runtimeDatabase(config)
    elapsed('lockAndDatabase')
  } catch (error) {
    releaseLock()
    throw error
  }
  if (config.origin === "mon" && !config.account) {
    try {
      await recoverSessionOwners(
        database,
        new AccountAuthentication(config.monIdentity?.coreBaseUrl ?? config.coreBaseUrl ?? "http://127.0.0.1:40011", config.identityStore),
        config.monIdentity?.userId,
      )
    } catch (error) {
      database.close()
      releaseLock()
      throw error
    }
  }
  if (config.account) {
    database.connection
      .prepare("INSERT OR IGNORE INTO realm_meta(key,value) VALUES('account_key',?)")
      .run(config.account.key)
    if (
      database.connection.prepare("SELECT value FROM realm_meta WHERE key='account_key'").get()?.value !==
      config.account.key
    ) {
      database.close()
      releaseLock()
      throw new Error("Account database identity mismatch")
    }
  }
  let services: ReturnType<typeof createServices>
  try {
    elapsed('ownership')
    services = createServices(database, config)
    elapsed('services')
  } catch (error) {
    database.close()
    releaseLock()
    throw error
  }
  const { plugins, permissions, sessions, workspace, models, mon, directors, companion, questions, memoryExtractions } =
    services
  const selfAwakeHttp = new SelfAwakeHttp(config.origin, services.selfAwakeBridge)
  const qqChannelHttp = new QqChannelHttp(config.origin, services.qqChannelBridge)
  const voiceChannelHttp = new VoiceChannelHttp(config.origin, config.monIdentity ?
    new VoiceChannelBridge(config.monIdentity, database, sessions, mon, services.voiceCalls, permissions) : undefined)
  const douyinChannelHttp = new DouyinChannelHttp(config.origin, services.douyinChannelBridge)
  const blobHttp = new BlobHttp(services.blobs, config)
  const drainServices = () => {
    services.realtimeVoice.close()
    services.voiceCalls.close()
    services.scheduler.close()
    services.pluginHooks.close()
    services.selfAwake.close()
    return Promise.allSettled([
      services.memoDelivery.close(),
      Promise.resolve().then(() => services.desktop.close()),
      services.browser.close(),
      Promise.resolve().then(() => services.desktopBrowser.close()),
      services.sharedWorkspace.close(),
      services.mcpResults.close(),
      services.mcp.close(),
      services.video.close(),
      services.connectorLifecycle.close(),
      services.speech.close(),
      services.voice.close(),
      services.subagentLifecycle.close(),
      services.packageAssets.close(),
      services.pluginMarket.close(),
      services.pluginUi.close(),
      services.skills.close(),
      selfAwakeHttp.close(),
      qqChannelHttp.close(),
      voiceChannelHttp.close(),
      douyinChannelHttp.close(),
      services.selfAwakeActions.close(),
      memoryExtractions.close(),
      blobHttp.close(),
      plugins.close(),
      sessions.close(),
      mon.close(),
      companion.close(),
      Promise.resolve().then(() => services.media.close()),
      Promise.resolve().then(() => questions.close()),
    ])
  }
  const health = healthHandler(config.origin, () => ({
    model: Boolean(config.model),
    sessionFaults: sessions.faultCount(),
    memoryExtraction: memoryExtractions.fault === undefined,
    memoryHistoryRecovery: memoryExtractions.historyRecovery,
    jobs: services.scheduler.fault === undefined,
    memoDelivery: services.memoDelivery.fault === undefined,
    pluginHooks: services.pluginHooks.fault === undefined,
    subagents: services.subagentLifecycle.fault === undefined,
    selfAwake: services.selfAwake.fault === undefined && services.selfAwakeActions.fault === undefined,
  }), config.workspaceId)
  const routes = {
    "memo.job.resubmit": contractHandler(rpcMethods["memo.job.resubmit"], (input) =>
      services.memoJobRecovery.resubmit(input.id, input.expectedUpdatedAt, input.note),
    ),
    "plugin.hook.resubmit": contractHandler(rpcMethods["plugin.hook.resubmit"], (input) =>
      services.pluginHooks.resubmit(input.id, input.expectedUpdatedAt, input.note),
    ),
    "runtime.status": contractHandler(rpcMethods["runtime.status"], () => ({
      mode: "runtime",
      runtimeOrigin: config.origin,
      automaticExecution: true,
    })),
    ...operationRoutes(services.repository),
    ...desktopRoutes(services.desktop),
    ...commandRoutes(services.commands),
    ...mcpRoutes(services.mcp, database, services.mcpResults),
    ...connectorRoutes(
      services.connectorCatalog,
      services.connectors,
      services.connectorEvents,
      services.connectorPermissions,
      services.connectorCredentials,
    ),
    ...mediaRoutes(services.media),
    ...voiceRoutes(services.voiceConfig, services.voice, services.speech, services.voiceCalls),
    ...subagentRoutes(services.subagents),
    ...memoryExtractionRoutes(memoryExtractions),
    ...memoRoutes(services.memos, services.memoNotifications),
    ...uiPreferenceRoutes(new UiPreferenceRepository(database)),
    ...promptModeRoutes(new PromptModeRepository(database)),
    ...notificationRoutes(services.desktopReminders, new NotificationInbox(database), services.sessions),
    ...selfAwakeRoutes(services.selfAwake.repository, services.selfAwakeActions, services.selfAwake),
    ...directorRoutes(directors),
    ...jobRoutes(services.jobs, services.memoJobRecovery),
    ...questionRoutes(questions),
    ...pluginAssetRoutes(services.packageAssets),
    ...pluginMarketRoutes(services.pluginMarket, services.permissions),
    ...skillRoutes(services.skills, workspace),
    ...pluginRoutes(plugins, services.pluginMarket.installed, services.permissions),
    ...pluginUiRoutes(services.pluginUi),
    ...permissionRoutes(permissions),
    ...workspaceRoutes(workspace, sessions, permissions),
    ...sharedWorkspaceRoutes(services.sharedWorkspace),
    ...modelRoutes(models, sessions, config.origin === "mon" ? mon : undefined),
  }
  let closing: Promise<void> | undefined
  elapsed('routes', true)
  return {
    config,
    database,
    services,
    routes,
    blobHttp,
    selfAwakeHttp,
    qqChannelHttp,
    voiceChannelHttp,
    douyinChannelHttp,
    health,
    async start() {
      try {
        await services.skills.start()
        void memoryExtractions.start().catch(error => logDiagnostic({
          event: 'memory.history_recovery.failed', message: '历史记忆任务补扫失败。', origin: config.origin, error,
        }, 'error'))
        await services.subagentLifecycle.start()
        services.selfAwake.start()
        sessions.resumePending()
        services.memos.recoverSchedules()
        services.memoDelivery.start()
        services.selfAwakeActions.start()
        services.pluginHooks.start()
        services.scheduler.start()
        services.mcp.start()
        services.connectorLifecycle.start()
      } catch (error) {
        try {
          await this.close()
        } catch {
          // Keep the startup failure as the reported cause if cleanup also fails.
        }
        throw error
      }
    },
    close(): Promise<void> {
      closing ??= (async () => {
        const drained = await drainServices()
        database.close()
        releaseLock()
        const failures = drained.filter((result) => result.status === "rejected")
        if (failures.length)
          throw new AggregateError(
            failures.map((result) => result.reason),
            "Account runtime shutdown failed",
          )
      })()
      return closing
    },
  }
}
export type RuntimeScope = Awaited<ReturnType<typeof openRuntime>>
