/**
 * ADR-44 vision image normalization — pure layer + encode ladder.
 *
 * Everything here runs under `bun test` with no DOM: the byte sniffers, the
 * PNG denylist strip, the geometry/budget helpers, and the full ladder via the
 * injected `ImageCodecAdapter`. The browser codec itself is exercised manually
 * (the plan's §6.2 smoke table).
 */

import { describe, expect, test } from 'bun:test'

import {
  appendUniqueAttachments,
  base64EncodedLength,
  base64ToBytes,
  bytesToBase64,
  checkMessageBudget,
  classifyImage,
  classifyImageExtension,
  computeScaledDimensions,
  normalizeImageBytes,
  sniffImageInfo,
  stripPngMetadataChunks,
  VISION_IMAGE_SPEC,
  type EncodeOptions,
  type ImageCodecAdapter,
} from '../src/renderer/src/utils/image-normalize'

/* ──────────────────────────────── fixtures ─────────────────────────────── */

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0)
  const out = new Uint8Array(total)
  let cursor = 0
  for (const part of parts) {
    out.set(part, cursor)
    cursor += part.length
  }
  return out
}

function asciiBytes(text: string): Uint8Array {
  return new Uint8Array([...text].map((char) => char.charCodeAt(0)))
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length)
  new DataView(out.buffer).setUint32(0, data.length)
  out.set(asciiBytes(type), 4)
  out.set(data, 8)
  // CRC deliberately left zero: the strip helper validates structure only.
  return out
}

const PNG_SIG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function makePng(
  width: number,
  height: number,
  options: {
    beforeIdat?: Array<[string, Uint8Array]>
    afterIdat?: Array<[string, Uint8Array]>
    idatLength?: number
  } = {}
): Uint8Array {
  const ihdr = new Uint8Array(13)
  const view = new DataView(ihdr.buffer)
  view.setUint32(0, width)
  view.setUint32(4, height)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // colour type RGBA
  const parts: Uint8Array[] = [PNG_SIG, pngChunk('IHDR', ihdr)]
  for (const [type, data] of options.beforeIdat ?? []) parts.push(pngChunk(type, data))
  parts.push(pngChunk('IDAT', new Uint8Array(options.idatLength ?? 16)))
  for (const [type, data] of options.afterIdat ?? []) parts.push(pngChunk(type, data))
  parts.push(pngChunk('IEND', new Uint8Array(0)))
  return concat(parts)
}

function makeJpeg(width: number, height: number, padding = 0): Uint8Array {
  const head = new Uint8Array([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x0b, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x01, 0x00, 0x00,
  ])
  return padding > 0 ? concat([head, new Uint8Array(padding)]) : head
}

function makeWebpVp8x(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(30)
  bytes.set(asciiBytes('RIFF'), 0)
  bytes.set(asciiBytes('WEBP'), 8)
  bytes.set(asciiBytes('VP8X'), 12)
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

function makeWebpVp8l(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(30)
  bytes.set(asciiBytes('RIFF'), 0)
  bytes.set(asciiBytes('WEBP'), 8)
  bytes.set(asciiBytes('VP8L'), 12)
  bytes[20] = 0x2f
  const bits = (width - 1) | ((height - 1) << 14)
  bytes[21] = bits & 0xff
  bytes[22] = (bits >> 8) & 0xff
  bytes[23] = (bits >> 16) & 0xff
  bytes[24] = (bits >> 24) & 0xff
  return bytes
}

function makeWebpVp8(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(30)
  bytes.set(asciiBytes('RIFF'), 0)
  bytes.set(asciiBytes('WEBP'), 8)
  bytes.set(asciiBytes('VP8 '), 12)
  bytes[19] = 0x9d
  bytes[20] = 0x01
  bytes[21] = 0x2a
  bytes[26] = width & 0xff
  bytes[27] = (width >> 8) & 0xff
  bytes[28] = height & 0xff
  bytes[29] = (height >> 8) & 0xff
  return bytes
}

function makeGif(width: number, height: number, padding = 0): Uint8Array {
  const bytes = new Uint8Array(10)
  bytes.set(asciiBytes('GIF89a'), 0)
  const view = new DataView(bytes.buffer)
  view.setUint16(6, width, true)
  view.setUint16(8, height, true)
  return padding > 0 ? concat([bytes, new Uint8Array(padding)]) : bytes
}

function makeBmp(): Uint8Array {
  const bytes = new Uint8Array(54)
  bytes.set(asciiBytes('BM'), 0)
  return bytes
}

function makeTiff(): Uint8Array {
  return new Uint8Array([0x49, 0x49, 0x2a, 0x00, 8, 0, 0, 0])
}

function makeFtyp(major: string, compatible: string[]): Uint8Array {
  const bytes = new Uint8Array(16 + compatible.length * 4)
  new DataView(bytes.buffer).setUint32(0, bytes.length)
  bytes.set(asciiBytes('ftyp'), 4)
  bytes.set(asciiBytes(major), 8)
  compatible.forEach((brand, index) => bytes.set(asciiBytes(brand), 16 + index * 4))
  return bytes
}

function pngChunkTypes(bytes: Uint8Array): string[] {
  const types: string[] = []
  let offset = 8
  while (offset + 12 <= bytes.length) {
    const length = new DataView(bytes.buffer, bytes.byteOffset + offset).getUint32(0)
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8))
    types.push(type)
    if (type === 'IEND') break
    offset += 8 + length + 4
  }
  return types
}

interface FakeCodecOptions {
  width: number
  height: number
  hasAlpha?: boolean
  sizeFor: (options: EncodeOptions) => number
  onClose?: () => void
}

function fakeCodec(options: FakeCodecOptions): {
  codec: ImageCodecAdapter
  encodeCalls: EncodeOptions[]
  closeCount: () => number
} {
  const encodeCalls: EncodeOptions[] = []
  let closes = 0
  const codec: ImageCodecAdapter = {
    async decode() {
      return {
        bitmap: { close: () => {
          closes += 1
          options.onClose?.()
        } },
        width: options.width,
        height: options.height,
        hasAlpha: options.hasAlpha ?? false,
      }
    },
    async encode(_bitmap, encodeOptions) {
      encodeCalls.push(encodeOptions)
      return new Uint8Array(options.sizeFor(encodeOptions))
    },
  }
  return { codec, encodeCalls, closeCount: () => closes }
}

/* ─────────────────────────────── 1. budgets ────────────────────────────── */

describe('base64EncodedLength', () => {
  test('matches the ceil(bytes/3)*4 formula on every remainder', () => {
    expect(base64EncodedLength(1)).toBe(4)
    expect(base64EncodedLength(2)).toBe(4)
    expect(base64EncodedLength(3)).toBe(4)
    expect(base64EncodedLength(4)).toBe(8)
  })

  test('the plan sample crosses the single-image ceiling', () => {
    const chars = base64EncodedLength(3_400_000)
    expect(chars).toBe(4_533_336)
    expect(chars).toBeGreaterThan(VISION_IMAGE_SPEC.maxSingleImageBase64Chars)
  })
})

describe('bytesToBase64 / base64ToBytes', () => {
  function pattern(length: number): Uint8Array {
    const bytes = new Uint8Array(length)
    // Mix the chunk index in: 0x8000 is a multiple of 256, so a period-256
    // pattern would hide a whole-chunk duplication or misplacement.
    for (let i = 0; i < length; i++) bytes[i] = (i * 31 + (i >>> 15) + 7) & 0xff
    return bytes
  }

  function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false
    }
    return true
  }

  test('round-trips every base64 remainder length', () => {
    for (const length of [0, 1, 2, 3, 4, 0x8000 - 1, 0x8000, 0x8000 + 2]) {
      const bytes = pattern(length)
      const base64 = bytesToBase64(bytes)
      expect(base64.length).toBe(base64EncodedLength(length))
      expect(sameBytes(base64ToBytes(base64), bytes)).toBe(true)
    }
  })

  test('round-trips across the 0x8000 chunk boundary', () => {
    const bytes = pattern(0x8000 * 2 + 3)
    expect(sameBytes(base64ToBytes(bytesToBase64(bytes)), bytes)).toBe(true)
  })
})

describe('checkMessageBudget', () => {
  const image = (base64Chars: number) => ({ isImage: true, base64Chars })

  test('counts images and characters only (text/skip attachments are free)', () => {
    const existing = [
      image(1_000_000),
      { isImage: false, base64Chars: 9_000_000 },
      { isImage: true, base64Chars: 5_000_000, skipReason: 'image-invalid' },
    ]
    expect(checkMessageBudget(existing, { isImage: true, base64Chars: 100 })).toEqual({ ok: true })
    expect(
      checkMessageBudget(existing, { isImage: true, base64Chars: 0, skipReason: 'image-invalid' })
    ).toEqual({ ok: true })
    expect(checkMessageBudget(existing, { isImage: false, base64Chars: 9_000_000 })).toEqual({
      ok: true,
    })
  })

  test('rejects the ninth image but accepts exactly eight', () => {
    const eight = Array.from({ length: 8 }, () => image(1))
    expect(checkMessageBudget(eight.slice(0, 7), { isImage: true, base64Chars: 1 })).toEqual({
      ok: true,
    })
    expect(checkMessageBudget(eight, { isImage: true, base64Chars: 1 })).toEqual({
      ok: false,
      code: 'image-budget-exceeded',
    })
    expect(
      checkMessageBudget(eight, { isImage: true, base64Chars: 0, skipReason: 'image-too-large' })
    ).toEqual({ ok: true })
  })

  test('rejects the message that would cross 16M base64 chars', () => {
    expect(
      checkMessageBudget([image(15_999_900)], { isImage: true, base64Chars: 200 })
    ).toEqual({ ok: false, code: 'image-budget-exceeded' })
    expect(checkMessageBudget([image(15_999_900)], { isImage: true, base64Chars: 100 })).toEqual({
      ok: true,
    })
  })
})

/* ───────────────────────────── 2. format routing ───────────────────────── */

describe('classifyImage', () => {
  test('always re-encodes a compact JPEG (never pass-through)', () => {
    const jpeg = makeJpeg(1024, 768, 80 * 1024)
    expect(sniffImageInfo(jpeg)?.mediaType).toBe('image/jpeg')
    expect(classifyImage(sniffImageInfo(jpeg), jpeg.length)).toEqual({ kind: 're-encode' })
  })

  test('always re-encodes WebP, static or animated', () => {
    const vp8x = makeWebpVp8x(800, 600)
    const vp8l = makeWebpVp8l(256, 256)
    expect(classifyImage(sniffImageInfo(vp8x), vp8x.length)).toEqual({ kind: 're-encode' })
    expect(classifyImage(sniffImageInfo(vp8l), vp8l.length)).toEqual({ kind: 're-encode' })
  })

  test('re-encodes BMP and AVIF (Chromium decodes, providers do not accept)', () => {
    const bmp = makeBmp()
    const avif = makeFtyp('avif', ['avif', 'mif1'])
    expect(classifyImage(sniffImageInfo(bmp), bmp.length)).toEqual({ kind: 're-encode' })
    expect(classifyImage(sniffImageInfo(avif), avif.length)).toEqual({ kind: 're-encode' })
  })

  test('rejects TIFF and HEIC with structured codes', () => {
    const tiff = makeTiff()
    expect(classifyImage(sniffImageInfo(tiff), tiff.length)).toEqual({
      kind: 'reject',
      code: 'image-unsupported-tiff',
    })
    for (const major of ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs']) {
      const heic = makeFtyp(major, ['mif1'])
      expect(classifyImage(sniffImageInfo(heic), heic.length)).toEqual({
        kind: 'reject',
        code: 'image-unsupported-heic',
      })
    }
    // `mif1` alone (no compatible `avif`) is a HEIF container, not AVIF.
    const mif1 = makeFtyp('mif1', ['mif1'])
    expect(classifyImage(sniffImageInfo(mif1), mif1.length)).toEqual({
      kind: 'reject',
      code: 'image-unsupported-heic',
    })
    const msf1 = makeFtyp('msf1', ['msf1'])
    expect(classifyImage(sniffImageInfo(msf1), msf1.length)).toEqual({
      kind: 'reject',
      code: 'image-unsupported-heic',
    })
    // `mif1` major + compatible `avif` IS AVIF.
    const avif = makeFtyp('mif1', ['avif', 'mif1'])
    expect(classifyImage(sniffImageInfo(avif), avif.length)).toEqual({ kind: 're-encode' })
  })

  test('a big (>150 KiB) PNG is re-encoded, a compact one is a pass-through candidate', () => {
    const small = makePng(800, 600, { idatLength: 1024 })
    const big = makePng(800, 600, { idatLength: 200 * 1024 })
    expect(classifyImage(sniffImageInfo(small), small.length)).toEqual({ kind: 'pass-through' })
    expect(classifyImage(sniffImageInfo(big), big.length)).toEqual({ kind: 're-encode' })
  })

  test('GIF threshold: compact passes through, oversized or too wide re-encodes', () => {
    const small = makeGif(320, 200, 900 * 1024)
    expect(classifyImage(sniffImageInfo(small), small.length)).toEqual({ kind: 'pass-through' })

    const heavy = makeGif(320, 200, 1_300 * 1024)
    expect(classifyImage(sniffImageInfo(heavy), heavy.length)).toEqual({ kind: 're-encode' })

    const wide = makeGif(5000, 200, 1024)
    expect(classifyImage(sniffImageInfo(wide), wide.length)).toEqual({ kind: 're-encode' })
  })

  test('pixel bombs are rejected before decoding', () => {
    const fixtures = [
      makePng(16385, 100),
      makeJpeg(16385, 100),
      makeGif(16385, 100),
      makeWebpVp8x(16385, 100),
      makePng(8500, 8500),
      makeJpeg(8500, 8500),
      makeGif(8500, 8500),
      makeWebpVp8x(8500, 8500),
    ]
    for (const bytes of fixtures) {
      expect(classifyImage(sniffImageInfo(bytes), bytes.length)).toEqual({
        kind: 'reject',
        code: 'image-too-many-pixels',
      })
    }
  })

  test('rejects zero-dimension headers', () => {
    // Prove the sniffer parsed it — the guard (not a null sniff) rejects it.
    expect(sniffImageInfo(makePng(0, 600))).toMatchObject({
      mediaType: 'image/png',
      width: 0,
      height: 600,
    })
    for (const png of [makePng(0, 600), makePng(640, 0)]) {
      expect(classifyImage(sniffImageInfo(png), png.length)).toEqual({
        kind: 'reject',
        code: 'image-invalid',
      })
    }
  })

  test('non-images are rejected, declared mime is never trusted', () => {
    expect(classifyImage(null, 10)).toEqual({ kind: 'reject', code: 'image-invalid' })
    expect(classifyImage(sniffImageInfo(asciiBytes('<!doctype html>')), 15)).toEqual({
      kind: 'reject',
      code: 'image-invalid',
    })
  })
})

describe('classifyImageExtension', () => {
  test('covers every shared extension plus the renderer overlay', () => {
    expect(classifyImageExtension('a/b/photo.PNG')).toBe('supported')
    expect(classifyImageExtension('photo.jpeg')).toBe('supported')
    expect(classifyImageExtension('photo.gif')).toBe('supported')
    expect(classifyImageExtension('photo.webp')).toBe('supported')
    expect(classifyImageExtension('photo.bmp')).toBe('supported')
    expect(classifyImageExtension('photo.avif')).toBe('supported')
    expect(classifyImageExtension('photo.heic')).toBe('unsupported-heic')
    expect(classifyImageExtension('photo.HEIF')).toBe('unsupported-heic')
    expect(classifyImageExtension('photo.tiff')).toBe('unsupported-tiff')
    expect(classifyImageExtension('photo.tif')).toBe('unsupported-tiff')
  })

  test('does not classify svg/ico/source files as images', () => {
    expect(classifyImageExtension('logo.svg')).toBe('not-image')
    expect(classifyImageExtension('favicon.ico')).toBe('not-image')
    expect(classifyImageExtension('app.ts')).toBe('not-image')
    expect(classifyImageExtension('README')).toBe('not-image')
  })
})

/* ─────────────────────────── 3. dimension parsing ──────────────────────── */

describe('sniffImageInfo', () => {
  test('reads PNG dimensions and the eXIf flag', () => {
    expect(sniffImageInfo(makePng(1536, 1024))).toMatchObject({
      mediaType: 'image/png',
      width: 1536,
      height: 1024,
      hasExif: false,
    })
    expect(
      sniffImageInfo(makePng(640, 480, { beforeIdat: [['eXIf', new Uint8Array(8)]] }))?.hasExif
    ).toBe(true)
  })

  test('reads JPEG SOF and all three WebP variants', () => {
    expect(sniffImageInfo(makeJpeg(1024, 512))).toMatchObject({ width: 1024, height: 512 })
    expect(sniffImageInfo(makeWebpVp8x(1024, 768))).toMatchObject({ width: 1024, height: 768 })
    expect(sniffImageInfo(makeWebpVp8l(300, 200))).toMatchObject({ width: 300, height: 200 })
    expect(sniffImageInfo(makeWebpVp8(640, 480))).toMatchObject({ width: 640, height: 480 })
  })

  test('reads GIF dimensions', () => {
    expect(sniffImageInfo(makeGif(320, 200))).toMatchObject({
      mediaType: 'image/gif',
      width: 320,
      height: 200,
    })
  })

  test('detects BMP/TIFF/HEIC/AVIF without header dimensions', () => {
    expect(sniffImageInfo(makeBmp())).toEqual({ mediaType: 'image/bmp' })
    expect(sniffImageInfo(makeTiff())).toEqual({ mediaType: 'image/tiff' })
    expect(sniffImageInfo(makeFtyp('heic', ['mif1']))).toEqual({ mediaType: 'image/heic' })
    expect(sniffImageInfo(makeFtyp('avif', ['mif1']))).toEqual({ mediaType: 'image/avif' })
  })
})

/* ───────────────────────────── 4. PNG stripping ────────────────────────── */

describe('stripPngMetadataChunks', () => {
  test('drops the metadata denylist and keeps APNG animation chunks', () => {
    const png = makePng(800, 600, {
      beforeIdat: [
        ['tEXt', asciiBytes('GPS=1')],
        ['iTXt', asciiBytes('xmp')],
        ['zTXt', asciiBytes('z')],
        ['tIME', new Uint8Array(7)],
        ['acTL', new Uint8Array(8)],
        ['fcTL', new Uint8Array(26)],
        ['cICP', new Uint8Array(4)],
      ],
      afterIdat: [['fdAT', new Uint8Array(4)]],
    })
    const stripped = stripPngMetadataChunks(png)
    expect(stripped).not.toBeNull()
    expect(stripped!.hadExif).toBe(false)
    expect(stripped!.bytes.length).toBeLessThan(png.length)

    const types = pngChunkTypes(stripped!.bytes)
    expect(types).toContain('IHDR')
    expect(types).toContain('acTL')
    expect(types).toContain('fcTL')
    expect(types).toContain('fdAT')
    expect(types).toContain('cICP')
    expect(types).toContain('IEND')
    expect(types).not.toContain('tEXt')
    expect(types).not.toContain('iTXt')
    expect(types).not.toContain('zTXt')
    expect(types).not.toContain('tIME')
  })

  test('reports eXIf so callers downgrade to a re-encode', () => {
    const png = makePng(640, 480, { beforeIdat: [['eXIf', new Uint8Array(10)]] })
    expect(stripPngMetadataChunks(png)?.hadExif).toBe(true)
    // classify reads the same flag straight off the sniffed info.
    expect(classifyImage(sniffImageInfo(png), png.length)).toEqual({ kind: 're-encode' })
  })

  test('returns null on structural anomalies (truncated, missing IEND, bad sig)', () => {
    const png = makePng(64, 64)
    expect(stripPngMetadataChunks(png.subarray(0, png.length - 6))).toBeNull()

    const noIend = concat([
      PNG_SIG,
      pngChunk('IHDR', (() => {
        const ihdr = new Uint8Array(13)
        ihdr[8] = 8
        ihdr[9] = 6
        return ihdr
      })()),
      pngChunk('IDAT', new Uint8Array(4)),
    ])
    expect(stripPngMetadataChunks(noIend)).toBeNull()

    expect(stripPngMetadataChunks(new Uint8Array(32))).toBeNull()
  })
})

/* ───────────────────────── 5. normalization ladder ─────────────────────── */

describe('normalizeImageBytes — pass-through', () => {
  test('a compact PNG is forwarded without its metadata chunks', async () => {
    const png = makePng(800, 600, {
      beforeIdat: [['tEXt', asciiBytes('author=someone')]],
      idatLength: 512,
    })
    const res = await normalizeImageBytes(png, 'shot.png', {
      codec: fakeCodec({ width: 800, height: 600, sizeFor: () => 0 }).codec,
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.wasPassThrough).toBe(true)
    expect(res.mediaType).toBe('image/png')
    expect(res.previewUrl.startsWith('data:image/png;base64,')).toBe(true)
    expect(res.base64Chars).toBe(base64EncodedLength(res.bytes.length))
    expect(pngChunkTypes(res.bytes)).not.toContain('tEXt')
  })

  test('a compact GIF passes through untouched (animation preserved)', async () => {
    const gif = makeGif(320, 200, 900 * 1024)
    const res = await normalizeImageBytes(gif, 'party.gif', {
      codec: fakeCodec({ width: 320, height: 200, sizeFor: () => 0 }).codec,
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.wasPassThrough).toBe(true)
    expect(res.mediaType).toBe('image/gif')
    expect(res.bytes.length).toBe(gif.length)
  })

  test('a PNG carrying eXIf is re-encoded instead of passed through', async () => {
    const png = makePng(640, 480, {
      beforeIdat: [['eXIf', new Uint8Array(16)]],
      idatLength: 256,
    })
    const fake = fakeCodec({ width: 640, height: 480, sizeFor: () => 4096 })
    const res = await normalizeImageBytes(png, 'rotated.png', { codec: fake.codec })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.wasPassThrough).toBe(false)
    expect(fake.encodeCalls[0]?.type).toBe('image/png')
  })

  test('declared mime loses to magic bytes and the output mediaType is fixed', async () => {
    const jpeg = makeJpeg(640, 480, 4096)
    expect(sniffImageInfo(jpeg)?.mediaType).toBe('image/jpeg')
    const fake = fakeCodec({ width: 640, height: 480, sizeFor: () => 2048 })
    const res = await normalizeImageBytes(jpeg, 'actually-a-png.png', { codec: fake.codec })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.mediaType).toBe('image/jpeg')
    expect(res.previewUrl.startsWith('data:image/jpeg;base64,')).toBe(true)
  })

  test('a compact PNG with trailing garbage falls back to a re-encode', async () => {
    const png = makePng(800, 600, { idatLength: 512 })
    // Bytes after IEND make the denylist strip bail, which must downgrade the
    // pass-through candidate to a full re-encode (one-way, never the reverse).
    const broken = new Uint8Array(png.length + 4)
    broken.set(png)
    broken.set([1, 2, 3, 4], png.length)

    expect(sniffImageInfo(broken)?.mediaType).toBe('image/png')
    expect(classifyImage(sniffImageInfo(broken), broken.length)).toEqual({ kind: 'pass-through' })
    expect(stripPngMetadataChunks(broken)).toBeNull()

    const fake = fakeCodec({ width: 800, height: 600, sizeFor: () => 4096 })
    const res = await normalizeImageBytes(broken, 'trailing.png', { codec: fake.codec })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.wasPassThrough).toBe(false)
    expect(res.mediaType).toBe('image/png')
    expect(res.bytes.length).toBe(4096)
    expect(fake.encodeCalls.length).toBeGreaterThan(0)
  })
})

/** A tight single-image ceiling so ladder failures stay cheap in tests. */
const TIGHT_SPEC = { ...VISION_IMAGE_SPEC, maxSingleImageBase64Chars: 1000 }

describe('normalizeImageBytes — re-encode ladder', () => {
  test('opaque PNG keeps PNG only while the encoded output stays ≤384 KiB', async () => {
    // 500 KiB of IDAT: the stripped source is bigger than the 300 KiB encode,
    // so anti-inflation does not interfere with the 384 KiB decision.
    const keepSource = makePng(800, 600, { idatLength: 500 * 1024 })
    const keepPng = fakeCodec({
      width: 800,
      height: 600,
      sizeFor: ({ type }) => (type === 'image/png' ? 300 * 1024 : 120 * 1024),
    })
    const kept = await normalizeImageBytes(keepSource, 'big.png', { codec: keepPng.codec })
    expect(kept.ok).toBe(true)
    if (!kept.ok) return
    expect(kept.mediaType).toBe('image/png')
    expect(kept.bytes.length).toBe(300 * 1024)
    expect(keepPng.encodeCalls.map((call) => call.type)).toEqual(['image/png'])

    // 600 KiB source, 500 KiB PNG encode: over the 384 KiB budget → JPEG ladder.
    const jpegSource = makePng(800, 600, { idatLength: 600 * 1024 })
    const toJpeg = fakeCodec({
      width: 800,
      height: 600,
      sizeFor: ({ type }) => (type === 'image/png' ? 500 * 1024 : 120 * 1024),
    })
    const converted = await normalizeImageBytes(jpegSource, 'big.png', { codec: toJpeg.codec })
    expect(converted.ok).toBe(true)
    if (!converted.ok) return
    expect(converted.mediaType).toBe('image/jpeg')
    expect(toJpeg.encodeCalls.map((call) => call.type)).toEqual(['image/png', 'image/jpeg'])
    expect(toJpeg.encodeCalls[1]?.quality).toBe(VISION_IMAGE_SPEC.jpegQualities[0])
  })

  test('true alpha tries PNG, then white-composited JPEG, and flags the flatten', async () => {
    // eXIf forces the re-encode path AND disables the anti-inflation rollback,
    // so the oversize PNG genuinely falls through to the JPEG ladder.
    const png = makePng(800, 600, {
      beforeIdat: [['eXIf', new Uint8Array(16)]],
      idatLength: 200 * 1024,
    })
    const fake = fakeCodec({
      width: 800,
      height: 600,
      hasAlpha: true,
      sizeFor: ({ type }) => (type === 'image/png' ? 2048 : 512),
    })
    const res = await normalizeImageBytes(png, 'transparent.png', {
      codec: fake.codec,
      spec: TIGHT_SPEC,
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.mediaType).toBe('image/jpeg')
    expect(res.wasAlphaFlattened).toBe(true)
    expect(fake.encodeCalls.map((call) => call.type)).toEqual(['image/png', 'image/jpeg'])
  })

  test('a small transparent PNG stays PNG (alpha preserved)', async () => {
    const png = makePng(64, 64, { idatLength: 200 * 1024 })
    const fake = fakeCodec({
      width: 64,
      height: 64,
      hasAlpha: true,
      sizeFor: ({ type }) => (type === 'image/png' ? 2048 : 1024),
    })
    const res = await normalizeImageBytes(png, 'icon.png', { codec: fake.codec })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.mediaType).toBe('image/png')
    expect(res.wasAlphaFlattened).toBe(false)
    expect(fake.encodeCalls).toHaveLength(1)
  })

  test('the downscale loop walks 1568 → 768 before giving up', async () => {
    const png = makePng(800, 600, {
      beforeIdat: [['eXIf', new Uint8Array(16)]],
      idatLength: 200 * 1024,
    })
    const fake = fakeCodec({
      width: 800,
      height: 600,
      hasAlpha: true,
      sizeFor: () => 2048,
    })
    const res = await normalizeImageBytes(png, 'huge.png', {
      codec: fake.codec,
      spec: TIGHT_SPEC,
    })
    expect(res).toEqual({ ok: false, code: 'image-unreachable-size' })
    const widths = [...new Set(fake.encodeCalls.map((call) => call.width))]
    // 800 px stays 800 until the shrinking max-edge finally bites at 768.
    expect(widths[widths.length - 1]).toBe(768)
    expect(widths[0]).toBe(800)
  })

  test('scales a large source to the 1568 long edge', async () => {
    const png = makePng(4000, 3000, { idatLength: 200 * 1024 })
    const fake = fakeCodec({ width: 4000, height: 3000, sizeFor: () => 100 * 1024 })
    const res = await normalizeImageBytes(png, '4k.png', { codec: fake.codec })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.width).toBe(1568)
    expect(res.height).toBe(1176)
    expect(fake.encodeCalls[0]).toMatchObject({ width: 1568, height: 1176 })
  })

  test('AVIF has no header dimensions, so the pixel check runs after decode', async () => {
    const avif = makeFtyp('avif', ['avif', 'mif1'])
    const fake = fakeCodec({ width: 9000, height: 9000, sizeFor: () => 1024 })
    const res = await normalizeImageBytes(avif, 'bomb.avif', { codec: fake.codec })
    expect(res).toEqual({ ok: false, code: 'image-too-many-pixels' })
    expect(fake.closeCount()).toBe(1)
  })

  test('a decode failure degrades to image-decode-failed and still closes', async () => {
    const badPng = makePng(64, 64, { idatLength: 200 * 1024 })
    const codec: ImageCodecAdapter = {
      async decode() {
        throw new Error('bad image')
      },
      async encode() {
        return new Uint8Array(0)
      },
    }
    expect(await normalizeImageBytes(badPng, 'bad.png', { codec })).toEqual({
      ok: false,
      code: 'image-decode-failed',
    })
  })

  test('oversized raw input is rejected before decoding', async () => {
    const png = makePng(64, 64)
    expect(await normalizeImageBytes(png, 'x.png', { maxRawBytes: 10 })).toEqual({
      ok: false,
      code: 'image-too-large',
    })
  })

  test('HEIC/TIFF/non-image inputs never reach the codec', async () => {
    const fake = fakeCodec({ width: 10, height: 10, sizeFor: () => 10 })
    expect(await normalizeImageBytes(makeFtyp('heic', ['mif1']), 'x.heic', { codec: fake.codec }))
      .toEqual({ ok: false, code: 'image-unsupported-heic' })
    expect(await normalizeImageBytes(makeTiff(), 'x.tiff', { codec: fake.codec }))
      .toEqual({ ok: false, code: 'image-unsupported-tiff' })
    expect(await normalizeImageBytes(asciiBytes('hello'), 'x.bin', { codec: fake.codec }))
      .toEqual({ ok: false, code: 'image-invalid' })
    expect(fake.encodeCalls).toHaveLength(0)
  })

  test('empty input is rejected as image-invalid', async () => {
    expect(await normalizeImageBytes(new Uint8Array(0), 'empty.png')).toEqual({
      ok: false,
      code: 'image-invalid',
    })
  })
})

describe('PNG-only anti-inflation (privacy boundary)', () => {
  test('a re-encoded PNG larger than the stripped source returns the stripped bytes', async () => {
    // The source is >150 KiB only because of its tEXt padding; the stripped
    // body is tiny, so a 5 KB re-encode must lose to it.
    const png = makePng(800, 600, {
      beforeIdat: [['tEXt', new Uint8Array(200 * 1024)]],
      idatLength: 64,
    })
    const stripped = stripPngMetadataChunks(png)
    expect(stripped).not.toBeNull()
    const fake = fakeCodec({ width: 800, height: 600, sizeFor: () => 5000 })
    const res = await normalizeImageBytes(png, 'optimized.png', { codec: fake.codec })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.mediaType).toBe('image/png')
    expect(res.bytes.length).toBe(stripped!.bytes.length)
    expect(res.bytes.length).toBeLessThan(5000)
  })

  test('a source with eXIf is never rolled back (orientation would be lost)', async () => {
    const png = makePng(800, 600, {
      beforeIdat: [
        ['eXIf', new Uint8Array(16)],
        ['tEXt', new Uint8Array(200 * 1024)],
      ],
      idatLength: 64,
    })
    const fake = fakeCodec({ width: 800, height: 600, sizeFor: () => 5000 })
    const res = await normalizeImageBytes(png, 'rotated.png', { codec: fake.codec })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.bytes.length).toBe(5000)
  })

  test('JPEG/WebP never fall back to the raw bytes, even when the re-encode grows', async () => {
    const jpeg = makeJpeg(800, 600, 2000)
    const fake = fakeCodec({ width: 800, height: 600, sizeFor: () => 10_000 })
    const res = await normalizeImageBytes(jpeg, 'photo.jpg', { codec: fake.codec })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.bytes.length).toBe(10_000)
    expect(res.mediaType).toBe('image/jpeg')

    const webp = makeWebpVp8x(800, 600)
    const webpRes = await normalizeImageBytes(webp, 'photo.webp', { codec: fake.codec })
    expect(webpRes.ok).toBe(true)
    if (!webpRes.ok) return
    expect(webpRes.bytes.length).toBe(10_000)
  })
})

/* ─────────────────────────── 6. geometry + dedupe ──────────────────────── */

describe('computeScaledDimensions', () => {
  test('matches the plan geometry matrix', () => {
    expect(computeScaledDimensions(4000, 3000, 1568)).toEqual({
      width: 1568,
      height: 1176,
      scaled: true,
    })
    expect(computeScaledDimensions(1272, 2800, 1568)).toEqual({
      width: 712,
      height: 1568,
      scaled: true,
    })
    expect(computeScaledDimensions(400, 9000, 1568)).toEqual({
      width: 70,
      height: 1568,
      scaled: true,
    })
    expect(computeScaledDimensions(100, 20000, 1568)).toEqual({
      width: 8,
      height: 1568,
      scaled: true,
    })
  })

  test('clamps extreme aspect ratios to ≥1px and never enlarges', () => {
    expect(computeScaledDimensions(1, 20000, 1568)).toMatchObject({ width: 1, height: 1568 })
    expect(computeScaledDimensions(20000, 1, 1568)).toMatchObject({ width: 1568, height: 1 })
    expect(computeScaledDimensions(800, 600, 1568)).toEqual({
      width: 800,
      height: 600,
      scaled: false,
    })
    for (const [width, height] of [
      [1, 100000],
      [100000, 1],
      [3, 99999],
    ] as const) {
      const dims = computeScaledDimensions(width, height, 1568)
      expect(dims.width).toBeGreaterThanOrEqual(1)
      expect(dims.height).toBeGreaterThanOrEqual(1)
      expect(dims.width).toBeLessThanOrEqual(Math.max(width, 1568))
      expect(dims.height).toBeLessThanOrEqual(Math.max(height, 1568))
    }
  })
})

describe('appendUniqueAttachments (clipboard same-name images)', () => {
  test('two pasted screenshots both named image.png both survive', () => {
    const first = { path: 'clipboard:1', name: 'image.png', isImage: true, base64Chars: 10 }
    const second = { path: 'clipboard:2', name: 'image.png', isImage: true, base64Chars: 10 }
    const merged = appendUniqueAttachments([], [first, second])
    expect(merged).toHaveLength(2)
    expect(merged.map((attachment) => attachment.path)).toEqual(['clipboard:1', 'clipboard:2'])

    const afterRemoval = merged.filter((attachment) => attachment.path !== 'clipboard:1')
    expect(afterRemoval).toHaveLength(1)
    expect(afterRemoval[0]).toEqual(second)
  })

  test('an absolute and a relative spelling of the same file dedupe by key', () => {
    const relative = { path: 'assets/logo.png', isRelative: true }
    const absolute = { path: '/repo/assets/logo.png', isRelative: false }
    const keyOf = (attachment: { path: string; isRelative: boolean }) =>
      attachment.isRelative ? `/repo/${attachment.path}` : attachment.path
    expect(appendUniqueAttachments([relative], [absolute], keyOf)).toHaveLength(1)
  })
})

/* ─────────────────────────── 7. spec snapshot ──────────────────────────── */

describe('VISION_IMAGE_SPEC', () => {
  test('locks every number in the ADR-44-2 table', () => {
    expect(VISION_IMAGE_SPEC.maxLongEdge).toBe(1568)
    expect(VISION_IMAGE_SPEC.minDownscaleEdge).toBe(768)
    expect(VISION_IMAGE_SPEC.jpegQualities).toEqual([85, 78, 70])
    expect(VISION_IMAGE_SPEC.passThroughMaxBytesPng).toBe(150 * 1024)
    expect(VISION_IMAGE_SPEC.passThroughMaxBytesGif).toBe(1.2 * 1024 * 1024)
    expect(VISION_IMAGE_SPEC.pngReencodeOutputMaxBytes).toBe(384 * 1024)
    expect(VISION_IMAGE_SPEC.maxSingleImageBase64Chars).toBe(4_500_000)
    expect(VISION_IMAGE_SPEC.maxMessageBase64Chars).toBe(16_000_000)
    expect(VISION_IMAGE_SPEC.maxImagesPerMessage).toBe(8)
    expect(VISION_IMAGE_SPEC.maxRawBytesPaste).toBe(40 * 1024 * 1024)
    expect(VISION_IMAGE_SPEC.maxPixels).toBe(64 * 1024 * 1024)
    expect(VISION_IMAGE_SPEC.maxPixelEdge).toBe(16384)
  })
})
