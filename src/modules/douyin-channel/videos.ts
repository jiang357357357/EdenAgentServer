import { createHash } from 'node:crypto'
import type { DouyinTurn } from '@eden/api'
import type { BlobService } from '../blobs/index.ts'
import type { DouyinToolClient } from './tool-client.ts'

export async function storeDouyinVideo(input: DouyinTurn, blobs: BlobService, client: DouyinToolClient, signal: AbortSignal) {
  if (!input.video) return []
  const video = input.video
  if (/[\x00-\x1f\x7f/\\]/.test(video.filename)) throw new Error('抖音视频文件名无效')
  const origin = { userId: input.user_id, accountId: input.account_id, kind: input.kind, targetId: input.target_id, bindingId: input.binding_id }
  const asset = await client.request(origin, '/api/media/status?assetId=' + video.asset_id, signal)
  if (asset.id !== video.asset_id || !['video', 'file'].includes(String(asset.kind)) || asset.state !== 'ready'
    || asset.mime !== video.mime || asset.bytes !== video.byte_length) throw new Error('抖音视频素材与当前消息不一致或尚未下载完成')
  const { bytes, mime } = await client.readMedia(origin, video.asset_id, video.byte_length, signal)
  if (mime !== video.mime || bytes.length !== video.byte_length || createHash('sha256').update(bytes).digest('hex') !== video.sha256)
    throw new Error('抖音视频完整性校验失败，请重新发送视频')
  const mp4 = bytes.subarray(4, 8).toString() === 'ftyp'
  const webm = bytes.subarray(0, 4).equals(Buffer.from([26, 69, 223, 163]))
  const expectsWebm = ['video/webm', 'video/x-matroska'].includes(video.mime)
  if (expectsWebm ? !webm : !mp4) throw new Error('抖音视频格式不受支持')
  const blob = await blobs.put(bytes, video.mime)
  return [{ blobId: blob.id, mime: blob.mime, filename: video.filename }]
}
