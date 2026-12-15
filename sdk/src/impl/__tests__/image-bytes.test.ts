import { describe, expect, it } from 'bun:test'

import { detectImage, isEditableImage } from '../image-bytes'

function png(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(24)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  bytes[12] = 0x49
  bytes[13] = 0x48
  bytes[14] = 0x44
  bytes[15] = 0x52
  const view = new DataView(bytes.buffer)
  view.setUint32(16, width)
  view.setUint32(20, height)
  return bytes
}

function gif(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(10)
  bytes.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
  const view = new DataView(bytes.buffer)
  view.setUint16(6, width, true)
  view.setUint16(8, height, true)
  return bytes
}

function jpeg(width: number, height: number): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x0b, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x01, 0x00, 0x00,
  ])
}

function webpVp8x(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(30)
  bytes.set([0x52, 0x49, 0x46, 0x46], 0)
  bytes.set([0x57, 0x45, 0x42, 0x50], 8)
  bytes.set([0x56, 0x50, 0x38, 0x58], 12)
  const w = width - 1
  const h = height - 1
  bytes[24] = w & 0xff
  bytes[25] = (w >> 8) & 0xff
  bytes[26] = (w >> 16) & 0xff
  bytes[27] = h & 0xff
  bytes[28] = (h >> 8) & 0xff
  bytes[29] = (h >> 16) & 0xff
  return bytes
}

describe('detectImage', () => {
  it('reads PNG dimensions from IHDR', () => {
    expect(detectImage(png(1536, 1024))).toEqual({
      mimeType: 'image/png',
      extension: 'png',
      width: 1536,
      height: 1024,
    })
  })

  it('reads GIF dimensions from the logical screen descriptor', () => {
    expect(detectImage(gif(320, 200))?.width).toBe(320)
    expect(detectImage(gif(320, 200))?.height).toBe(200)
  })

  it('reads JPEG SOF and WebP VP8X dimensions', () => {
    expect(detectImage(jpeg(1024, 512))).toMatchObject({
      mimeType: 'image/jpeg',
      width: 1024,
      height: 512,
    })
    expect(detectImage(webpVp8x(1024, 768))).toMatchObject({
      mimeType: 'image/webp',
      width: 1024,
      height: 768,
    })
  })

  it('rejects non-images', () => {
    expect(detectImage(new Uint8Array([1, 2, 3, 4]))).toBeNull()
    expect(detectImage(new TextEncoder().encode('<!doctype html>'))).toBeNull()
  })

  it('treats GIF as view-only', () => {
    const info = detectImage(gif(10, 10))
    expect(info).not.toBeNull()
    expect(isEditableImage(info!)).toBe(false)
    expect(isEditableImage(detectImage(png(1, 1))!)).toBe(true)
  })
})
