import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { TestContext } from 'node:test'
import { EdenDatabase } from '@eden/store'
import { BlobService, BlobRepository } from '../../../src/modules/blobs/index.ts'
import { AttachmentService, AttachmentCheckpoint, ImageProjection, AttachmentRepository } from '../../../src/modules/attachments/index.ts'
import { SessionRepository } from '../../../src/modules/sessions/index.ts'
import { InputRepository } from '../../../src/modules/sessions/input/input-repository.ts'

export async function attachmentFixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'eden-durable-attachments-'))
  const filename = path.join(root, 'test.sqlite'), database = new EdenDatabase(filename, 'local')
  const blobs = new BlobService(path.join(root, 'blobs'), new BlobRepository(database))
  const attachments = new AttachmentService(blobs, undefined, new ImageProjection(blobs, database))
  const repository = new SessionRepository(database, 'local')
  repository.useAttachmentStorage(new AttachmentCheckpoint(blobs))
  const inputs = new InputRepository(database, repository.events), catalog = new AttachmentRepository(database)
  const disposers: (() => Promise<void> | void)[] = []
  t.after(async () => { for (const close of disposers.reverse()) await close(); database.close(); await rm(root, { recursive: true, force: true }) })
  return { root, filename, database, blobs, attachments, repository, inputs, catalog, beforeClose(close: () => Promise<void> | void) { disposers.push(close) } }
}
