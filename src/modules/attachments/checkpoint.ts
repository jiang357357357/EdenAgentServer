import { attachmentSnapshotSchema, toJson } from '@eden/api'
import type { JsonValue, RuntimeCheckpoint } from '@eden/api'
import { validCheckpointImage } from '@eden/runtime-pi'
import type { BlobService } from '../blobs/index.ts'
import { assertImageSignature, imageMime } from './image-kind.ts'

const object = (value: JsonValue | undefined) => value && typeof value === 'object' && !Array.isArray(value) ? value : undefined

/** Only SDK message content is transformed. Tool-owned JSON, text, linkage and audit receipts remain opaque. */
export class AttachmentCheckpoint {
  constructor(private readonly blobs: BlobService) {}

  store(snapshot: RuntimeCheckpoint): RuntimeCheckpoint { return this.map(snapshot, false) }
  restore(snapshot: RuntimeCheckpoint): RuntimeCheckpoint { return this.map(snapshot, true) }

  private map(snapshot: RuntimeCheckpoint, restoring: boolean): RuntimeCheckpoint {
    const block = (value: JsonValue): JsonValue => {
      const image = object(value)
      if (image?.type !== 'image') return value
      if (restoring) {
        if (image.attachmentFormat !== 'eden.blob-image.v1') return value // Legacy inline checkpoints remain readable.
        const ref = attachmentSnapshotSchema.parse(image.attachment)
        if (ref.kind !== 'image' || !imageMime(ref.mime)) throw new Error('Invalid persisted image reference')
        const { info, bytes } = this.blobs.readSync(ref.blobId)
        if (info.sha256 !== ref.sha256 || info.mime !== ref.mime || info.byteLength !== ref.byteLength) throw new Error('Persisted image reference integrity failure')
        assertImageSignature(bytes, imageMime(ref.mime)!)
        return { type: 'image', data: bytes.toString('base64'), mimeType: ref.mime }
      }
      if (!validCheckpointImage(value)) throw new Error('历史图片数据损坏，不能持久化')
      const bytes = Buffer.from(String(image.data), 'base64'), mime = imageMime(String(image.mimeType))!
      assertImageSignature(bytes, mime)
      const info = this.blobs.putSync(bytes, mime)
      return toJson({ type: 'image', attachmentFormat: 'eden.blob-image.v1', attachment: {
        blobId: info.id, mime: info.mime, sha256: info.sha256, byteLength: info.byteLength, kind: 'image',
      } })
    }
    const message = (value: JsonValue): JsonValue => {
      const fields = object(value)
      return fields && Array.isArray(fields.content) ? { ...fields, content: fields.content.map(block) } : value
    }
    const entry = (value: JsonValue): JsonValue => {
      const fields = object(value)
      if (!fields) return value
      const next = { ...fields }
      if (fields.message) next.message = message(fields.message)
      if (fields.type === 'custom_message') return message(next)
      if (Array.isArray(fields.retainedTail)) next.retainedTail = fields.retainedTail.map(message)
      if (fields.type === 'custom' && fields.customType === 'eden.transient_input') {
        const data = object(fields.data)
        if (data?.message) next.data = { ...data, message: message(data.message) }
      }
      if (fields.type === 'custom' && fields.customType === 'eden.private_prior_summary') {
        const data = object(fields.data)
        if (data?.original) next.data = { ...data, original: entry(data.original) }
      }
      return next
    }
    return { ...snapshot, entries: snapshot.entries.map(entry) }
  }
}
