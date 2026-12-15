/**
 * Image byte sniffing for the AnyBuff generate_image seam.
 *
 * The provider's `content-type` is advisory only: a gateway can return
 * `application/octet-stream`, or an HTML error page with a 200. Every asset is
 * classified by magic bytes before it is written or sent to the model.
 */

export type ImageMimeType =
  | 'image/png'
  | 'image/jpeg'
  | 'image/webp'
  | 'image/gif'

export type ImageInfo = {
  mimeType: ImageMimeType
  extension: 'png' | 'jpg' | 'webp' | 'gif'
  width: number
  height: number
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

function u16be(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! << 8) | bytes[offset + 1]!
}

function u16le(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8)
}

function u24le(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16)
}

function u32be(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset]! * 0x1000000 +
    ((bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!)
  )
}

function startsWith(bytes: Uint8Array, signature: readonly number[]): boolean {
  if (bytes.length < signature.length) return false
  return signature.every((value, index) => bytes[index] === value)
}

function detectPng(bytes: Uint8Array): ImageInfo | null {
  if (!startsWith(bytes, PNG_SIGNATURE) || bytes.length < 24) return null
  // The first chunk is IHDR: length(4) type(4) width(4) height(4).
  return {
    mimeType: 'image/png',
    extension: 'png',
    width: u32be(bytes, 16),
    height: u32be(bytes, 20),
  }
}

function detectJpeg(bytes: Uint8Array): ImageInfo | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null
  let offset = 2
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset++
      continue
    }
    const marker = bytes[offset + 1]!
    // Standalone markers.
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2
      continue
    }
    const length = u16be(bytes, offset + 2)
    if (length < 2) return null
    // SOF0/SOF1/SOF2 (and the other SOFn variants): precision(1), height(2), width(2).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return {
        mimeType: 'image/jpeg',
        extension: 'jpg',
        width: u16be(bytes, offset + 7),
        height: u16be(bytes, offset + 5),
      }
    }
    offset += 2 + length
  }
  return null
}

function detectWebp(bytes: Uint8Array): ImageInfo | null {
  if (
    bytes.length < 30 ||
    String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!) !== 'RIFF' ||
    String.fromCharCode(bytes[8]!, bytes[9]!, bytes[10]!, bytes[11]!) !== 'WEBP'
  ) {
    return null
  }
  const chunk = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!)
  if (chunk === 'VP8X') {
    return {
      mimeType: 'image/webp',
      extension: 'webp',
      width: 1 + u24le(bytes, 24),
      height: 1 + u24le(bytes, 27),
    }
  }
  if (chunk === 'VP8L' && bytes[20] === 0x2f) {
    const bits =
      bytes[21]! | (bytes[22]! << 8) | (bytes[23]! << 16) | (bytes[24]! << 24)
    return {
      mimeType: 'image/webp',
      extension: 'webp',
      width: 1 + (bits & 0x3fff),
      height: 1 + ((bits >> 14) & 0x3fff),
    }
  }
  if (chunk === 'VP8 ') {
    // Lossy VP8: frame tag(3) + start code(3) + width(2) + height(2).
    return {
      mimeType: 'image/webp',
      extension: 'webp',
      width: u16le(bytes, 26) & 0x3fff,
      height: u16le(bytes, 28) & 0x3fff,
    }
  }
  return null
}

function detectGif(bytes: Uint8Array): ImageInfo | null {
  if (bytes.length < 10) return null
  const header = String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!, bytes[4]!, bytes[5]!)
  if (header !== 'GIF87a' && header !== 'GIF89a') return null
  return {
    mimeType: 'image/gif',
    extension: 'gif',
    width: u16le(bytes, 6),
    height: u16le(bytes, 8),
  }
}

export function detectImage(bytes: Uint8Array): ImageInfo | null {
  return detectPng(bytes) ?? detectJpeg(bytes) ?? detectWebp(bytes) ?? detectGif(bytes)
}

export function isEditableImage(info: ImageInfo): boolean {
  // Edit endpoints take raster input; GIF is view-only.
  return info.mimeType !== 'image/gif'
}

export function imageInfoFromMime(mimeType: string | undefined): ImageMimeType | undefined {
  switch (mimeType) {
    case 'image/png':
    case 'image/jpeg':
    case 'image/webp':
    case 'image/gif':
      return mimeType
    default:
      return undefined
  }
}
