import { createServer } from 'node:http'
import { randomUUID, createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { EdenDatabase } from '@eden/store'
import { recordedModel } from '@eden/runtime-pi/testing'
import type { JsonValue } from '@eden/api'
import type { TestContext } from 'node:test'
import { SessionRepository, SessionService } from '../../../src/modules/sessions/index.ts'
import { BlobRepository, BlobService } from '../../../src/modules/blobs/index.ts'
import { AttachmentService, AttachmentRepository, attachmentTool } from '../../../src/modules/attachments/index.ts'
import { WorkspaceService } from '../../../src/modules/workspace/index.ts'
import { PermissionService } from '../../../src/modules/permissions/index.ts'
import { VideoService, VideoSources, VideoContextBackend, videoTools, videoStorageLocation } from '../../../src/modules/video/index.ts'
import { DouyinChannelBridge, DouyinToolClient, trackDouyinVideoTools } from '../../../src/modules/douyin-channel/index.ts'
import type { MonBindingService } from '../../../src/modules/mon/index.ts'
import { modelTool } from '../../../src/modules/tool-results/index.ts'
import { mockSharedCatalog } from './qq-shared-catalog.ts'
import { makeVideo, runtimeRoot } from '../video/fixture.ts'

const object = (value: unknown): Record<string, any> => value && typeof value === 'object' ? value as Record<string, any> : {}
export async function nativeVideoFixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'eden-douyin-video-'))
  const project = path.join(root, 'workspace'); await mkdir(project)
  const filename = path.join(project, 'scenes.mp4'); await makeVideo(filename)
  const bytes = await readFile(filename), assetId = randomUUID(), bindingId = randomUUID()
  const db = new EdenDatabase(':memory:', 'mon'), repository = new SessionRepository(db, 'mon')
  const blobs = new BlobService(path.join(root, 'blobs'), new BlobRepository(db), 100 * 1024 * 1024)
  const attachments = new AttachmentService(blobs, 100 * 1024 * 1024), attachmentRepository = new AttachmentRepository(db)
  const workspace = new WorkspaceService(db, [], project), permissions = new PermissionService(db, repository.events)
  permissions.setMode('takeover')
  const accountRoot = path.join(root, 'realms', 'mon', 'accounts', 'a'.repeat(64), 'storage')
  const storage = videoStorageLocation(accountRoot, 'win32', { LOCALAPPDATA: path.join(root, 'appdata') })
  const videoService = new VideoService(storage.root, new VideoContextBackend(runtimeRoot), new VideoSources(attachmentRepository, attachments), storage.namespace)
  const replies: Parameters<typeof recordedModel>[0] = [{ tool: 'read_attachment', input: { action: 'list' } }]
  const model = await recordedModel(replies); model.config.contextWindow = 262144
  const catalog = mockSharedCatalog(t, model.config); catalog.isMultimodal = true
  const calls: string[] = [], prepared: Record<string, any>[] = []
  let reads = 0, currentBinding = bindingId, corrupt = false
  const server = createServer((request, response) => {
    if (request.url === '/') { response.setHeader('Set-Cookie', 'eden_douyin=isolated_cookie; HttpOnly'); response.end(); return }
    assertHeaders(request.headers, bindingId)
    if (request.url === '/api/media/bytes?assetId=' + assetId) {
      reads++; response.setHeader('Content-Type', 'video/mp4'); response.end(corrupt ? Buffer.alloc(bytes.length) : bytes); return
    }
    response.setHeader('Content-Type', 'application/json')
    if (request.url === '/api/agent-context') { response.end(JSON.stringify({ userId: '7', accountId: '100', revision: currentBinding })); return }
    if (request.url === '/api/media/status?assetId=' + assetId) {
      response.end(JSON.stringify({ id: assetId, kind: 'video', state: 'ready', mime: 'video/mp4', bytes: bytes.length })); return
    }
    response.writeHead(404).end('{}')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const client = new DouyinToolClient(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
  const next = (name: string, raw: JsonValue) => {
    const result = object(raw), body = object(result.structuredContent ?? result)
    if (name === 'read_attachment') replies.push({ tool: 'inspect_video', input: { source: { attachment: body.attachments[0].blobId } } })
    if (name === 'inspect_video') {
      const snapshots = db.connection.prepare("SELECT metadata_json FROM inputs WHERE state='running' LIMIT 1").get()!
      const blob = JSON.parse(String(snapshots.metadata_json)).attachments[0].blobId
      replies.push({ tool: 'prepare_video', input: { source: { attachment: blob }, sampling: { mode: 'timestamps', timestamps_seconds: [1, 3, 5, 7], near_duplicates: { enabled: false } } } })
    }
    if (name === 'prepare_video') { prepared.push(body); replies.push({ tool: 'read_video_timeline', input: { job_id: body.job_id } }) }
    if (name === 'read_video_timeline') {
      const frame_ids = String(body.content).split('\n').filter(line => line.startsWith('F\t')).map(line => line.split('\t')[2])
      replies.push({ tool: 'get_video_frames', input: { job_id: prepared.at(-1)!.job_id, frame_ids, max_frames: 4 } })
    }
    if (name === 'get_video_frames') replies.push({ text: '合成视频摘要：四个场景已读取，声音处理已完成。' })
  }
  const sessions = new SessionService(repository, model.config, (id, turnId) => [
    attachmentTool(attachmentRepository, attachments, id, turnId),
    ...trackDouyinVideoTools(db, videoTools(videoService, permissions, workspace, { sessionId: id, turnId, actorId: undefined, qq: false }), id, turnId),
  ].map(modelTool).map(tool => ({ ...tool, async execute(input, context) {
    calls.push(tool.name); const result = await tool.execute(input, context); next(tool.name, result); return result
  } })), undefined, undefined, undefined, attachments)
  const identity = { coreBaseUrl: 'https://fixture.invalid', secret: 'synthetic-douyin-secret', userId: '7' }
  const bridge = new DouyinChannelBridge(identity, db, sessions, { catalog: async () => {} } as unknown as MonBindingService, blobs, permissions, undefined, client)
  const input = { schema_version: 'douyin-turn.v2', user_id: '7', account_id: '100', kind: 'private', target_id: '200', sender_id: '200',
    binding_id: bindingId, character_id: 2, message_id: 'native-video-1', text: '看完分享的视频',
    video: { asset_id: assetId, filename: 'shared-video.mp4', mime: 'video/mp4', byte_length: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') } }
  const status = (inputId: string) => bridge.status({ user_id: '7', account_id: '100', kind: 'private', target_id: '200', input_id: inputId })
  return { root, db, bytes, blobs, sessions, bridge, model, replies, input, status, calls, prepared, catalog, reads: () => reads,
    revoke() { currentBinding = randomUUID() }, restore() { currentBinding = bindingId }, corrupt(value: boolean) { corrupt = value },
    async close() {
      await bridge.close(); await sessions.close(); await videoService.close(); await model.close()
      server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()))
      db.close(); await rm(root, { recursive: true, force: true })
    } }
}
function assertHeaders(headers: import('node:http').IncomingHttpHeaders, binding: string) {
  if (headers.cookie !== 'eden_douyin=isolated_cookie' || headers['x-douyin-account'] !== '100' || headers['x-douyin-binding'] !== binding)
    throw new Error('Isolated video transport lost its account/binding authentication')
}
