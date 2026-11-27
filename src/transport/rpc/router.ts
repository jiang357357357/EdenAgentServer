import { serverVersion } from '../../version.ts'
import { ZodError } from 'zod'
import { initializeSchema, initializeResultSchema, protocolVersion, rpcRequestSchema, toJson } from '@eden/api'
import type { JsonValue, RuntimeOrigin } from '@eden/api'
import { RpcFailure } from './errors.ts'
import { OperationFailure } from '@eden/api'

export type RpcRoute = (params: JsonValue, signal?: AbortSignal) => JsonValue | Promise<JsonValue>

export class RpcRouter {
  private initialized = false
  constructor(private readonly origin: RuntimeOrigin,
    private readonly routes: Record<string, RpcRoute>,
    private readonly authenticate?: (token: string, signal?: AbortSignal) => Promise<void>, private readonly workspaceId?: string) {}

  async dispatch(raw: unknown, signal?: AbortSignal): Promise<JsonValue | undefined> {
    let id: string | number | null = null
    try {
      const request = rpcRequestSchema.parse(raw)
      if (request.id === undefined) return undefined
      id = request.id
      signal?.throwIfAborted()
      let result: JsonValue
      if (request.method === 'initialize') {
        if (this.initialized) throw new RpcFailure(-32002, 'Connection already initialized')
        const params = initializeSchema.parse(request.params)
        if (params.runtimeOrigin !== this.origin) throw new RpcFailure(-32001, 'Runtime origin mismatch')
        this.assertWorkspace(params.workspaceId)
        await this.authenticate?.(params.coreToken ?? '', signal)
        signal?.throwIfAborted()
        result = toJson(initializeResultSchema.parse({ protocolVersion, serverName: 'eden-agent-server', serverVersion,
          agentCoreVersion: 'pi-0.82.0', runtimeOrigin: this.origin, workspaceId: this.workspaceId, capabilities: Object.keys(this.routes) }))
        this.initialized = true
      } else {
        if (!this.initialized) throw new RpcFailure(-32002, 'Initialize the connection first')
        const route = Object.hasOwn(this.routes, request.method) ? this.routes[request.method] : undefined
        if (!route) throw new RpcFailure(-32601, `Method not implemented: ${request.method}`)
        result = await route(request.params, signal)
      }
      return { jsonrpc: '2.0', id, result, error: null }
    } catch (error) {
      const code = error instanceof RpcFailure ? error.code : error instanceof ZodError ? -32602 : -32000
      const message = error instanceof ZodError ? 'Invalid request parameters' : error instanceof Error ? error.message : 'Request failed'
      return toJson({ jsonrpc: '2.0', id, result: null, error: { code, message,
        ...(error instanceof OperationFailure ? { data: error.details } : {}) } })
    }
  }

  private assertWorkspace(expected?: string) {
    if (expected && expected !== this.workspaceId)
      throw new RpcFailure(-32001, '服务属于其他 EDEN 工作区，请使用对应的配置管理和客户端')
  }
}
