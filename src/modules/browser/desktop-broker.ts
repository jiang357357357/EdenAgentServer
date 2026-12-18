import { randomUUID } from 'node:crypto'
import type { BrowserHostOperation, BrowserHostReply, BrowserHostResult, BrowserHostUpdate, SharedBrowserTab } from '@eden/api'

type Notification =
  | { method: 'browser.host.request'; params: { requestId: string; sessionId: string; operation: BrowserHostOperation; revision?: number } }
  | { method: 'browser.host.cancel'; params: { requestId: string } }
type Pending = { operation: BrowserHostOperation; tab?: SharedBrowserTab; finish(error?: Error, result?: BrowserHostResult): void }
type BrowserHost = {
  send(message: Notification): void
  sessionId: string | null
  tabs: Map<string, SharedBrowserTab>
  pending: Map<string, Pending>
}

export class DesktopBrowserBroker {
  private readonly hosts = new Set<BrowserHost>()
  private closed = false

  attach(send: BrowserHost['send'], sessionExists: (id: string) => boolean) {
    if (this.closed) throw new Error('工作台浏览器服务已关闭')
    const host: BrowserHost = { send, sessionId: null, tabs: new Map(), pending: new Map() }
    this.hosts.add(host)
    return {
      update: (input: BrowserHostUpdate) => {
        if (!this.hosts.has(host)) return { accepted: false, shared: [] }
        host.sessionId = input.sessionId && sessionExists(input.sessionId) ? input.sessionId : null
        host.tabs = new Map(input.tabs.filter(tab => sessionExists(tab.sessionId)).map(tab => [tab.tabId, tab]))
        for (const [id, request] of host.pending) {
          if (!request.tab) continue
          const current = host.tabs.get(request.tab.tabId)
          if (current?.revision !== request.tab.revision || current.sessionId !== request.tab.sessionId || current.site !== request.tab.site) {
            this.cancel(host, id, '网页已结束共享或进入接管状态')
          }
        }
        return { accepted: true, shared: [...host.tabs.keys()] }
      },
      reply: ({ requestId, result }: BrowserHostReply) => {
        const pending = host.pending.get(requestId)
        if (!pending) return { accepted: false }
        if (result.kind === 'error') pending.finish(new Error(result.message))
        else if (!validResult(pending.operation, result)) pending.finish(new Error('桌面浏览器返回了意外的结果'))
        else pending.finish(undefined, result)
        return { accepted: true }
      },
      close: () => this.detach(host),
    }
  }

  private detach(host: BrowserHost) {
    this.hosts.delete(host)
    for (const pending of host.pending.values()) pending.finish(new Error('桌面浏览器连接已断开'))
  }

  close() {
    this.closed = true
    for (const host of this.hosts) this.detach(host)
  }

  available(sessionId: string) {
    return [...this.hosts].some(host => host.sessionId === sessionId || [...host.tabs.values()].some(tab => tab.sessionId === sessionId))
  }

  list(sessionId: string) {
    return [...this.hosts].flatMap(host => [...host.tabs.values()].filter(tab => tab.sessionId === sessionId))
  }

  tab(sessionId: string, tabId: string) {
    const match = this.list(sessionId).find(tab => tab.tabId === tabId)
    if (!match) throw new Error('该标签没有共享给当前对话')
    return match
  }

  request(sessionId: string, operation: BrowserHostOperation, signal: AbortSignal, expected?: SharedBrowserTab): Promise<BrowserHostResult> {
    signal.throwIfAborted()
    const host = [...this.hosts].find(candidate => operation.kind === 'open'
      ? candidate.sessionId === sessionId : candidate.tabs.get(operation.tabId)?.sessionId === sessionId)
    if (!host) throw new Error('当前对话没有可用的工作台浏览器连接')
    const tab = operation.kind === 'open' ? undefined : host.tabs.get(operation.tabId)
    if (expected && (tab?.revision !== expected.revision || tab.site !== expected.site)) throw new Error('网页共享状态已变化，请重新选择标签')
    if (tab && [...host.pending.values()].some(pending => pending.tab?.tabId === tab.tabId)) throw new Error('该标签正在处理上一项浏览器操作')
    if (host.pending.size >= 16) throw new Error('工作台浏览器当前繁忙')
    const requestId = randomUUID()
    return new Promise((resolve, reject) => {
      const abort = () => this.cancel(host, requestId, '浏览器操作已取消')
      const timer = setTimeout(() => this.cancel(host, requestId, '工作台浏览器操作超时，请先读取网页确认当前状态'), 20000)
      const finish = (error?: Error, result?: BrowserHostResult) => {
        if (!host.pending.delete(requestId)) return
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        if (error || !result) reject(error ?? new Error('桌面浏览器未返回结果'))
        else resolve(result)
      }
      host.pending.set(requestId, { operation, ...(tab ? { tab } : {}), finish })
      signal.addEventListener('abort', abort, { once: true })
      try { host.send({ method: 'browser.host.request', params: { requestId, sessionId, operation, ...(tab ? { revision: tab.revision } : {}) } }) }
      catch { finish(new Error('桌面浏览器请求发送失败')) }
    })
  }

  private cancel(host: BrowserHost, requestId: string, message: string) {
    const request = host.pending.get(requestId)
    if (!request) return
    request.finish(new Error(message))
    try { host.send({ method: 'browser.host.cancel', params: { requestId } }) }
    catch { /* The call is already settled; there is no receiver to unblock. */ }
  }
}

function validResult(operation: BrowserHostOperation, result: BrowserHostResult) {
  if (operation.kind === 'snapshot') return result.kind === 'snapshot'
  if (operation.kind === 'screenshot') return result.kind === 'image'
  return result.kind === 'ok' && (operation.kind === 'open' ? result.tabId !== undefined : result.tabId === undefined)
}
