import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { toJson, type JsonValue } from '@eden/api'
import type { RuntimeTool } from '@eden/runtime-pi'
import type { PermissionService } from '../permissions/index.ts'
import { toolDescription } from '../../model-prompts/tool-descriptions.ts'
import { codeToolIdentity, type SkillCapabilities, type SkillScope } from './availability.ts'
import type { SkillService } from './service.ts'
import type { SkillSnapshot } from './snapshot.ts'
import type { AuthoredStore } from './authored-store.ts'
import { createSkill, createTool, updateSkill, updateTool, testTool, manage, skillPackage, toolPackage, sources, type ToolSpec } from './authored-package.ts'

type Context = Parameters<RuntimeTool['execute']>[1]
type Change = ReturnType<AuthoredStore['begin']>
interface Author {
  service: SkillService; store: AuthoredStore; capabilities: () => SkillCapabilities
  permissions: PermissionService; sessionId: string; turnId: string; context: Context
}

function summary(data: SkillSnapshot, scope: string, enabled: boolean) {
  return { name: data.name, kind: data.standalone ? 'tool' : 'skill', description: data.description,
    scope, enabled, tools: data.standalone ? [] : data.tools,
    files: Object.keys(data.files).filter(path => !data.standalone || path !== 'SKILL.md') }
}

function guard(author: Author, change: Change) {
  author.context.signal.throwIfAborted()
  author.context.assertCurrent?.()
  change.check()
}

async function approve(author: Author, change: Change, action: string, data: SkillSnapshot, tests?: ToolSpec[]) {
  const { context, sessionId, turnId, permissions } = author
  const capability = tests?.length ? (action === 'test_tool' ? 'shell.skill.test' : 'shell.skill.author') : 'skill.write'
  await permissions.request({ ...context, sessionId, turnId }, capability, data.name, toJson({
    action, scope: change.scope, target: change.root, workspaceRevision: change.revision,
    previous: change.previous?.data.contentHash, revision: data.contentHash, description: data.description,
    content: data.standalone ? undefined : data.content, declaredPermissions: data.permissions,
    files: sources(data).files, ...(tests?.length && { tools: tests, execution: 'node' }),
  }))
  guard(author, change)
}

async function runTests(author: Author, change: Change, data: SkillSnapshot, specs: ToolSpec[]) {
  let passed = 0
  for (const spec of specs) {
    const tool = data.codeTools!.find(item => item.name === spec.name)!
    for (const [index, example] of spec.tests.entries()) {
      guard(author, change)
      const result = await author.service.execute(data, tool, example.input, author.context.signal)
      guard(author, change)
      const actual = (result as Record<string, JsonValue>).output
      if (!isDeepStrictEqual(actual, example.expected)) throw new Error(
        tool.name + ' 第 ' + (index + 1) + ' 个测试失败，实际输出 ' + JSON.stringify(actual)?.slice(0, 1024))
      passed++
    }
  }
  return passed
}

function verifyRegistration(author: Author, data: SkillSnapshot) {
  if (!data.codeTools?.length) return
  const capabilities = author.capabilities()
  for (const tool of data.codeTools) {
    if (!capabilities.identities?.includes(codeToolIdentity(data, tool.name)))
      throw new Error('当前策略未注册工具，已取消变更 ' + tool.name)
  }
}

async function save(author: Author, change: Change, action: string, data: SkillSnapshot) {
  const specs = sources(data).tools
  if (specs.length && !author.service.codeToolsAvailable) throw new Error('本机代码执行不可用')
  if (specs.length && change.previous && !change.previous.enabled) throw new Error('请先启用再测试更新')
  author.store.validate(data, author.capabilities())
  await approve(author, change, action, data, specs)
  if (specs.length) author.store.validate(data, author.capabilities())
  const passed = await runTests(author, change, data, specs)
  guard(author, change)
  author.store.validate(data, author.capabilities())
  change.commit(data, () => verifyRegistration(author, data))
  return { ...summary(data, change.scope, change.previous?.enabled ?? true), passed }
}

async function retest(author: Author, input: z.infer<typeof testTool>) {
  const change = author.store.begin(input.skill ?? input.name)
  const { data, enabled } = change.previous!
  if (!enabled || Boolean(input.skill) === Boolean(data.standalone)) throw new Error('请指定已启用的自建工具及正确的所属技能')
  const spec = sources(data).tools.find(item => item.name === input.name)
  if (!spec) throw new Error('指定技能未提供该工具')
  if (input.tests) spec.tests = input.tests
  verifyRegistration(author, data)
  await approve(author, change, 'test_tool', data, [spec])
  verifyRegistration(author, data)
  const passed = await runTests(author, change, data, [spec])
  return { name: spec.name, passed }
}

async function manageExisting(author: Author, { action, name }: z.infer<typeof manage>) {
  if (action === 'list') return author.store.list().map(item => summary(item.data, item.scope, item.enabled))
  if (!name) throw new Error('请指定要管理的名称')
  const change = author.store.begin(name)
  const { data, enabled, scope } = change.previous!
  if (action === 'inspect') return { ...summary(data, scope, enabled), content: data.standalone ? undefined : data.content, ...sources(data) }
  await approve(author, change, action, data)
  if (action === 'enable') author.store.validate(data, author.capabilities())
  change.commit(action, () => { if (action === 'enable') verifyRegistration(author, data) })
  return action === 'uninstall' ? { name, deleted: true } : summary(data, scope, action === 'enable')
}

function define<S extends z.ZodType>(name: Parameters<typeof toolDescription>[0], schema: S,
  run: (author: Author, value: z.infer<S>) => Promise<unknown>) {
  const parameters = toJson(z.toJSONSchema(schema)) as Record<string, JsonValue>
  return { name, description: toolDescription(name), parameters, run: (author: Author, raw: unknown) => run(author, schema.parse(raw)) }
}

const definitions = [
  define('create_skill', createSkill, (a, input) => save(a, a.store.begin(input.name, true, input.scope), 'create_skill', skillPackage(input))),
  define('create_tool', createTool, (a, input) => save(a, a.store.begin(input.name, true, input.scope), 'create_tool', toolPackage(input))),
  define('update_skill', updateSkill, (a, input) => {
    const change = a.store.begin(input.name)
    return save(a, change, 'update_skill', skillPackage(input, change.previous!.data))
  }),
  define('update_tool', updateTool, (a, input) => {
    const change = a.store.begin(input.skill ?? input.name)
    return save(a, change, 'update_tool', toolPackage(input, change.previous!.data))
  }),
  define('test_tool', testTool, retest),
  define('manage_capabilities', manage, manageExisting),
]

export function authoringTools(service: SkillService, permissions: PermissionService, sessionId: string, turnId: string,
  scope: SkillScope, capabilities?: () => SkillCapabilities): RuntimeTool[] {
  if (scope.profile !== 'user_chat' || scope.sourceChannel === 'qq') return []
  return definitions.map(({ run, ...definition }) => ({ ...definition, executionMode: 'sequential', revision: 'eden.authoring.v1',
    async execute(raw, context) {
      context.signal.throwIfAborted()
      await service.refresh()
      context.assertCurrent?.()
      const repository = service.repository.forAudience(scope), store = repository.authored(sessionId)
      const catalog = capabilities ?? (() => repository.hostCapabilities())
      return toJson(await run({ service, permissions, sessionId, turnId, context, store, capabilities: catalog }, raw))
    },
  }))
}
