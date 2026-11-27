import { createServer } from 'node:http'
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { EdenDatabase } from '@eden/store'
import { toJson } from '@eden/api'
import { createServices } from '../../../src/bootstrap/services.ts'
import { loadConfig } from '../../../src/bootstrap/config.ts'
import { MonConnectionRepository } from '../../../src/modules/mon/connection-repository.ts'
import { NapcatClient } from '../../../src/modules/mon/index.ts'
import { stickerTools } from '../../../src/modules/stickers/index.ts'
import { AttachmentRepository } from '../../../src/modules/attachments/index.ts'
import { InputRepository } from '../../../src/modules/sessions/input/input-repository.ts'
import { QqSharedRepository } from '../../../src/modules/qq-channel/shared-repository.ts'
import { claimGroupFixture } from '../mon/qq-shared-support.ts'
import { accountKey, withAccount } from '../../../src/modules/accounts/index.ts'

export const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')
export const metadata = { name: '开心', description: '开心地笑', emotion: '高兴', intent: '表达开心', aliases: ['笑笑', '高兴'] }

export async function stickerFixture(channel: 'app' | 'qq' | 'group' | 'douyin' | 'douyin-group' = 'app') {
  const root = await mkdtemp(path.join(os.tmpdir(), 'eden-stickers-'))
  const requests: { method: string; path: string; body: Buffer; headers: import('node:http').IncomingHttpHeaders }[] = []
  const uploaded: FormData[] = []
  let base = '', status = 'success', image: Buffer = gif, imageMime = 'image/gif', nextId = 2
  let afterCatalog: (() => void) | undefined
  let afterImage: (() => void) | undefined, afterUpload: (() => void) | undefined
  const douyin = channel.startsWith('douyin'), binding = randomUUID(), uploadedAsset = randomUUID()
  let revision = binding
  const mediaUploads: Buffer[] = [], mediaSends: Record<string, unknown>[] = [], deliveryReceipts = new Map<string, Record<string, unknown>>()
  let catalog = [{ id: 1, character_id: 9, ...metadata, image_url: '', enabled: true }]
  const core = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const body = Buffer.concat(chunks), url = request.url ?? ''
      requests.push({ method: request.method!, path: url, body, headers: request.headers })
      if (url === '/image.gif' || url === '/sticker.webp') { afterImage?.(); response.writeHead(200, { 'content-type': imageMime }).end(image); return }
      if (douyin && url === '/') { response.setHeader('Set-Cookie', 'eden_douyin=sticker_fixture; HttpOnly'); response.end(); return }
      if (douyin && url.startsWith('/api/') && !url.startsWith('/api/characters/')) {
        if (request.headers.cookie !== 'eden_douyin=sticker_fixture' || request.headers['x-douyin-account'] !== '100' || request.headers['x-douyin-binding'] !== binding)
          throw new Error('Sticker delivery lost its account/binding/cookie headers')
        response.setHeader('content-type', 'application/json')
        if (url === '/api/agent-context') { response.end(JSON.stringify({ userId: '7', accountId: '100', revision })); return }
        if (url.startsWith('/api/media/upload?')) { mediaUploads.push(body); afterUpload?.(); response.end(JSON.stringify({ id: uploadedAsset })); return }
        if (url === '/api/send') {
          const input = JSON.parse(body.toString())
          let receipt = deliveryReceipts.get(input.operationId)
          if (!receipt) {
            mediaSends.push(input)
            receipt = { id: randomUUID(), phase: status === 'pending' ? 'running' : 'completed',
              businessStatus: status === 'success' || status === 'unconfirmed' ? 'succeeded' : status === 'failed' ? 'failed' : status === 'pending' ? 'pending' : 'uncertain',
              confirmed: status === 'success', result: { status: status === 'success' || status === 'unconfirmed' ? 'acknowledged' : status === 'failed' ? 'rejected' : 'uncertain', serverMessageId: 'platform-message-secret' } }
            deliveryReceipts.set(input.operationId, receipt)
          }
          if (status === 'disconnect') { response.destroy(); return }
          response.end(JSON.stringify(receipt)); return
        }
        if (url.startsWith('/api/operations/status?')) {
          const id = new URL(url, base).searchParams.get('id')
          response.end(JSON.stringify([...deliveryReceipts.values()].find(value => value.id === id))); return
        }
      }
      if (url.startsWith('/api/characters/9/stickers/') && request.method === 'GET') {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(catalog)); return
      }
      if (url === '/api/characters/9/stickers/' && request.method === 'POST') {
        const form = await new Request(base + url, { method: 'POST', headers: { 'content-type': request.headers['content-type']! }, body }).formData()
        uploaded.push(form)
        const sticker = { id: nextId++, character_id: 9, name: String(form.get('name')), description: String(form.get('description')),
          emotion: String(form.get('emotion')), intent: String(form.get('intent')), aliases: JSON.parse(String(form.get('aliases'))),
          image_url: base + '/image.gif', enabled: true }
        catalog.push(sticker)
        response.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify(sticker)); return
      }
      if (url.startsWith('/api/characters/9/stickers/') && request.method === 'DELETE') {
        const id = Number(url.split('/').at(-2)); catalog = catalog.filter(item => item.id !== id)
        response.writeHead(204).end(); return
      }
      if (url === '/api/devices/qq_bot/actions/execute/') {
        const input = JSON.parse(body.toString())
        const result = input.action === '__capabilities__' ? { protocol: 'napcat-action.v1', actions: {
          send_private_sticker: { description: '发送表情包', mutating: true, target: 'user', parameters: {} },
          send_group_sticker: { description: '发送表情包', mutating: true, target: 'group', parameters: {} },
        } } : { message_id: 'platform-message-secret', request_id: 'platform-trace-secret' }
        if (input.action === '__capabilities__') afterCatalog?.()
        if (status === 'disconnect' && input.action !== '__capabilities__') { response.destroy(); return }
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: {
          request_id: input.request_id, action: input.action, status: input.action === '__capabilities__' ? 'success' : status, result,
        } })); return
      }
      response.writeHead(404).end()
    } catch (error) { response.writeHead(500).end(String(error)) }
  })
  await new Promise<void>(resolve => core.listen(0, '127.0.0.1', resolve))
  const address = core.address()
  if (!address || typeof address === 'string') throw new Error('Missing fixture address')
  base = `http://127.0.0.1:${address.port}`; catalog[0]!.image_url = base + '/image.gif'
  const database = new EdenDatabase(':memory:', 'mon')
  const identity = { coreBaseUrl: base, userId: '7', secret: 'fixture-only-secret' }
  const services = createServices(database, { ...loadConfig({ EDEN_AGENT_DATA_ROOT: root }, root), origin: 'mon', monIdentity: identity, monWorkspaceRoot: root })
  const session = services.repository.create('表情包', [{ assistantId: 1, characterId: 9 }], null,
    { purpose: 'user_chat', sourceChannel: douyin ? 'douyin' : channel === 'app' ? 'app' : 'qq' })
  const account = { key: accountKey(base, '7'), userId: '7', coreBaseUrl: base }
  services.repository.ownership.assign(session.id, account.key)
  database.transaction(() => new MonConnectionRepository(database).saveInTransaction(session.id, { coreBaseUrl: base, coreToken: 'fixture-token' }))
  if (channel === 'qq') {
    database.connection.prepare('INSERT INTO qq_channel_conversations VALUES(?,?,?,?)').run('111111', '222222', session.id, Date.now())
    services.permissions.setQqMode('111111', '222222', 'full_access')
  } else if (channel === 'group') new QqSharedRepository(database).bind(session.id, '111111', '333333')
  services.permissions.setMode('takeover')
  if (channel === 'group') services.permissions.setQqMode('111111', '222222', 'full_access', '333333')
  if (douyin) {
    database.connection.prepare('INSERT INTO douyin_conversations VALUES(?,?,?,?,?,?)').run('7', '100', channel === 'douyin-group' ? 'group' : 'private', '200', binding, session.id)
    await mkdir(path.join(root, 'DLC', 'DouyinBot'), { recursive: true })
    await writeFile(path.join(root, 'DLC', 'DouyinBot', '.monconfig'), JSON.stringify({ server: { port: address.port } }))
  }
  const attachment = await withAccount(account, () => services.blobs.put(gif, 'image/gif'))
  const snapshots = await services.attachments.snapshot([{ blobId: attachment.id, mime: 'image/gif', filename: 'smile.gif' }])
  const inputs = new InputRepository(database, services.repository.events)
  const inputMetadata = { attachments: toJson(snapshots), sourceChannel: douyin ? 'douyin' : channel === 'app' ? 'app' : 'qq',
    participants: [{ assistantId: 1, characterId: 9 }], ...(douyin ? { channelContext: { channel: 'douyin', kind: channel === 'douyin-group' ? 'group' : 'private', senderId: '200' } } : {}) }
  const input = channel === 'group' ? claimGroupFixture(database, services.repository, session.id, '111111', '333333', '222222', inputMetadata) : (() => {
    inputs.enqueue(session.id, '收藏这个表情包', randomUUID(), toJson(inputMetadata))
    return inputs.claim(session.id)!
  })()
  const napcat = new NapcatClient(services.repository, identity)
  const toolset = stickerTools(services.mon, napcat, services.repository, services.permissions, new AttachmentRepository(database),
    services.attachments, session.id, input.turnId, undefined, root)
  const context = () => ({ signal: new AbortController().signal, callId: randomUUID() })
  return { ...services, root, database, session, input, inputs, base, requests, uploaded, attachment, toolset, context, mediaUploads, mediaSends,
    tool(name: string) { return toolset.find(tool => tool.name === name)! },
    execute(name: string, args: Record<string, unknown>) { return this.tool(name).execute(args, context()) },
    status(value: string) { status = value }, image(value: Buffer, mime = 'image/gif') { image = value; imageMime = mime },
    stickerPath(value: string) { catalog[0]!.image_url = base + value },
    afterCatalog(callback: () => void) { afterCatalog = callback },
    afterImage(callback: () => void) { afterImage = callback }, afterUpload(callback: () => void) { afterUpload = callback },
    revokeDouyin() { revision = randomUUID() },
    async close() {
      await services.memoryExtractions.close()
      await Promise.all([services.sessions.close(), services.mon.close(), services.plugins.close(), services.companion.close(), services.qqChannelBridge?.close()])
      services.questions.close(); database.close()
      await new Promise<void>(resolve => core.close(() => resolve()))
      await rm(root, { recursive: true, force: true })
    } }
}
