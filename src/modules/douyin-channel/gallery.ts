import { createHash } from 'node:crypto'
import type { DouyinTurn } from '@eden/api'
import type { BlobService } from '../blobs/index.ts'
import { assertImageSignature } from '../attachments/index.ts'
import type { DouyinToolClient } from './tool-client.ts'

/** Copy all ordered, verified images before admitting one gallery turn. No cover/title-only fallback. */
export async function storeDouyinGallery(input: DouyinTurn, blobs: BlobService, client: DouyinToolClient, signal: AbortSignal) {
  if (!input.gallery) return []
  const origin = { userId: input.user_id, accountId: input.account_id, kind: input.kind, targetId: input.target_id, bindingId: input.binding_id }
  const images: { bytes: Buffer; mime: string; filename: string }[] = []
  for (const [index, image] of input.gallery.images.entries()) {
    signal.throwIfAborted()
    const asset = await client.request(origin, '/api/media/status?assetId=' + image.asset_id, signal)
    if (asset.id !== image.asset_id || asset.kind !== 'image' || asset.state !== 'ready' || asset.mime !== image.mime || asset.bytes !== image.byte_length)
      throw new Error(`抖音图集第 ${index + 1} 张图片与当前消息不一致或尚未就绪`)
    const { bytes, mime } = await client.readMedia(origin, image.asset_id, image.byte_length, signal)
    if (mime !== image.mime || bytes.length !== image.byte_length || createHash('sha256').update(bytes).digest('hex') !== image.sha256)
      throw new Error(`抖音图集第 ${index + 1} 张图片完整性校验失败`)
    assertImageSignature(bytes, mime)
    images.push({ bytes, mime, filename: image.filename })
  }
  const refs = []
  for (const image of images) {
    signal.throwIfAborted()
    const blob = await blobs.put(image.bytes, image.mime)
    refs.push({ blobId: blob.id, mime: blob.mime, filename: image.filename })
  }
  return refs
}
