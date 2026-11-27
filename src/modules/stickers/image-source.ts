import { STICKER_MAX_BYTES } from '@eden/api'
import type { AttachmentService, AttachmentRepository } from '../attachments/index.ts'
import { detectImageMime, assertImageSignature } from '../attachments/index.ts'

export function stickerImageUrl(source: string): string {
  const url = new URL(source)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash)
    throw new Error('Sticker images require an HTTP(S) URL without credentials or a fragment')
  return url.href
}

export async function downloadStickerImage(source: string, signal: AbortSignal) {
  const response = await fetch(stickerImageUrl(source), {
    signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]), redirect: 'error',
  })
  if (!response.ok) { await response.body?.cancel(); throw new Error(`Sticker image download failed: HTTP ${response.status}`) }
  if (Number(response.headers.get('content-length')) > STICKER_MAX_BYTES) {
    await response.body?.cancel(); throw new Error('Sticker must be a PNG, JPEG, GIF or WebP image of at most 10 MiB')
  }
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Sticker image is empty')
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      size += chunk.value.byteLength
      if (size > STICKER_MAX_BYTES) throw new Error('Sticker image exceeds 10 MiB')
      chunks.push(chunk.value)
    }
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock() }
  const bytes = Buffer.concat(chunks), mime = detectImageMime(bytes)
  if (!mime) throw new Error('Sticker image signature is not PNG, JPEG, GIF or WebP')
  return { bytes, mime }
}

export async function stickerImage(input: { blobId?: string | undefined; imageUrl?: string | undefined; source?: 'last_image' | undefined },
  repository: AttachmentRepository, attachments: AttachmentService, sessionId: string, turnId: string, signal: AbortSignal, actorId?: string | number) {
  signal.throwIfAborted()
  let image
  if (input.blobId || input.source) {
    const snapshot = repository.stickerImage(sessionId, turnId, input.blobId, actorId)
    if (snapshot.byteLength > STICKER_MAX_BYTES) throw new Error('Sticker image exceeds 10 MiB')
    const bytes = await attachments.read(snapshot), mime = detectImageMime(bytes)
    if (!mime) throw new Error('Sticker image signature is not PNG, JPEG, GIF or WebP')
    image = { bytes, mime }
    const verified = repository.stickerImage(sessionId, turnId, input.blobId, actorId)
    if (verified.blobId !== snapshot.blobId || verified.sha256 !== snapshot.sha256) throw new Error('收藏来源在读取期间已变化，请重新选择图片')
  } else image = await downloadStickerImage(input.imageUrl!, signal)
  signal.throwIfAborted()
  if (!image.bytes.length || image.bytes.length > STICKER_MAX_BYTES) throw new Error('Sticker image is empty or exceeds 10 MiB')
  assertImageSignature(image.bytes, image.mime)
  return image
}
