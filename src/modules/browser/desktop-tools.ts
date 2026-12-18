import { z } from 'zod'
import { browserAddressSchema, toJson, type BrowserHostOperation, type JsonValue } from '@eden/api'
import type { RuntimeTool } from '@eden/runtime-pi'
import type { BlobService } from '../blobs/index.ts'
import type { PermissionService } from '../permissions/index.ts'
import { toolDescription } from '../../model-prompts/tool-descriptions.ts'
import type { DesktopBrowserBroker } from './desktop-broker.ts'

const tabId = z.string().uuid()
const ref = z.string().min(1).max(128)
const action = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('navigate'), tabId, url: browserAddressSchema }).strict(),
  z.object({ kind: z.literal('click'), tabId, ref }).strict(),
  z.object({ kind: z.literal('fill'), tabId, ref, text: z.string().max(4000) }).strict(),
  z.object({ kind: z.literal('scroll'), tabId, pixels: z.number().int().min(-3000).max(3000) }).strict(),
])

type DesktopToolName = 'list_browser_tabs' | 'open_browser_tab' | 'read_browser_tab' | 'operate_browser_tab'

function define<S extends z.ZodType>(name: DesktopToolName, input: S,
  run: (params: z.output<S>, context: Parameters<RuntimeTool['execute']>[1]) => Promise<JsonValue>): RuntimeTool {
  // Model APIs expect the top-level tool schema to be an object.
  return { name, revision: 'eden.browser.workbench.v1', executionMode: 'sequential', description: toolDescription(name),
    parameters: toJson(z.toJSONSchema(input, { io: 'input' })) as Record<string, JsonValue>,
    execute: (raw, context) => run(input.parse(raw), context) }
}

export function desktopBrowserTools(broker: DesktopBrowserBroker, permissions: PermissionService, blobs: BlobService,
  sessionId: string, turnId: string): RuntimeTool[] {
  if (!broker.available(sessionId)) return []
  const runRead = define('read_browser_tab', z.object({ tabId, mode: z.enum(['page', 'screenshot']).default('page') }).strict(),
    async (input, context) => {
      const tab = broker.tab(sessionId, input.tabId)
      const kind = input.mode === 'screenshot' ? 'screenshot' : 'snapshot'
      const result = await broker.request(sessionId, { kind, tabId: input.tabId }, context.signal, tab)
      if (result.kind === 'image') {
        const image = await blobs.put(Buffer.from(result.data, 'base64'), 'image/jpeg')
        return toJson({ tabId: input.tabId, screenshot: { blobId: image.id, mime: 'image/jpeg' } })
      }
      if (result.kind !== 'snapshot') throw new Error('桌面浏览器未返回网页快照')
      return toJson({ tabId: input.tabId, url: tab.url, title: tab.title, page: result.text, elements: result.elements })
    })
  runRead.resultImages = async result => {
    const screenshot = (result as { screenshot?: { blobId: string } })?.screenshot
    if (!screenshot) return []
    const { bytes } = await blobs.read(screenshot.blobId)
    return [{ type: 'image', data: bytes.toString('base64'), mimeType: 'image/jpeg' }]
  }
  const consent = (kind: string, site: string, operation: BrowserHostOperation, context: Parameters<RuntimeTool['execute']>[1]) =>
    permissions.request({ ...context, sessionId, turnId }, 'browser.' + kind, site,
      toJson({ operation: operation.kind, ...('tabId' in operation ? { tabId: operation.tabId } : {}) }))
  return [
    define('list_browser_tabs', z.object({}).strict(), async () => toJson(broker.list(sessionId)
      .map(tab => ({ tabId: tab.tabId, title: tab.title, url: tab.url })))),
    define('open_browser_tab', z.object({ url: browserAddressSchema }).strict(), async ({ url }, context) => {
      const operation = { kind: 'open', url } as const
      await consent('open', new URL(url).origin, operation, context)
      return toJson(await broker.request(sessionId, operation, context.signal))
    }),
    runRead,
    define('operate_browser_tab', z.object({ action }).strict(), async ({ action: operation }, context) => {
      const tab = broker.tab(sessionId, operation.tabId)
      if (operation.kind === 'navigate' && new URL(operation.url).origin !== tab.site) throw new Error('请让用户在工作台打开并共享新站点')
      if (operation.kind !== 'scroll') await consent('interact', tab.site, operation, context)
      return toJson(await broker.request(sessionId, operation, context.signal, tab))
    }),
  ]
}
