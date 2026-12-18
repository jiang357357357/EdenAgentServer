import { z } from 'zod'
import { jsonValue, skillCreateSchema, skillNameSchema } from '@eden/api'
import { assertToolInput } from '@eden/plugin-sdk'
import { generatedSkillSnapshot } from './generated-snapshot.ts'
import { snapshot, type SkillSnapshot } from './snapshot.ts'

const scope = z.enum(['session', 'project', 'user', 'role', 'channel']).optional()
const toolName = z.string().regex(/^[a-z][a-z0-9_]{1,63}$/)
const tests = z.array(z.object({ input: z.record(z.string(), jsonValue), expected: jsonValue }).strict()).min(1).max(8)
const tool = z.object({
  name: toolName, description: z.string().trim().min(1).max(4000),
  parameters: z.record(z.string(), jsonValue), outputSchema: z.record(z.string(), jsonValue).optional(),
  code: z.string().trim().min(1).max(65536), tests,
}).strict()
const attachments = z.array(z.object({
  path: z.string().regex(/^(references|scripts)\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}\.(md|txt|csv|json|mjs|js)$/),
  content: z.string().max(65536),
}).strict()).max(16)
const bundle = { tools: z.array(tool).max(8).optional(), files: attachments.optional() }
export const createSkill = skillCreateSchema.extend({ ...bundle, scope })
export const updateSkill = skillCreateSchema.partial({ content: true, description: true }).extend(bundle)
export const createTool = tool.extend({ scope })
export const updateTool = tool.extend({ skill: skillNameSchema.optional() })
export const testTool = z.object({ name: toolName, skill: skillNameSchema.optional(), tests: tests.optional() }).strict()
export const manage = z.object({ action: z.enum(['list', 'inspect', 'enable', 'disable', 'uninstall']), name: skillNameSchema.optional() }).strict()
export type ToolSpec = z.infer<typeof tool>
type SkillSpec = z.infer<typeof updateSkill>

const encode = (text: string) => Buffer.from(text).toString('base64')
const decode = (bytes: string) => Buffer.from(bytes, 'base64').toString('utf8')
const before = 'const main = async (input) => {\n'
const after = '\n}\nlet raw = ""\nprocess.stdin.setEncoding("utf8")\nfor await (const chunk of process.stdin) raw += chunk\nprocess.stdout.write(JSON.stringify(await main(JSON.parse(raw))))\n'
const script = (name: string) => 'scripts/tool-' + name + '.mjs'

export function sources(data: SkillSnapshot) {
  const tools = (data.codeTools ?? []).map(item => {
    const code = decode(data.files[script(item.name)]!)
    if (!code.startsWith(before) || !code.endsWith(after)) throw new Error('工具源文件格式不匹配')
    return tool.parse({ name: item.name, description: item.description, parameters: item.parameters, outputSchema: item.outputSchema,
      code: code.slice(before.length, -after.length), tests: JSON.parse(decode(data.files['tests/' + item.name + '.json']!)) })
  })
  const files = Object.entries(data.files).filter(([key]) => key.startsWith('references/') ||
    (key.startsWith('scripts/') && !tools.some(item => key === script(item.name))))
    .map(([path, bytes]) => ({ path, content: decode(bytes) }))
  return { tools, files }
}

export function skillPackage(input: SkillSpec, previous?: SkillSnapshot) {
  if (previous?.standalone) throw new Error('独立工具请使用 update_tool')
  const existing = previous && sources(previous)
  let content = input.content ?? previous!.content
  // A body-only edit keeps the original channel restrictions, profiles and explicit dependencies.
  if (previous && !/^---\r?\n/.test(content)) content = (previous.content.match(/^---\n[\s\S]*?\n---\n/)?.[0] ?? '') + content
  const base = generatedSkillSnapshot({ name: input.name, description: input.description ?? previous!.description,
    content }, 'user_chat')
  return packageFiles(base, input.tools ?? existing?.tools ?? [], input.files ?? existing?.files ?? [])
}

export function toolPackage(input: ToolSpec & { skill?: string | undefined }, previous?: SkillSnapshot) {
  const spec = tool.parse({ name: input.name, description: input.description, code: input.code, parameters: input.parameters,
    outputSchema: input.outputSchema, tests: input.tests })
  if (input.skill) {
    if (!previous || previous.standalone || !previous.codeTools?.some(item => item.name === spec.name))
      throw new Error('指定技能没有这个工具')
    return skillPackage({ name: input.skill, tools: sources(previous).tools.map(item => item.name === spec.name ? spec : item) }, previous)
  }
  if (previous && !previous.standalone) throw new Error('更新技能自带的工具时请指定 skill')
  const base = generatedSkillSnapshot({ name: input.name, description: input.description, content: input.name }, 'user_chat')
  return { ...packageFiles(base, [spec], []), standalone: true }
}

function packageFiles(base: SkillSnapshot, tools: ToolSpec[], extras: z.infer<typeof attachments>) {
  const files = { ...base.files }, names = new Set<string>()
  for (const { name, description, parameters, outputSchema, code, tests } of tools) {
    if (names.has(name)) throw new Error('工具名称重复 ' + name)
    names.add(name)
    files[script(name)] = encode(before + code + after)
    files['tools/' + name + '.json'] = encode(JSON.stringify({ schemaVersion: 1, name, description, parameters, outputSchema,
      command: ['node', script(name)], timeoutSeconds: 10 }, null, 2))
    files['tests/' + name + '.json'] = encode(JSON.stringify(tests, null, 2))
  }
  const paths = new Set(Object.keys(files))
  for (const file of extras) {
    if (paths.has(file.path.toLowerCase()) || /\/(con|prn|aux|nul|com\d|lpt\d)\./i.test(file.path)) throw new Error('文件名重复或无效 ' + file.path)
    paths.add(file.path.toLowerCase())
    files[file.path] = encode(file.content)
  }
  const result = snapshot(files, base.name)
  if (result.totalBytes > 1024 * 1024 || tools.reduce((sum, item) => sum + item.tests.length, 0) > 16)
    throw new Error('自建能力最多 1 MiB、16 个测试用例')
  for (const item of tools) for (const example of item.tests) {
    assertToolInput(item.parameters, example.input)
    if (item.outputSchema) assertToolInput(item.outputSchema, example.expected)
  }
  return tools.length ? { ...result, authoredCode: true } : result
}
