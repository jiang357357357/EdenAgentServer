import type { AttachmentSnapshot } from '@eden/api'
import { attachmentSnapshotSchema } from '@eden/api'
import type { EdenDatabase } from '@eden/store'
import type { RuntimeImage } from '@eden/runtime-pi'
import type { BlobService } from '../blobs/index.ts'

const MAX_PIXELS = 64_000_000, MAX_DIMENSION = 8192
const options = { limitInputPixels: MAX_PIXELS, failOn: 'error' as const, animated: false }
let active = 0
const waiting: (() => void)[] = []
async function limited<T>(work: () => Promise<T>): Promise<T> {
  if (active >= 2) await new Promise<void>(resolve => waiting.push(resolve))
  else active++
  try { return await work() } finally { const next = waiting.shift(); if (next) next(); else active-- }
}

/** Full decode at admission, not merely a magic-byte check. GIF preview is explicitly first-frame only. */
export async function inspectRaster(bytes: Buffer) {
  return limited(async () => {
    const { default: sharp } = await import('sharp')
    const image = sharp(bytes, options), metadata = await image.metadata()
    const { width, height } = metadata
    if (!width || !height || width > MAX_DIMENSION || height > MAX_DIMENSION || width * height > MAX_PIXELS)
      throw new Error('图片尺寸或像素数量超出限制')
    await image.stats()
    return { width, height }
  })
}

export class ImageProjection {
  private readonly memory = new Map<string, AttachmentSnapshot>()
  private readonly pending = new Map<string, Promise<RuntimeImage>>()
  constructor(private readonly blobs: BlobService, private readonly database?: EdenDatabase) {}

  async image(source: AttachmentSnapshot, bytes: Buffer): Promise<RuntimeImage> {
    const { default: sharp } = await import('sharp')
    // Version and encoder build participate in cache identity. Source bytes are never rewritten.
    const version = `eden.image-projection.v1:${sharp.versions.sharp}:${sharp.versions.vips}:1024k:2048:q85-75-60`
    const key = `attachment.projection:${version}:${source.sha256}`
    const existing = this.pending.get(key)
    if (existing) return existing
    const work = this.project(key, bytes, sharp).finally(() => this.pending.delete(key))
    this.pending.set(key, work)
    return work
  }

  private async project(key: string, bytes: Buffer, sharp: typeof import('sharp').default): Promise<RuntimeImage> {
    const cached = this.database?.connection.prepare('SELECT value_json FROM runtime_settings WHERE key=?').get(key)
    let ref = cached ? attachmentSnapshotSchema.parse(JSON.parse(String(cached.value_json))) : this.memory.get(key)
    if (!ref) {
      ref = await limited(async () => {
        const metadata = await sharp(bytes, options).metadata()
        if (!metadata.width || !metadata.height || metadata.width > MAX_DIMENSION || metadata.height > MAX_DIMENSION
          || metadata.width * metadata.height > MAX_PIXELS) throw new Error('图片尺寸或像素数量超出限制')
        const scale = Math.min(1, Math.sqrt(1_048_576 / (metadata.width * metadata.height)), 2048 / Math.max(metadata.width, metadata.height))
        const width = Math.max(1, Math.floor(metadata.width * scale)), height = Math.max(1, Math.floor(metadata.height * scale))
        let smallest: Buffer | undefined
        for (const quality of [85, 75, 60]) {
          const pipeline = sharp(bytes, options).rotate().resize({ width, height, fit: 'inside', withoutEnlargement: true }).toColourspace('srgb')
          const candidate = await (metadata.hasAlpha ? pipeline.webp({ quality }) : pipeline.jpeg({ quality })).toBuffer()
          if (!smallest || candidate.length < smallest.length) smallest = candidate
          if (candidate.length <= 4 * 1024 * 1024) { smallest = candidate; break }
        }
        const mime = metadata.hasAlpha ? 'image/webp' : 'image/jpeg', info = await this.blobs.put(smallest!, mime)
        const dimensions = await sharp(smallest!, options).metadata()
        return attachmentSnapshotSchema.parse({ blobId: info.id, mime, byteLength: info.byteLength, sha256: info.sha256,
          kind: 'image', width: dimensions.width, height: dimensions.height })
      })
      this.memory.set(key, ref)
      this.database?.connection.prepare(`INSERT INTO runtime_settings(key,value_json,updated_at) VALUES(?,?,?)
        ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at`).run(key, JSON.stringify(ref), Date.now())
    }
    const { info, bytes: projected } = await this.blobs.read(ref.blobId)
    if (info.sha256 !== ref.sha256 || info.byteLength !== ref.byteLength || info.mime !== ref.mime) throw new Error('图片预览缓存完整性校验失败')
    return { type: 'image', mimeType: ref.mime as RuntimeImage['mimeType'], data: projected.toString('base64') }
  }
}
