import { businessSocket } from '../http/business-socket.ts'
import { maintenanceActive } from '../../modules/maintenance/index.ts'
import { deviceRoutes } from '../rpc/device.routes.ts'
import { pluginUiRoutes } from '../rpc/plugin-ui.routes.ts'
import { AccountConnection, AccountAuthentication, withAccount } from "../../modules/accounts/index.ts"
import { timingSafeEqual } from "node:crypto"
import type { Server as HttpServer, IncomingMessage } from "node:http"
import { WebSocketServer, WebSocket } from "ws"
import { tokenProtocolPrefix, websocketProtocol, initializeSchema, rpcRequestSchema, streamCompactionCapability } from "@eden/api"
import type { JsonValue } from "@eden/api"
import type { ServerConfig } from "../../bootstrap/config.ts"
import type { RuntimeScope } from "../../bootstrap/runtime-scope.ts"
import { RpcRouter, type RpcRoute } from "../rpc/router.ts"
import { sessionRoutes } from "../rpc/session.routes.ts"
import { AccountEventDelivery } from "./account-event-delivery.ts"
import { observeInbox } from "../../foundation/inbox-events.ts"
import { reminderEventNotifier } from "./reminder-event-notifier.ts"
import { sendWebsocketEvent } from "./event-sender.ts"
import { assertSessionChannel } from "./session-channel.ts"
import { RpcRequestQueue } from "./request-queue.ts"
import { browserHostRoutes } from "../rpc/browser-host.routes.ts"

function assertAdmission(config: ServerConfig): void {
  if (maintenanceActive(config.monWorkspaceRoot)) throw new Error('当前安装正在维护')
}

function authenticated(request: IncomingMessage, config: ServerConfig): boolean {
  const origin = request.headers.origin
  if (origin && !config.allowedOrigins.includes(origin)) return false
  const protocols = (request.headers["sec-websocket-protocol"] ?? "").split(",").map((value) => value.trim())
  if (!protocols.includes(websocketProtocol)) return false
  const token = protocols.find((value) => value.startsWith(tokenProtocolPrefix))?.slice(tokenProtocolPrefix.length)
  if (!token) return false
  const expected = Buffer.from(config.token),
    supplied = Buffer.from(token)
  return supplied.length === expected.length && timingSafeEqual(supplied, expected)
}

export function attachWebsocket(
  server: HttpServer,
  config: ServerConfig,
  resolve: (token: string) => Promise<RuntimeScope>,
): WebSocketServer {
  const websocket = new WebSocketServer({
    noServer: true,
    maxPayload: 2 * 1024 * 1024,
    handleProtocols: (protocols) => (protocols.has(websocketProtocol) ? websocketProtocol : false),
  })
  server.on("upgrade", (request, socket, head) => {
    if (config.coreHttpPort === config.port && businessSocket(request.url)) {
      if (server.listenerCount("upgrade") < 2) socket.destroy()
      return
    }
    if (maintenanceActive(config.monWorkspaceRoot)) { socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n'); socket.destroy(); return }
    const url = new URL(request.url ?? "/", "http://localhost"),
      voice = url.pathname === "/voice/stt/realtime"
    if ((!voice && request.url !== "/rpc") || !authenticated(request, config)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n")
      socket.destroy()
      return
    }
    if (!voice) {
      websocket.handleUpgrade(request, socket, head, (client) => websocket.emit("connection", client, request))
      return
    }
    const encoded = (request.headers["sec-websocket-protocol"] ?? "")
      .split(",")
      .map((value) => value.trim())
      .find((value) => value.startsWith("eden-core."))
      ?.slice(10)
    void resolve(encoded ? Buffer.from(encoded, "base64url").toString("utf8") : "")
      .then((runtime) => {
        return withAccount(runtime.config.account, async () => {
          const id = url.searchParams.get("session_id") ?? ""
          runtime.services.repository.read(id)
          const connect = await runtime.services.realtimeVoice.prepare(id)
          websocket.handleUpgrade(request, socket, head, connect)
        })
      })
      .catch(() => {
        socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n")
        socket.destroy()
      })
  })
  const capacity = { active: 0 }
  websocket.on("connection", (client, request) => {
    const remote = request.socket.remoteAddress
    const desktop = !request.headers.origin && Boolean(remote && /^(::1|(?:::ffff:)?127\.0\.0\.1)$/i.test(remote))
    connectRpc(client, config, resolve, capacity, desktop)
  })
  return websocket
}

function connectRpc(client: WebSocket, config: ServerConfig, resolve: (token: string) => Promise<RuntimeScope>, capacity: { active: number }, desktop: boolean) {
  const lifetime = new AbortController()
  let router: RpcRouter | undefined,
    initialized = false
  let unsubscribe: (() => void) | undefined, refresh: ReturnType<typeof setInterval> | undefined
  let releaseSharedWorkspace: (() => void) | undefined
  let eventDelivery: AccountEventDelivery | undefined
  let beginEvents: (() => void) | undefined
  let closeBrowserHost: (() => void) | undefined
  const sendSerialized = (serialized: string) => {
    if (client.readyState !== WebSocket.OPEN) return
    if (client.bufferedAmount > 4 * 1024 * 1024) {
      eventDelivery?.dispose()
      client.close(1013, "Event stream lagged")
      return
    }
    client.send(serialized)
  }
  const send = (value: unknown) => sendSerialized(JSON.stringify(value))
  const bind = async (token: string, input: ReturnType<typeof initializeSchema.parse>, signal: AbortSignal) => {
    const browserMode = browserRequested(input, desktop)
    const runtime = await resolve(token)
    signal.throwIfAborted()
    if (client.readyState !== WebSocket.OPEN) throw new Error("Connection closed during account initialization")
    const account =
      config.origin === "mon"
        ? new AccountConnection(
            new AccountAuthentication(
              runtime.config.coreBaseUrl ?? config.monIdentity?.coreBaseUrl ?? "http://127.0.0.1:40011",
              config.identityStore,
            ),
            async () => {},
          )
        : undefined
    const delivery = new AccountEventDelivery(account, value => sendWebsocketEvent(client, value),
      (code, reason) => { releaseSharedWorkspace?.(); client.close(code, reason) },
      ranges => withAccount(runtime.config.account, () => runtime.services.repository.events.nextPending(ranges)),
      input.capabilities.includes(streamCompactionCapability))
    eventDelivery = delivery
    const sessionId = input.sessionId
    const firstSequence = sessionId ? withAccount(runtime.config.account, () => {
      runtime.services.repository.readMetadata(sessionId)
      const latest = runtime.services.repository.events.latestSequence(sessionId)
      if (input.afterSeq !== undefined && BigInt(input.afterSeq) > latest) throw new Error("Session cursor is ahead of the durable history")
      return input.afterSeq ?? String(latest)
    }) : undefined
    const browserHost = browserMode ? runtime.services.desktopBrowser.attach(
      message => send({ jsonrpc: '2.0', ...message }),
      id => {
        try { runtime.services.repository.readMetadata(id); return true }
        catch { return false }
      }) : undefined
    closeBrowserHost = browserHost?.close
    const handlers: Record<string, RpcRoute> = browserHost ? browserHostRoutes(browserHost) :
      { ...sessionRoutes(runtime.services.sessions, lifetime.signal), ...runtime.routes,
        ...(account && !sessionId ? deviceRoutes(token, config.identityStore) : {}),
        ...pluginUiRoutes(runtime.services.pluginUi, lifetime.signal) }
    const routes = Object.fromEntries(
      Object.entries(handlers).map(([method, handler]) => [
        method,
        (params: JsonValue, signal?: AbortSignal) => {
          assertSessionChannel(sessionId, method, params)
          const run = () => {
            signal?.throwIfAborted()
            assertAdmission(config)
            if (method.startsWith('sharedWorkspace.') && runtime.services.sharedWorkspace.delegated())
              return runtime.services.sharedWorkspace.forward(method, params, signal)
            return handler(params, signal)
          }
          return account ? delivery.refresh().then(() => account.run(params, run)) : run()
        },
      ]),
    )
    const next = new RpcRouter(
      config.origin,
      routes,
      account
        ? async (token, signal) => {
            await account.initialize(token)
            signal?.throwIfAborted()
            if (account.account?.key !== runtime.config.account?.key) throw new Error("Account runtime mismatch")
            if (client.readyState !== WebSocket.OPEN) throw new Error("Connection closed during account initialization")
            if (!sessionId && !browserMode) releaseSharedWorkspace = runtime.services.sharedWorkspace.attach(async () => {
              await account.refresh()
              if (client.readyState !== WebSocket.OPEN || !account.account) throw new Error("Account connection closed")
              return { accountKey: account.account.key, coreBaseUrl: account.account.coreBaseUrl, token }
            })
          }
        : undefined,
      config.workspaceId,
    )
    if (account)
      refresh = setInterval(() => {
        if (initialized && account.account)
          void delivery.refresh().catch(() => {}) // Delivery closes and clears queued events on failure.
      }, 30000)
    if (browserMode) return next
    const discovered = new Set<string>()
    const notifyReminder = reminderEventNotifier(config.origin, () => delivery.refresh(),
      () => initialized && !lifetime.signal.aborted, send)
    const changed = () => {
      if (!initialized || lifetime.signal.aborted) return
      void delivery.refresh().then(() => {
        if (initialized && !lifetime.signal.aborted)
          send({ jsonrpc: "2.0", method: "inbox.changed", params: { runtimeOrigin: config.origin } })
      }).catch(() => {})
    }
    const stopInbox = input.eventMode === "discovery" ? observeInbox(runtime.services.repository.database, changed) : undefined
    const stopEvents = runtime.services.repository.events.subscribe((event) => {
      if (!initialized || (sessionId && event.sessionId !== sessionId)) return
      if (input.eventMode === "reminders") { notifyReminder(event); return }
      if (input.eventMode !== "discovery") { delivery.publish(event); return }
      if (event.kind.startsWith("desktop.reminder.") || ["turn.completed","turn.failed","input.interrupted","session.archive_updated","session.deleted"].includes(event.kind)) changed()
      if (discovered.has(event.sessionId) && !['turn.started', 'input.queued', 'permission.requested',
        'question.requested', 'media.requested', 'workspace.changed', 'session.archive_updated', 'session.pin_updated'].includes(event.kind)) return
      discovered.add(event.sessionId)
      // Only the first event announces a session. Token streams never enter the control socket.
      void delivery.refresh().then(() => {
        if (!initialized || lifetime.signal.aborted) return
        send({ jsonrpc: "2.0", method: "session.discovered", params: {
          sessionId: event.sessionId, afterSeq: String(BigInt(event.seq) - 1n),
        } })
      }).catch(() => {}) // AccountEventDelivery owns authentication failure and connection closure.
    })
    unsubscribe = () => { stopInbox?.(); stopEvents() }
    beginEvents = () => {
      if (sessionId && firstSequence !== undefined) withAccount(runtime.config.account, () => {
        delivery.replay(sessionId, firstSequence, String(runtime.services.repository.events.latestSequence(sessionId)))
      })
    }
    return next
  }
  const releaseBinding = () => {
    closeBrowserHost?.()
    closeBrowserHost = undefined
    eventDelivery?.dispose()
    eventDelivery = undefined
    unsubscribe?.()
    unsubscribe = undefined
    releaseSharedWorkspace?.()
    releaseSharedWorkspace = undefined
    clearInterval(refresh)
    refresh = undefined
    beginEvents = undefined
    router = undefined
  }
  const queue = new RpcRequestQueue({
    signal: lifetime.signal, activity: config.activity, capacity, send,
    failed: () => client.close(1011, "RPC processing failed"),
    delivered: response => {
      if (initialized) return
      if (!isInitialized(response)) { releaseBinding(); return }
      initialized = true
      beginEvents?.()
      beginEvents = undefined
    },
  })
  client.on("message", (data, binary) => {
    if (maintenanceActive(config.monWorkspaceRoot)) { client.close(1013, 'Installation maintenance'); return }
    if (binary) { client.close(1003, "Binary RPC messages are unsupported"); return }
    let raw: unknown
    try { raw = JSON.parse(data.toString()) }
    catch { send({ jsonrpc: "2.0", id: null, result: null, error: { code: -32700, message: "Invalid JSON" } }); return }
    const request = parseRpcRequest(raw)
    if (!request) {
      send({ jsonrpc: "2.0", id: null, result: null, error: { code: -32602, message: "Invalid request parameters" } })
      return
    }
    const { id } = request
    if (id === undefined) return
    queue.enqueue({ ...request, id }, initialized, async signal => {
      signal.throwIfAborted()
      assertAdmission(config)
      if (!router) {
        if (request.method !== "initialize") throw new Error("Initialize the connection first")
        const input = initializeSchema.parse(request.params)
        if (input.runtimeOrigin !== config.origin) throw new Error("Runtime origin mismatch")
        if (input.workspaceId && input.workspaceId !== config.workspaceId)
          throw new Error('服务属于其他 EDEN 工作区，请使用对应的配置管理和客户端')
        try { router = await bind(input.coreToken ?? "", input, signal) }
        catch (error) { releaseBinding(); throw error }
      }
      assertAdmission(config)
      return router.dispatch(request, signal)
    })
  })
  const cleanup = () => {
    lifetime.abort(new Error("RPC connection closed"))
    releaseBinding()
  }
  client.on("close", cleanup)
  client.on("error", cleanup)
}

function parseRpcRequest(raw: unknown) {
  try { return rpcRequestSchema.parse(raw) }
  catch { return undefined }
}

function isInitialized(response: JsonValue): boolean {
  if (!response || typeof response !== "object" || Array.isArray(response) || response.error !== null) return false
  const result = response.result
  return Boolean(result && typeof result === "object" && !Array.isArray(result) && result.serverName)
}

function browserRequested(input: ReturnType<typeof initializeSchema.parse>, desktop: boolean) {
  if (input.eventMode !== 'browser') return false
  if (!desktop) throw new Error('工作台浏览器需要本机桌面连接')
  return true
}
