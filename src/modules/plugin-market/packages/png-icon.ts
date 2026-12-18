import { crc32, inflateSync } from 'node:zlib'

const channels = new Map([[0, 1], [2, 3], [3, 1], [4, 2], [6, 4]])
const invalid = () => new Error('Expected a static, non-interlaced PNG icon up to 512 × 512')

function dimensions(header: Buffer) {
  if (header.length !== 13) throw invalid()
  const width = header.readUInt32BE(0), height = header.readUInt32BE(4)
  const bits = header[8]!, color = header[9]!, samples = channels.get(color)
  if (!width || !height || width > 512 || height > 512 || !samples || header.readUIntBE(10, 3) !== 0) throw invalid()
  if (![1, 2, 4, 8, 16].includes(bits) || (bits < 8 && color !== 0 && color !== 3) || (color === 3 && bits > 8)) throw invalid()
  return { height, stride: 1 + Math.ceil(width * samples * bits / 8), indexed: color === 3 }
}

function pngChunks(bytes: Buffer) {
  if (bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw invalid()
  const chunks: { type: string; data: Buffer; raw: Buffer }[] = []
  for (let cursor = 8; cursor < bytes.length;) {
    if (cursor + 12 > bytes.length || chunks.length >= 256) throw invalid()
    const end = cursor + 8 + bytes.readUInt32BE(cursor)
    if (end + 4 > bytes.length || crc32(bytes.subarray(cursor + 4, end)) !== bytes.readUInt32BE(end)) throw invalid()
    const type = bytes.toString('latin1', cursor + 4, cursor + 8)
    if (!/^[a-zA-Z]{4}$/.test(type) || type === 'acTL') throw invalid()
    chunks.push({ type, data: bytes.subarray(cursor + 8, end), raw: bytes.subarray(cursor, end + 4) })
    cursor = end + 4
  }
  return chunks
}

export function staticPngIcon(bytes: Buffer) {
  const chunks = pngChunks(bytes)
  if (chunks[0]?.type !== 'IHDR' || chunks.at(-1)?.type !== 'IEND' || chunks.at(-1)?.data.length) throw invalid()
  const { height, stride, indexed } = dimensions(chunks[0].data)
  const keep = chunks.filter(item => /^[A-Z]/.test(item.type) || item.type === 'tRNS')
  const order = keep.map(item => item.type).join('')
  if (!/^IHDR(?:PLTE)?(?:tRNS)?(?:IDAT)+IEND$/.test(order) || (indexed && !order.includes('PLTE'))) throw invalid()
  const data = Buffer.concat(keep.filter(item => item.type === 'IDAT').map(item => item.data))
  const pixels = inflateSync(data, { maxOutputLength: height * stride })
  if (pixels.length !== height * stride) throw invalid()
  for (let line = 0; line < height; line++) if (pixels[line * stride]! > 4) throw invalid()
  // Drop text, compressed profiles and other ancillary metadata.
  return Buffer.concat([bytes.subarray(0, 8), ...keep.map(item => item.raw)])
}
