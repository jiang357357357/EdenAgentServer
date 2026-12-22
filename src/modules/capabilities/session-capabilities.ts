import type { EdenDatabase } from '@eden/store'
import type { RuntimeTool } from '@eden/runtime-pi'
import type { SessionRepository } from '../sessions/index.ts'
import { isCodeToolId, type SkillRepository, type SkillScope } from '../skills/index.ts'
import { filterSubagentTools, roleSkillBindings } from '../subagent-execution/index.ts'
import { capabilityHint, toolDirectoryHint, SKILL_DISCOVERY_INSTRUCTION, TOOL_DISCOVERY_INSTRUCTION, AUTHORING_INSTRUCTION } from '../../model-prompts/capabilities.ts'
import { SelectionRepository } from './selection-repository.ts'
import type { CapabilitySelection } from './selection-repository.ts'
import { ToolRegistry } from './tool-registry.ts'
import { searchTools } from './tool-search.ts'
import { defaultTool } from './default-tools.ts'
import { discoveryTools } from './discovery-tools.ts'
import { resolveToolCall } from './call-resolution.ts'
import { selectSkill, skillSelectionCurrent, availableSkillSummaries, registryCapabilities, scopedSelections } from './skill-selection.ts'
import { modelTool } from '../tool-results/index.ts'
import { activeChannelTools, builtinToolInScope } from './channel-tools.ts'

export interface CapabilityScope extends SkillScope { sessionId: string; owner: string; workspaceRoot: string }

// QQ is an authenticated conversation channel. Keep a bounded builtin list;
// Each tool enforces its approval; NapCat tools bind the durable QQ contact, not the owner target.
const qqTools = new Set(['web_search', 'web_fetch', 'web_find', 'read_file', 'read_image', 'list_directory', 'search_files',
  'write_file', 'edit_file', 'exec_command', 'list_memos', 'list_memos_page', 'create_reminder',
  'list_contact_channels', 'send_external_email', 'read_attachment', 'send_qq_file',
  'list_esp32_devices', 'control_esp32_device', 'get_esp32_command_status', 'show_desktop_reminder', 'get_desktop_reminder',
  'list_qq_capabilities', 'list_qq_events', 'read_qq_action', 'execute_qq_action',
  'list_character_stickers', 'remember_character_sticker', 'send_character_sticker', 'delete_character_sticker'])
for (const name of ['inspect_video', 'prepare_video', 'read_video_timeline', 'get_video_frames', 'get_video_frame_previews', 'delete_video_job', 'video_context_doctor']) qqTools.add(name)
const qqReadTools = new Set(['web_find', 'read_file', 'read_image', 'list_directory', 'search_files', 'list_memos', 'list_memos_page'])

export class SessionCapabilities {
  private readonly selections: SelectionRepository
  constructor(private readonly database: EdenDatabase, events: SessionRepository['events'], private readonly repository: SkillRepository,
    private readonly scopeProvider: () => CapabilityScope, private readonly definitions: (scope: CapabilityScope) => RuntimeTool[],
    private readonly approveQqRead?: (tool: RuntimeTool, input: unknown, context: Parameters<RuntimeTool['execute']>[1]) => Promise<void>,
    private readonly beforeExecute?: (sessionId: string, signal: AbortSignal) => Promise<void>) {
    this.selections = new SelectionRepository(database, events)
  }

  private get scope() { return this.scopeProvider() }
  private get skills() { return this.repository.forAudience(this.scope) }

  registry(): ToolRegistry {
    const scope = this.scope
    if (scope.sourceChannel === 'qq') return new ToolRegistry(this.definitions(scope).filter(tool =>
      (tool.source === undefined || tool.source === 'builtin') && qqTools.has(tool.name)).map(tool =>
      qqReadTools.has(tool.name) ? { ...tool, execute: async (input: Record<string, unknown>, context: Parameters<RuntimeTool['execute']>[1]) => {
        if (!this.approveQqRead) throw new Error('QQ tool approval is unavailable')
        await this.approveQqRead(tool, input, context)
        return tool.execute(input, context)
      } } : tool).map(modelTool))
    const tools = [...this.definitions(scope), ...discoveryTools(this)]
      .filter(tool => tool.name !== 'read_skill' && builtinToolInScope(tool.identity ?? `builtin:${tool.name}`, scope)).map(modelTool)
    return new ToolRegistry(filterSubagentTools(this.database, scope.sessionId, tools).map(tool => this.channelGuard(tool, scope)))
  }
  private channelGuard(tool: RuntimeTool, scope: CapabilityScope): RuntimeTool {
    if (scope.sourceChannel !== 'douyin' || !this.beforeExecute) return tool
    return { ...tool, execute: async (input, context) => {
      context.signal.throwIfAborted(); await this.beforeExecute!(scope.sessionId, context.signal)
      context.signal.throwIfAborted(); context.assertCurrent?.()
      return tool.execute(input, context)
    } }
  }

  skillCapabilities(codeToolsAvailable: boolean) { return registryCapabilities(() => this.registry(), this.scope, codeToolsAvailable) }
  private saved() {
    const scope = this.scope
    const saved = this.selections.list(scope.sessionId, scope.owner).filter(item => item.kind !== 'tool' || builtinToolInScope(item.key, scope))
    // Explicit selections (including unloads) under the new name supersede legacy rows.
    const keys = new Set(saved.filter(item => item.kind === 'skill').map(item => item.key))
    const normalized = saved.flatMap(item => {
      if (item.kind !== 'skill' || item.tools.length) return [item]
      const binding = this.skills.canonicalBinding(item.key, item.revision, item.workspaceRoot)
      if (binding.name === item.key) return [item]
      return keys.has(binding.name) ? [] : [{ ...item, key: binding.name, revision: binding.contentHash }]
    })
    return scopedSelections(this.skills, normalized, scope)
  }
  private save(values: CapabilitySelection[]) { const scope = this.scope; this.selections.save(scope.sessionId, scope.owner, values) }
  private current(selection: CapabilitySelection, registry: ToolRegistry, captured?: CapabilityScope): boolean {
    if (!selection.enabled) return false
    const scope = captured ?? this.scope
    const scoped = selection.kind === 'skill' || selection.tools.some(tool => isCodeToolId(tool.id) || ['read_file', 'write_file', 'exec_command'].includes(tool.name))
    if (scoped && selection.contextRoot !== scope.workspaceRoot) return false
    return selection.kind === 'skill' ? skillSelectionCurrent(this.skills, selection, scope)
      : selection.tools.every(tool => registry.matches(tool))
  }
  private visible(registry: ToolRegistry, selections = this.saved()): Set<string> {
    // One synchronous pass shares a scope; later tool calls and approvals read it again.
    const scope = this.scope
    if (scope.sourceChannel === 'qq') return new Set(registry.tools.map(tool => tool.identity!))
    const visible = new Set(registry.tools.filter(tool => defaultTool(tool, scope.profile, Boolean(scope.workspaceRoot), scope.sourceChannel)).map(tool => tool.identity!))
    for (const tool of activeChannelTools(this.database, scope.sessionId, scope.sourceChannel, registry.tools)) visible.add(tool.identity!)
    for (const selection of selections) if (selection.kind === 'tool' && this.current(selection, registry, scope)) {
      for (const tool of selection.tools) visible.add(tool.id)
    }
    return visible
  }

  tools(): RuntimeTool[] {
    return this.registeredTools().filter(tool => tool.exposure === 'direct')
  }

  /** Execution registration is scoped by policy, independently of schema presentation. */
  registeredTools(options: { preload?: boolean } = {}): RuntimeTool[] {
    const registry = this.registry()
    const scope = { ...this.scope }
    if (options.preload !== false) this.preload(registry)
    const saved = this.saved(), visible = this.visible(registry, saved)
    const stale = saved.some(item => item.enabled && !this.current(item, registry, scope))
    const hint = capabilityHint(availableSkillSummaries(this.skills, registry, scope), stale)
    const directory = toolDirectoryHint(registry.tools)
    const assertScope = () => {
      const current = this.scope
      if (scope.sessionId !== current.sessionId || scope.owner !== current.owner || scope.profile !== current.profile
        || scope.workspaceRoot !== current.workspaceRoot || scope.sourceChannel !== current.sourceChannel) throw new Error('Tool execution scope changed; refresh before calling')
    }
    return registry.tools.map(tool => ({ ...tool, exposure: visible.has(tool.identity!) ? 'direct' : 'deferred',
      ...(tool.name === 'list_skills' ? { promptHint: registry.lookup('builtin:create_skill')
        ? SKILL_DISCOVERY_INSTRUCTION + '\n' + AUTHORING_INSTRUCTION : SKILL_DISCOVERY_INSTRUCTION,
        contextHint: { kind: 'skills' as const, content: [hint, tool.promptHint].filter(Boolean).join('\n') } } : {}),
      ...(tool.name === 'list_tools' ? { promptHint: [TOOL_DISCOVERY_INSTRUCTION, tool.promptHint].filter(Boolean).join('\n'),
        contextHint: { kind: 'tools' as const, content: directory } } : {}),
      resolveCall: input => {
        assertScope()
        const latest = this.registry()
        const resolved = resolveToolCall(tool, input, latest)
        return { ...resolved, tool: { ...resolved.tool, assertCurrent: () => {
          assertScope()
          const current = this.registry()
          const latest = resolveToolCall(resolved.tool, resolved.input, current)
          latest.tool.assertCurrent?.()
        } } }
      },
    }))
  }

  discover(input: { query: string; offset: number; limit: number }) {
    const registry = this.registry(), saved = this.saved(), visible = this.visible(registry, saved)
    const scope = this.scope
    const all = searchTools(registry.tools, input.query)
    return { tools: all.slice(input.offset, input.offset + input.limit).map(tool => ({ id: tool.identity!, name: tool.name,
      source: tool.source, description: tool.description.slice(0, 400), loaded: visible.has(tool.identity!), executionMode: tool.executionMode })),
      nextOffset: input.offset + input.limit < all.length ? input.offset + input.limit : null, total: all.length,
      selections: saved.map(item => ({ kind: item.kind, key: item.key, enabled: item.enabled,
        status: !item.enabled ? 'unloaded' : this.current(item, registry, scope) ? 'loaded' : 'stale' })) }
  }

  loadTools(requested: { id: string }[]) {
    const registry = this.registry(), loaded: { id: string; name: string }[] = [], failed: { id: string; error: string }[] = []
    for (const id of new Set(requested.map(item => item.id))) {
      try {
        const binding = registry.binding(registry.find(id))
        const selection = this.selections.tool(binding, this.scope.workspaceRoot)
        this.assertLimit([selection])
        this.save([selection])
        loaded.push({ id: binding.id, name: binding.name })
      } catch (error) { failed.push({ id, error: error instanceof Error ? error.message : String(error) }) }
    }
    return { loaded, failed }
  }

  unloadTools(ids: string[]) {
    const saved = this.saved().filter(item => item.kind === 'tool' && ids.includes(item.key))
    this.save(saved.map(item => ({ ...item, enabled: false })))
    return { unloaded: saved.map(item => item.key) }
  }

  loadSkill(name: string, expected?: { contentHash: string; workspaceRoot: string }) {
    let catalog: ToolRegistry | undefined
    const registry = () => catalog ??= this.registry()
    const scope = this.scope
    const { selection, missingTools } = selectSkill(this.skills, registry, name, scope)
    if (expected && (selection.revision !== expected.contentHash || selection.workspaceRoot !== expected.workspaceRoot)) throw new Error('Skill snapshot changed; reload its instructions')
    selection.contextRoot = scope.workspaceRoot
    this.assertLimit([selection])
    this.save([selection])
    if (!selection.tools.length) return { name: selection.key, tools: [], missingTools }
    const visible = this.visible(registry())
    return { name: selection.key, tools: selection.tools.map(tool => ({ id: tool.id, name: tool.name, loaded: visible.has(tool.id) })), missingTools }
  }

  unloadSkill(name: string) {
    const saved = this.saved()
    if (!saved.some(item => item.kind === 'skill' && item.key === name)) name = this.skills.canonicalName(name)
    const previous = saved.find(item => item.kind === 'skill' && item.key === name)
    if (previous) this.save([{ ...previous, enabled: false }])
    return { name, unloaded: Boolean(previous) }
  }

  private assertLimit(incoming: CapabilitySelection[]) {
    const keys = new Set(incoming.map(item => `${item.kind}:${item.key}`))
    const next = [...this.saved().filter(item => !keys.has(`${item.kind}:${item.key}`)), ...incoming]
    for (const kind of ['skill', 'tool'] as const) {
      if (next.filter(item => item.enabled && item.kind === kind).length > 96) throw new Error(`Unload unused ${kind} selections before loading more`)
    }
  }

  private preload(registry: ToolRegistry) {
    const scope = this.scope
    if (scope.profile !== 'subagent') return
    const saved = this.saved()
    for (const raw of roleSkillBindings(this.database, scope.sessionId)) {
      const binding = { ...raw, ...this.skills.canonicalBinding(raw.name, raw.contentHash, raw.workspaceRoot) }
      if (saved.some(item => item.kind === 'skill' && item.key === binding.name)) continue
      let selection: CapabilitySelection
      try { selection = selectSkill(this.skills, () => registry, binding.name, scope).selection }
      catch {
        selection = { kind: 'skill', key: binding.name, revision: binding.contentHash, workspaceRoot: binding.workspaceRoot,
          contextRoot: scope.workspaceRoot, tools: [], enabled: true }
        if (!scopedSelections(this.skills, [selection], scope).length) continue
      }
      if (selection.revision !== binding.contentHash || selection.workspaceRoot !== binding.workspaceRoot) {
        selection = { ...selection, revision: binding.contentHash, workspaceRoot: binding.workspaceRoot, tools: [] }
      }
      selection.contextRoot = scope.workspaceRoot
      this.assertLimit([selection])
      this.save([selection])
    }
  }
}
