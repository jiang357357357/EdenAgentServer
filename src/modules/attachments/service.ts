import { attachmentRefsSchema, attachmentSnapshotsSchema, attachmentSnapshotSchema } from '@eden/api'
import type { AttachmentRef, AttachmentSnapshot } from '@eden/api'
import type { RuntimeImage } from '@eden/runtime-pi'
import type { BlobService } from '../blobs/index.ts'
import { imageMime, assertImageSignature } from './image-kind.ts'
import { inspectRaster, ImageProjection } from './image-projection.ts'

function validateBudget(snapshots: AttachmentSnapshot[], maximumBytes = 32 * 1024 * 1024): void {
  const total = snapshots.reduce((sum, item) => sum + item.byteLength, 0)
  if (total > maximumBytes) throw new Error(maximumBytes === 32 * 1024 * 1024
    ? 'Attachments exceed the 32 MiB input limit' : `Attachments exceed the ${maximumBytes} byte input limit`)
  if (snapshots.filter(item => item.kind === 'image').length > 20) throw new Error('At most twenty images may be submitted per input')
}

export class AttachmentService {
  constructor(private readonly blobs: BlobService, private readonly maxFileBytes = 32 * 1024 * 1024,
    private readonly projection?: ImageProjection) {}

  async snapshot(references: readonly AttachmentRef[], maximumInputBytes?: number): Promise<AttachmentSnapshot[]> {
    const refs = attachmentRefsSchema.parse(references)
    const snapshots = refs.map(ref => {
      const info = this.blobs.info(ref.blobId)
      if (ref.mime !== info.mime) throw new Error('Attachment MIME differs from its Blob record')
      return attachmentSnapshotSchema.parse({ ...ref, ...(ref.filename === undefined ? {} : { filename: ref.filename.replace(/^.*[\\/]/, '') }), sha256: info.sha256, byteLength: info.byteLength,
        kind: imageMime(info.mime) ? 'image' : 'file' })
    })
    validateBudget(snapshots, maximumInputBytes)
    // Verify all content before the caller can accept the input into its durable queue.
    for (const snapshot of snapshots) {
      const bytes = await this.read(snapshot)
      if (snapshot.kind === 'image') Object.assign(snapshot, await inspectRaster(bytes))
    }
    return snapshots
  }

  async read(value: AttachmentSnapshot): Promise<Buffer> {
    const snapshot = attachmentSnapshotSchema.parse(value)
    validateBudget([snapshot], snapshot.kind === 'file' ? this.maxFileBytes : undefined)
    const info = this.blobs.info(snapshot.blobId)
    if (info.sha256 !== snapshot.sha256 || info.mime !== snapshot.mime || info.byteLength !== snapshot.byteLength) {
      throw new Error('Attachment no longer matches the accepted snapshot')
    }
    const mime = imageMime(info.mime)
    if (snapshot.kind !== (mime ? 'image' : 'file')) throw new Error('Attachment kind differs from its MIME')
    const { bytes } = await this.blobs.read(snapshot.blobId)
    if (mime) assertImageSignature(bytes, mime)
    return bytes
  }

  async images(values: readonly AttachmentSnapshot[], maximumInputBytes?: number): Promise<RuntimeImage[]> {
    const snapshots = attachmentSnapshotsSchema.parse(values)
    validateBudget(snapshots, maximumInputBytes)
    const images: RuntimeImage[] = []
    for (const snapshot of snapshots) {
      const bytes = await this.read(snapshot)
      if (snapshot.kind !== 'image') continue
      images.push(this.projection ? await this.projection.image(snapshot, bytes)
        : { type: 'image', data: bytes.toString('base64'), mimeType: imageMime(snapshot.mime)! })
    }
    return images
  }
}
