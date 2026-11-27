import { DOUYIN_IMAGE_MAX_BYTES } from '@eden/api'
import type { DouyinTurn } from '@eden/api'
import type { BlobService } from '../blobs/index.ts'
import { assertImageSignature } from '../attachments/index.ts'

export async function storeDouyinImage(input: DouyinTurn, blobs: BlobService) {
  if (!input.image) return []
  const { data, mime } = input.image
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data) || data.length % 4) throw new Error('抖音图片编码无效')
  const bytes = Buffer.from(data, 'base64')
  if (bytes.length > DOUYIN_IMAGE_MAX_BYTES || bytes.toString('base64') !== data) throw new Error('抖音图片超过 8 MiB 或编码无效')
  assertImageSignature(bytes, mime)
  const blob = await blobs.put(bytes, mime)
  return [{ blobId: blob.id, mime: blob.mime, filename: 'douyin-image' }]
}
