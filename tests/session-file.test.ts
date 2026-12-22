import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync, writeFileSync, truncateSync } from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { serviceSignature } from '@eden/integrations'
import { EdenDatabase } from '@eden/store'
import { accountKey, withAccount } from '../src/modules/accounts/index.ts'
import { BlobRepository, BlobService } from '../src/modules/blobs/index.ts'
import { SessionRepository } from '../src/modules/sessions/index.ts'
import { WorkspaceService } from '../src/modules/workspace/index.ts'
import { sessionAttachmentLimit, sessionFileTool } from '../src/modules/session-files/index.ts'
import { MobileSessionsHttp, mobileSessionsPath } from '../src/transport/http/mobile-sessions.ts'
import type { AccountRuntimes } from '../src/bootstrap/account-runtimes.ts'

test('signed mobile downloads are immutable and bound to the session, message and blob', async t => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'eden-session-')))
  const db = new EdenDatabase(':memory:', 'mon')
  const repository = new SessionRepository(db, 'mon')
  const blobs = new BlobService(path.join(dir, 'blobs'), new BlobRepository(db), 100_000_000)
  const workspace = new WorkspaceService(db, [], dir)
  const secret = randomUUID(), coreBaseUrl = 'http://fixture.local', userId = '17'
  const api = new MobileSessionsHttp({ config: { origin: 'mon', monIdentity: { secret, coreBaseUrl } },
    get: async () => ({ services: { sessions: { repository }, blobs, speech: { list: () => [] } } }),
  } as unknown as AccountRuntimes)
  const server = createServer((req, res) => void api.handle(req, res))
  t.after(() => { server.closeAllConnections(); server.close(); db.close(); rmSync(dir, { recursive: true, force: true }) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as { port: number }
  async function read(session_id: string, asset?: { id: string; event_id: string; offset?: number }) {
    const body = Buffer.from(JSON.stringify({ user_id: userId, session_id, asset }))
    const scope = 'mobile:sessions:read', time = String(Math.floor(Date.now() / 1000)), nonce = randomUUID().replaceAll('-', '')
    return fetch('http://127.0.0.1:' + address.port + mobileSessionsPath, { method: 'POST', body,
      headers: { 'x-mon-service-id': 'moncore', 'x-mon-service-timestamp': time, 'x-mon-service-nonce': nonce,
        'x-mon-service-scope': scope, 'x-mon-service-signature': serviceSignature(secret, 'moncore', scope, time, nonce, mobileSessionsPath, body) } })
  }
  await withAccount({ userId, coreBaseUrl, key: accountKey(coreBaseUrl, userId) }, async () => {
    const id = repository.create('mobile').id, other = repository.create('other').id
    const tool = sessionFileTool(repository, blobs, workspace, id, randomUUID())
    const attach = (path: string) => tool.execute({ path }, { callId: randomUUID(), signal: new AbortController().signal })
    for (const [name, bytes, mime] of [
      ['中文 报告.txt', Buffer.from('老师好'), 'text/plain'], ['报告.pdf', Buffer.from('%PDF-1.7'), 'application/pdf'],
      ['图片.png', Buffer.from('89504e470d0a1a0a', 'hex'), 'image/png'],
    ] as const) {
      const file = path.join(dir, name)
      writeFileSync(file, bytes)
      await attach(name)
      writeFileSync(file, 'changed')
      const page = await read(id)
      assert.equal(page.status, 200)
      const result = await page.json() as { messages: { parts: Record<string, string | number>[] }[] }
      const part = result.messages.flatMap(m => m.parts).find(p => p.name === name)!
      assert.equal(part.byte_length, bytes.length)
      assert.equal(part.sha256, createHash('sha256').update(bytes).digest('hex'))
      const ref = { id: String(part.asset), event_id: String(part.event_id) }
      const chunk = await read(id, { ...ref, offset: 0 })
      assert.equal(chunk.headers.get('content-type'), 'application/octet-stream')
      assert.deepEqual(Buffer.from(await chunk.arrayBuffer()), bytes)
      assert.equal((await read(other, { ...ref, offset: 0 })).status, 404)
      assert.equal((await read(id, { ...ref, offset: bytes.length + 1 })).status, 416)
      const download = await read(id, ref)
      assert.equal(download.status, 200)
      assert.deepEqual(await download.json(), { mime, data: bytes.toString('base64') })
      assert.equal((await read(other, ref)).status, 404)
      assert.equal((await read(id, { ...ref, id: randomUUID() })).status, 404)
      const event = repository.events.messageEvent(id, ref.event_id)!
      repository.events.append(id, event.turnId, 'message.deleted', { messageId: (event.payload as { messageId: string }).messageId })
      assert.equal((await read(id, ref)).status, 404)
      assert.equal((await read(id, { ...ref, offset: 0 })).status, 404)
    }
    await assert.rejects(attach('../outside.txt'))
    assert.equal(sessionAttachmentLimit, 100_000_000)
    truncateSync(path.join(dir, '报告.pdf'), sessionAttachmentLimit)
    await attach('报告.pdf')
    const page = await read(id)
    const body = await page.text()
    assert.ok(body.length < 4096)
    const part = JSON.parse(body).messages[0].parts[0]
    const ref = { id: part.asset, event_id: part.event_id }
    assert.equal(part.byte_length, sessionAttachmentLimit)
    assert.equal((await read(id, ref)).status, 413)
    const hash = createHash('sha256')
    for (let offset = 0; offset < sessionAttachmentLimit; offset += 1048576) {
      const chunk = await read(id, { ...ref, offset })
      assert.equal(chunk.status, 200)
      const data = Buffer.from(await chunk.arrayBuffer())
      assert.equal(data.length, Math.min(sessionAttachmentLimit - offset, 1048576))
      hash.update(data)
    }
    assert.equal(hash.digest('hex'), part.sha256)
    truncateSync(path.join(dir, '报告.pdf'), sessionAttachmentLimit + 1)
    await assert.rejects(attach('报告.pdf'), /100 MB/)
  })
})
