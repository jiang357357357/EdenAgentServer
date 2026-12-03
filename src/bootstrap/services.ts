import { maintenanceActive } from '../modules/maintenance/index.ts'
import { PluginUiService, uiPluginTools } from '../modules/plugin-ui/index.ts'
import { SessionCapabilities, ToolRegistry, defaultTool, capabilityOwner } from '../modules/capabilities/index.ts'
import { CommandService } from '../modules/commands/command-service.ts'
import { McpResults, McpLifecycle, mcpTools } from '../modules/mcp/index.ts'
import { ConnectorCredentials, ConnectorCatalog, ConnectorRepository, ConnectorEventRepository, connectorEventTools, ConnectorPermissions, ConnectorLifecycle, connectorCapabilityTools, connectorDiscoveryTools, connectorInstanceTools } from '../modules/connectors/index.ts'
import { contactTools, deviceTools, NapcatClient, napcatTools } from '../modules/mon/index.ts'
import { MediaService, mediaTools } from '../modules/media/index.ts'
import { VoiceConfigRepository, VoiceService, SpeechRepository, SpeechService, RealtimeVoiceService, VoiceCallService } from '../modules/voice/index.ts'
import { SubagentRepository, SubagentService, SubagentMailbox, SubagentLifecycle, subagentTools, subagentPolicy, filterSubagentTools } from '../modules/subagents/index.ts'
import { PluginHookRepository, PluginHookService } from '../modules/plugin-hooks/index.ts'
import { connectorPluginTools, pluginGrantTools, connectorBuildTool, packageTools, PackageRecoveryRepository, PackageAssets, MarketRepository, MarketService, PackagePreviewRepository, InstalledPackageRepository } from '../modules/plugin-market/index.ts'
import { SkillRepository, SkillService, SystemSkillCatalog, skillTools, builtinSkillSnapshots } from '../modules/skills/index.ts'
import { DesktopReminderRepository, desktopReminderTools } from '../modules/notifications/index.ts'
import { SelfAwakeRepository, SelfAwakeContext, SelfAwakeBridgeRepository, SelfAwakeBridge, SelfAwakeService, SelfAwakeActions, SelfAwakeRoleSessions, SelfAwakeDuty, selfAwakeTools } from '../modules/self-awake/index.ts'
import { JobRepository, JobScheduler } from '../modules/jobs/index.ts'
import { MemoRepository, memoTools, MemoNotifications, memoDispatcher, MemoJobRecovery,
  MemoDeliveryRepository, MemoDeliveryService, MemoDeliveryEffects } from '../modules/memos/index.ts'
import { HandoffDispatcher, handoffTools } from '../modules/handoffs/index.ts'
import path from 'node:path'
import type { EdenDatabase } from '@eden/store'
import { PluginService } from '@eden/plugin-host'
import { PermissionService } from '../modules/permissions/index.ts'
import { SessionRepository, SessionService } from '../modules/sessions/index.ts'
import { pluginTools } from '../modules/plugins/index.ts'
import type { ServerConfig } from './config.ts'
import { WorkspaceService, workspaceTools, ExtensionDocuments } from '../modules/workspace/index.ts'
import { SharedWorkspaceService, sharedWorkspaceTool, sharedLibraryFileTools } from '../modules/shared-workspace/index.ts'
import { discoverSharedWorkspace } from '../modules/shared-workspace/discovery.ts'
import { CoreSharedWorkspaceClient } from '../modules/shared-workspace/core-client.ts'
import { ModelService, ModelBindingRepository, ModelPricingRepository, LocalChildModels, ModelContextLimitRepository } from '../modules/models/index.ts'
import { MonBindingService } from '../modules/mon/index.ts'
import { DirectorRunRepository, CompanionTurnCoordinator, CompanionSessionExtension } from '../modules/director/index.ts'
import type { RuntimeTool } from '@eden/runtime-pi'
import { toJson, QQ_FILE_MAX_BYTES } from '@eden/api'
import { QuestionService, questionTool } from '../modules/questions/index.ts'
import { BlobRepository, BlobService } from '../modules/blobs/index.ts'
import { BrowserService, browserTools } from '../modules/browser/index.ts'
import { DesktopService, desktopTools } from '../modules/desktop/index.ts'
import { AttachmentService, AttachmentRepository, AttachmentCheckpoint, ImageProjection, attachmentTool } from '../modules/attachments/index.ts'
import { MemoryRepository, MemoryScopes, MemoryRecall, memoryTools, MemoryExtractionService, coreMemoryRetrieval, LocalMemoryRetrieval, LocalMemoryModel } from '../modules/memories/index.ts'
import type { MemoryRetriever } from '../modules/memories/index.ts'
import { defaultMemoryModelPath } from '../modules/os/index.ts'
import { WebResourceRepository, WebService, webTools } from '../modules/web/index.ts'
import { QqChannelBridge } from '../modules/qq-channel/bridge.ts'
import { DouyinChannelBridge, douyinTools, DouyinToolClient, douyinToolEndpoint, toolOrigin, trackDouyinVideoTools } from '../modules/douyin-channel/index.ts'
import { qqFileTool } from '../modules/qq-channel/file-tool.ts'
import { stickerTools } from '../modules/stickers/index.ts'
import { VideoService, VideoSources, VideoContextBackend, videoTools, defaultVideoRuntimeRoot, videoStorageLocation } from '../modules/video/index.ts'
import { logDiagnostic } from '../modules/logging/index.ts'

function storedBlobLimit(config: ServerConfig): number {
  return Math.max(config.maxBlobBytes ?? 32 * 1024 * 1024, config.origin === 'mon' ? QQ_FILE_MAX_BYTES : 0)
}

function reportWorkspaceAvailability(workspace: WorkspaceService, origin: ServerConfig['origin']) {
  const status = workspace.info()
  if (!['ready', 'unselected'].includes(status.status)) logDiagnostic({
    event: 'server.workspace.unavailable', origin, status: status.status,
    path: status.path, message: status.error, recoverable: true,
  }, 'warn')
}

function sharedWorkspaceDiscovery(config: ServerConfig) {
  const root = config.monWorkspaceRoot
  if (!root) return {}
  return {
    discover: () => discoverSharedWorkspace([root], '', root),
    ...(config.origin === 'mon' ? { delegate: new CoreSharedWorkspaceClient(root) } : {}),
  }
}

export function createServices(database: EdenDatabase, config: ServerConfig, providers: { memoryRetrieval?: MemoryRetriever } = {}) {
  const privateDataRoots = config.privateDataRoots ?? [config.dataRoot, path.resolve('Data')]
  database.connection.prepare("UPDATE connector_operations SET state='unknown',error='Host restarted before connector result confirmation' WHERE state='running'").run()
  database.connection.prepare("UPDATE mcp_operations SET state='unknown',error='Host restarted before MCP result confirmation' WHERE state='running'").run()
  const connectorCatalog = new ConnectorCatalog()
  const connectors = new ConnectorRepository(database, connectorCatalog)
  const connectorCredentials = new ConnectorCredentials(database, connectors, connectorCatalog)
  const connectorPermissions = new ConnectorPermissions(database, connectorCatalog, connectors)
  const voiceConfig = new VoiceConfigRepository(database)
  const marketRepository = new MarketRepository(database)
  const installedPackages = new InstalledPackageRepository(database, marketRepository)
  const packagePreviews = new PackagePreviewRepository(database, marketRepository, () => installedPackages.skillContributions())
  const pluginMarket = new MarketService(marketRepository, packagePreviews, installedPackages, new PackageRecoveryRepository(database, config.dataRoot))
  connectorCatalog.attachComponentProvider(() => pluginMarket.installed.connectorSelectionPlans())
  const mcp = new McpLifecycle(pluginMarket.installed, config.externalCommandSandbox)
  const repository = new SessionRepository(database, config.origin)
  const napcat = new NapcatClient(repository, config.monIdentity)
  const desktopReminders = new DesktopReminderRepository(repository)
  const maxStoredBlobBytes = storedBlobLimit(config)
  const blobs = new BlobService(path.join(config.dataRoot, 'blobs'), new BlobRepository(database), maxStoredBlobBytes)
  const browser = new BrowserService(blobs)
  const desktop = new DesktopService(database, repository, blobs, config.desktopBrokerRoot)
  const mcpResults = new McpResults(database, blobs)
  const realtimeVoice = new RealtimeVoiceService(repository, voiceConfig, sessionId => mon.realtimeSttUrl(sessionId))
  const voice = new VoiceService(blobs)
  const speech = new SpeechService(new SpeechRepository(database), repository, voiceConfig, blobs, (input, signal) => mon.synthesizeSpeech(input, signal))
  const packageAssets = new PackageAssets(pluginMarket.installed, blobs)
  const attachments = new AttachmentService(blobs, maxStoredBlobBytes, new ImageProjection(blobs, database))
  repository.useAttachmentStorage(new AttachmentCheckpoint(blobs))
  const media = new MediaService(repository, attachments)
  const attachmentRepository = new AttachmentRepository(database)
  const videoStorage = videoStorageLocation(config.dataRoot)
  const video = new VideoService(videoStorage.root,
    new VideoContextBackend(config.videoRuntimeRoot ?? defaultVideoRuntimeRoot()), new VideoSources(attachmentRepository, attachments), videoStorage.namespace)
  const scheduled = acceptsScheduledWork(config)
  const wakeDuty = config.origin === 'mon' && config.monIdentity ? new SelfAwakeDuty(database, config.monIdentity) : undefined
  const dutyRole = wakeDuty && (() => wakeDuty.scope())
  const selfAwakeRepository = new SelfAwakeRepository(database, config.selfAwakeScheduleFile, scheduled, dutyRole)
  selfAwakeRepository.control.initialize(config.os?.selfAwakeEnabled, Boolean(config.monIdentity))
  const selfAwakeContext = new SelfAwakeContext(selfAwakeRepository, repository, config.monIdentity)
  const jobs = new JobRepository(database, scheduled, () => selfAwakeRepository.control.read().enabled, dutyRole)
  const connectorEvents = new ConnectorEventRepository(repository, connectors, connectorCatalog, jobs)
  const connectorLifecycle = new ConnectorLifecycle(config.dataRoot, connectors, connectorCatalog, connectorPermissions, connectorEvents, connectorCredentials)
  const memos = new MemoRepository(database, jobs)
  const memoNotifications = new MemoNotifications(database)
  const memoDeliveries = new MemoDeliveryRepository(database, memos, memoNotifications, jobs)
  const memoEffects = new MemoDeliveryEffects(memoDeliveries, (sessionId, id, signal) => mon.esp32CommandStatus(sessionId, id, signal))
  const memories = new MemoryRepository(database)
  const memoryScopes = new MemoryScopes(database)
  const { localMemory, memoryModel, memoryRecall } = memoryServices(config, memories, memoryScopes, providers.memoryRetrieval,
    input => coreMemoryRetrieval(input, (id, body, signal) => mon.retrieveMemories(id, body, signal)))
  const directors = new DirectorRunRepository(repository)
  directors.recoverInterrupted()
  const modelBindings = config.origin === 'mon' ? new ModelBindingRepository(database) : undefined
  const models = new ModelService(config.origin, config.model, modelBindings, new ModelPricingRepository(database), config.origin === 'local' ? new LocalChildModels(database) : undefined, new ModelContextLimitRepository(database))
  const plugins = new PluginService(database, privateDataRoots)
  const commands = new CommandService(database, privateDataRoots, config.externalCommandSandbox,
    { deviceSettingsPath: config.terminalSettingsPath, assertSession: sessionId => { repository.read(sessionId) } })
  const workspace = new WorkspaceService(database, privateDataRoots, config.defaultWorkspaceRoot)
  const sharedWorkspace = new SharedWorkspaceService({ dataRoot: config.dataRoot, account: config.account, workspace,
    assertSession: sessionId => { repository.readMetadata(sessionId) },
    ...sharedWorkspaceDiscovery(config) })
  reportWorkspaceAvailability(workspace, config.origin)
  const systemSkills = new SystemSkillCatalog(config.systemSkillRoots ?? [])
  const projectSkills = new SystemSkillCatalog(() => {
    const root = workspace.availableRoot()
    return root ? ['.agents/skills', '.edenagent/skills'].map(relative => path.join(root, relative)) : []
  }, true)
  const skills: SkillService = new SkillService(new SkillRepository(database, () => workspace.availableRoot(), () => pluginMarket.installed.skillContributions(),
    sessionId => { const registry = capabilitySession(sessionId ?? '00000000-0000-4000-8000-000000000000', '00000000-0000-4000-8000-000000000000').registry()
      return { tools: registry.tools.map(tool => tool.name), identities: registry.tools.map(tool => tool.identity!), conflicts: registry.conflicts, codeToolsAvailable: skills.codeToolsAvailable } },
    () => systemSkills.list(), () => projectSkills.list(), builtinSkillSnapshots, undefined, () => pluginMarket.installed.skillContributionIssues()), systemSkills, projectSkills, config.externalCommandSandbox)
  const permissions = new PermissionService(database, repository.events, sessionId => {
    const environment = repository.read(sessionId).environment
    return !(environment && typeof environment === 'object' && !Array.isArray(environment)
      && environment.sessionPurpose === 'self_awake')
  })
  const web = new WebService(config.web, new WebResourceRepository(database, repository))
  const questions = new QuestionService(repository)
  const sessionWorkspace = (sessionId: string) => sessionId === '00000000-0000-4000-8000-000000000000' ? workspace : workspace.forSession(sessionId)
  const sessionSkills = (sessionId: string) => sessionId === '00000000-0000-4000-8000-000000000000' ? skills
    : skills.forWorkspace(() => sessionWorkspace(sessionId).availableRoot(), sessionId)
  const toolDefinitions = (sessionId: string, turnId: string, actorId?: string | number): RuntimeTool[] => filterSubagentTools(database, sessionId, [
    ...mcpTools(mcp, database, permissions, sessionId, turnId),
    ...connectorDiscoveryTools(connectors, connectorCatalog, sessionId),
    ...connectorCapabilityTools(database, connectors, connectorCatalog, connectorLifecycle, permissions, sessionId, turnId),
    ...connectorEventTools(connectorEvents, permissions, sessionId, turnId),
    ...connectorInstanceTools(connectors, connectorCatalog, connectorPermissions, repository, permissions, sessionId, turnId),
    ...mediaTools(media, permissions, sessionId, turnId),
    ...subagentTools(subagents, permissions, sessionId, turnId, actorId),
    ...skillTools(sessionSkills(sessionId), permissions, sessionId, turnId, skillProfile(sessionId === '00000000-0000-4000-8000-000000000000' ? null : repository.read(sessionId).environment), () => capabilitySession(sessionId, turnId, actorId).registry().tools, {
      load: (name, expected) => capabilitySession(sessionId, turnId, actorId).loadSkill(name, expected),
      unload: name => capabilitySession(sessionId, turnId, actorId).unloadSkill(name),
    }, () => capabilitySession(sessionId, turnId, actorId).registry().conflicts),
    ...connectorPluginTools(pluginMarket, permissions, sessionId, turnId, actorId),
    ...packageTools(pluginMarket, permissions, sessionId, turnId, actorId, (id, signal) => mcp.waitForPackage(id, signal)),
    ...pluginGrantTools(pluginMarket, permissions, sessionId, turnId),
    connectorBuildTool(sessionWorkspace(sessionId), permissions, sessionId, turnId),
    ...uiPluginTools(pluginMarket, permissions, sessionId, turnId, actorId, () => pluginUi.status(), mcp, id => pluginUi.diagnosticStatus(sessionId, id), () => sessionWorkspace(sessionId).availableRoot()),
    ...pluginTools(plugins, permissions, sessionId, turnId, actorId, sessionWorkspace(sessionId)), ...workspaceTools(sessionWorkspace(sessionId), permissions, sessionId, turnId, commands, subagentPolicy(database, sessionId)?.sandboxMode === 'workspace-write', actorId),
    ...desktopReminderTools(desktopReminders, permissions, sessionId, turnId),
    ...selfAwakeTools(selfAwakeRepository, jobs, permissions, selfAwakeContext, sessionId, turnId, actorId, selfAwakeRoleSessions),
    questionTool(questions, sessionId, turnId), ...memoTools(memos, permissions, sessionId, turnId),
    attachmentTool(attachmentRepository, attachments, sessionId, turnId, actorId),
    ...trackDouyinVideoTools(database, videoTools(video, permissions, sessionWorkspace(sessionId), { sessionId, turnId,
      ...(actorId === undefined ? {} : { actorId }),
      qq: sessionId !== '00000000-0000-4000-8000-000000000000' && repository.read(sessionId).sourceChannel === 'qq' }), sessionId, turnId),
    ...(config.origin === 'mon' ? [sharedWorkspaceTool(sharedWorkspace, sessionId),
      ...sharedLibraryFileTools(sharedWorkspace, permissions, sessionId, turnId, actorId)] : []),
    ...(config.origin === 'mon' ? [qqFileTool(repository, blobs, sessionWorkspace(sessionId), permissions, sessionId, turnId, mon)] : []),
    ...(config.origin === 'mon' ? stickerTools(mon, napcat, repository, permissions, attachmentRepository, attachments, sessionId, turnId, actorId, config.monWorkspaceRoot) : []),
    ...memoryTools(memories, memoryScopes, permissions, { sessionId, turnId, ...(actorId === undefined ? {} : { actorId }) }),
    ...webTools(web, permissions, sessionId, turnId),
    ...douyinTools(database, repository, permissions, sessionWorkspace(sessionId), sessionId, turnId, config.monWorkspaceRoot, blobs),
    ...browserTools(browser, permissions, sessionId, turnId),
    ...desktopTools(desktop, permissions, sessionId, turnId, actorId),
    ...(config.origin === 'mon' ? [...contactTools(mon, permissions, sessionId, turnId),
      ...napcatTools(napcat, permissions, sessionId, turnId)] : []),
    ...(config.origin === 'mon' ? deviceTools(mon, permissions, sessionId, turnId) : []),
    ...(config.origin === 'mon' ? handoffTools(mon, handoffs.repository, permissions, sessionId, turnId) : []),
  ]).map(tool => memoEffects.wrap(tool, sessionId, turnId))
  const capabilitySession = (sessionId: string, turnId: string, actorId?: string | number): SessionCapabilities => new SessionCapabilities(
    database, repository.events, sessionSkills(sessionId).repository, () => ({ sessionId, owner: capabilityOwner(sessionId === '00000000-0000-4000-8000-000000000000' ? [] : repository.read(sessionId).participants, actorId),
      profile: skillProfile(sessionId === '00000000-0000-4000-8000-000000000000' ? null : repository.read(sessionId).environment),
      sourceChannel: sessionId === '00000000-0000-4000-8000-000000000000' ? 'app' : repository.read(sessionId).sourceChannel,
      workspaceRoot: sessionWorkspace(sessionId).availableRoot() }), () => toolDefinitions(sessionId, turnId, actorId),
    (tool, input, context) => permissions.request({ ...context, sessionId, turnId }, 'qq.tool.read', tool.name, toJson(input)),
    async (id, signal) => {
      const client = new DouyinToolClient(douyinToolEndpoint(config.monWorkspaceRoot))
      await client.request(toolOrigin(database, repository, id), '/api/agent-context', signal)
    })
  const tools = (sessionId: string, turnId: string, actorId?: string | number): RuntimeTool[] => {
    const scope = capabilitySession(sessionId, turnId, actorId)
    if (sessionId !== '00000000-0000-4000-8000-000000000000') return scope.registeredTools()
    return new ToolRegistry(scope.registry().tools).tools.map(tool => ({ ...tool,
      exposure: defaultTool(tool, 'user_chat', Boolean(workspace.availableRoot()), 'app') ? 'direct' : 'deferred' }))
  }
  const companion = new CompanionTurnCoordinator(repository, directors, attachments, memoryRecall)
  const handoffs = new HandoffDispatcher(repository, models, (sessionId, assistantId, signal) => mon.prepareHandoff(sessionId, assistantId, signal), modelBindings)
  const sessions = new SessionService(repository, sessionId => models.resolve(sessionId), tools,
    sessionId => models.invalidateSession(sessionId), new CompanionSessionExtension(companion, models, tools), handoffs, attachments, memoryRecall)
  const voiceCalls = new VoiceCallService(sessions, models)
  sessions.setAdmissionGuard(() => !maintenanceActive(config.monWorkspaceRoot))
  if (wakeDuty) {
    sessions.setSelfAwakeInputGuard(sessionId => wakeDuty.allowsInput(sessionId))
    wakeDuty.onDutyReady(() => sessions.resumePending())
  }
  const mon: MonBindingService = new MonBindingService(models, sessions, config.monIdentity, config.account)
  const memoDelivery = new MemoDeliveryService(memoDeliveries, sessions, memoEffects)
  const selfAwakeRoleSessions = new SelfAwakeRoleSessions(sessions, mon, wakeDuty)
  const selfAwakeBridge = config.monIdentity && config.origin === 'mon' ? new SelfAwakeBridge(config.monIdentity, new SelfAwakeBridgeRepository(database, jobs), sessions, mon, wakeDuty) : undefined
  const qqChannelBridge = config.monIdentity && config.origin === 'mon'
    ? new QqChannelBridge(config.monIdentity, database, sessions, mon, permissions, blobs, attachments) : undefined
  const douyinChannelBridge = createDouyinBridge(config, database, sessions, mon, blobs, permissions, questions)
  const memoryExtractions = new MemoryExtractionService(repository, models, permissions)
  const selfAwakeActions = new SelfAwakeActions(repository, permissions, memos, desktopReminders, questions, (channel, sessionId, input, signal) => channel === 'qq' ? mon.contactOwnerByQq(sessionId, input, signal) : mon.contactOwnerByEmail(sessionId, input, signal))
  const selfAwake = new SelfAwakeService(selfAwakeRepository, jobs, sessions)
  const subagents = new SubagentService(new SubagentRepository(database, jobs, sessionId => sessionId ? sessionWorkspace(sessionId).info().path : workspace.info().path), sessions, models, jobs, new SubagentMailbox(database), sessionId => sessionSkills(sessionId).repository)
  const subagentLifecycle = new SubagentLifecycle(subagents)
  sessions.setDescendantStop(sessionId => subagents.stopChildren(sessionId))
  sessions.setEndCleanup(async sessionId => { await Promise.all([skills.releaseWorkspace(sessionId), desktop.release(sessionId)]) })
  sessions.toolCatalog()
  const pluginUi = new PluginUiService(installedPackages, repository, sessions, permissions,
    (sessionId, turnId) => capabilitySession(sessionId, turnId).registeredTools(),
    sessionId => workspace.forSession(sessionId).selectionSnapshot(),
    async (args, signal) => {
      if (['call_mcp_tool', 'read_mcp_resource', 'list_mcp_capabilities'].includes(args.name) && typeof args.input.runtimeId === 'string')
        await mcp.ensureReady(args.input.runtimeId, signal)
    }, (action, input, context) => new ExtensionDocuments(workspace, permissions).access(action, input, context))
  const pluginHooks = new PluginHookService(new PluginHookRepository(database, jobs), pluginMarket.installed, sessions, jobs)
  const memoJobRecovery = new MemoJobRecovery(database, memos, memoNotifications, jobs, sessions, memoDeliveries)
  const scheduler = new JobScheduler(jobs, { 'subagent.turn': job => subagents.dispatch(job), 'plugin.hook': job => pluginHooks.dispatch(job), self_awake: job => selfAwake.dispatch(job), 'connector.event': job => selfAwake.dispatch(job), 'memo.reminder': memoDispatcher(database, memos, memoNotifications, jobs, sessions, memoDeliveries), 'memo.reminder.redelivery': job => memoJobRecovery.dispatch(job) }, () => !maintenanceActive(config.monWorkspaceRoot), wakeDuty && (now => wakeDuty.refreshForClaim(now)))
  return { pluginUi, memoryModel, localMemory, video, desktop, browser, sharedWorkspace, memoJobRecovery, memoDelivery, commands, repository, mcpResults, mcp, connectorCredentials, connectorLifecycle, connectorPermissions, connectorEvents, connectors, connectorCatalog, media, realtimeVoice, speech, voice, voiceConfig, voiceCalls, subagentLifecycle, subagents, packageAssets, pluginHooks, pluginMarket, skills, plugins, permissions, sessions, workspace, models, mon, directors, companion, questions, handoffs, blobs, attachments, memories, memos, memoNotifications, jobs, scheduler, selfAwake, selfAwakeActions, selfAwakeBridge, qqChannelBridge, douyinChannelBridge, desktopReminders, memoryExtractions }
}

function skillProfile(environment: unknown): string {
  if (environment && typeof environment === 'object' && 'sessionPurpose' in environment && environment.sessionPurpose === 'subagent') return 'subagent'
  if (environment && typeof environment === 'object' && 'sessionPurpose' in environment && environment.sessionPurpose === 'self_awake') return 'self_awake'
  return 'user_chat'
}

function acceptsScheduledWork(config: ServerConfig) {
  return config.origin === 'mon' && Boolean(config.monIdentity || config.selfAwakeScheduleFile)
}

function createDouyinBridge(config: ServerConfig, database: EdenDatabase, sessions: SessionService, mon: MonBindingService, blobs: BlobService, permissions: PermissionService, questions: QuestionService) {
  return config.monIdentity && config.origin === 'mon' ? new DouyinChannelBridge(config.monIdentity, database, sessions, mon, blobs, permissions, questions,
    new DouyinToolClient(douyinToolEndpoint(config.monWorkspaceRoot))) : undefined
}

function memoryServices(config: ServerConfig, memories: MemoryRepository, scopes: MemoryScopes,
  provider: MemoryRetriever | undefined, core: MemoryRetriever) {
  const modelPath = config.memoryModelPath ?? defaultMemoryModelPath(config.dataRoot)
  const localMemory = config.origin === 'local' ? new LocalMemoryRetrieval(modelPath) : undefined
  const memoryModel = localMemory ? new LocalMemoryModel(modelPath) : undefined
  return { localMemory, memoryModel, memoryRecall: new MemoryRecall(memories, scopes, provider ?? (localMemory ? input => localMemory.retrieve(input) : core)) }
}
