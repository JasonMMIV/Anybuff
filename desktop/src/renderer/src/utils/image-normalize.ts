/**
 * Vision image normalization for the chat composer (ADR-44).
 *
 * Single encoding point: every image that will be sent to the chat model as
 * vision input (clipboard paste, drag & drop, file picker, `@` menu) is
 * normalized HERE, once, before it enters the composer's `attachments` state.
 * Preview, send, queue re-bake and fork replay then consume the same bytes —
 * no second encode, no second sniff.
 *
 * Deliberately isolated (ADR-44-3): `generate_image` edit sources, `view_image`
 * tool results, browser-use/MCP screenshots, the floating file preview and
 * conversation export never pass through this module.
 *
 * Design rules (see the plan, §0.2):
 *   1. PNG/GIF conditional pass-through, JPEG/WebP always re-encoded (a canvas
 *      round-trip bakes the EXIF orientation and drops EXIF/GPS/XMP — no
 *      hand-written JPEG/WebP byte parser to silently corrupt images).
 *   2. Budgets are expressed in BASE64 CHARACTERS (`ceil(bytes/3)*4`), matching
 *      Anthropic's 5 MB base64 ceiling.
 *   3. Pixel bombs are rejected before decoding when the header carries
 *      dimensions (PNG/JPEG/WebP/GIF); formats without header dimensions
 *      (AVIF/BMP) are re-checked right after `createImageBitmap`.
 *   4. Every failure degrades to a structured skip code — never a throw.
 *
 * The module must stay importable under `bun test` (no DOM): the default codec
 * is created lazily inside `normalizeImageBytes`; nothing at module scope
 * touches `createImageBitmap` / `OffscreenCanvas`.
 */

import { IMAGE_EXTENSION_TO_MIME } from '@codebuff/common/constants/images'

export type ImageSkipCode =
  | 'image-invalid'
  | 'image-too-large'
  | 'image-too-many-pixels'
  | 'image-unsupported-heic'
  | 'image-unsupported-tiff'
  | 'image-decode-failed'
  | 'image-unreachable-size'

export type SniffedMediaType =
  | 'image/png'
  | 'image/jpeg'
  | 'image/webp'
  | 'image/gif'
  | 'image/bmp'
  | 'image/tiff'
  | 'image/heic'
  | 'image/avif'

export interface SniffedImageInfo {
  mediaType: SniffedMediaType
  /** Header dimensions when the format exposes them without decoding. */
  width?: number
  height?: number
  /** PNG only: the byte stream carries an `eXIf` chunk (orientation lives there). */
  hasExif?: boolean
}

/** Three-state classification: pass-through is a CANDIDATE, not a decision. */
export type ImageClassification =
  | { kind: 'pass-through' }
  | { kind: 're-encode' }
  | { kind: 'reject'; code: ImageSkipCode }

export interface VisionImageSpec {
  /** Longest edge after scaling (Claude's tile ceiling). */
  maxLongEdge: number
  /** Last resort downscale floor before giving up. */
  minDownscaleEdge: number
  /** JPEG quality ladder, 0–100 (the codec converts to canvas 0–1). */
  jpegQualities: readonly number[]
  /** Compact PNG pass-through ceiling (raw bytes, original file). */
  passThroughMaxBytesPng: number
  /** Compact GIF pass-through ceiling (raw bytes, original file). */
  passThroughMaxBytesGif: number
  /** PNG re-encode output ceiling (raw bytes of the ENCODED PNG, not the source). */
  pngReencodeOutputMaxBytes: number
  /** Single image base64 ceiling, in base64 chars. */
  maxSingleImageBase64Chars: number
  /** Whole message base64 ceiling, in base64 chars. */
  maxMessageBase64Chars: number
  maxImagesPerMessage: number
  /**
   * Decode guard for paste / pathless drops (not a memory ceiling). Path-based
   * attachments deliberately reuse the host's existing `readFileData` 8 MiB
   * ceiling (`packages/host-core/src/channels/handlers-files.ts` MAX_IMAGE_BYTES)
   * instead of adding a second constant that could drift.
   */
  maxRawBytesPaste: number
  maxPixels: number
  maxPixelEdge: number
}

export const VISION_IMAGE_SPEC: VisionImageSpec = {
  maxLongEdge: 1568,
  minDownscaleEdge: 768,
  jpegQualities: [85, 78, 70],
  passThroughMaxBytesPng: 150 * 1024,
  passThroughMaxBytesGif: 1.2 * 1024 * 1024,
  pngReencodeOutputMaxBytes: 384 * 1024,
  maxSingleImageBase64Chars: 4_500_000,
  maxMessageBase64Chars: 16_000_000,
  maxImagesPerMessage: 8,
  maxRawBytesPaste: 40 * 1024 * 1024,
  maxPixels: 64 * 1024 * 1024,
  maxPixelEdge: 16384,
}

export interface BudgetAttachment {
  isImage?: boolean
  base64Chars?: number
  skipReason?: string
}

export interface DecodedImage {
  /** Opaque handle (an `ImageBitmap` in the browser); the codec closes it. */
  bitmap: unknown
  width: number
  height: number
  hasAlpha: boolean
}

export interface EncodeOptions {
  type: 'image/png' | 'image/jpeg'
  /** 0–100; the browser codec converts to the canvas 0–1 scale. */
  quality?: number
  /** Target canvas size — scaling happens inside the codec. */
  width: number
  height: number
}

export interface ImageCodecAdapter {
  decode(bytes: Uint8Array): Promise<DecodedImage>
  encode(bitmap: unknown, options: EncodeOptions): Promise<Uint8Array>
}

export interface NormalizedImage {
  ok: true
  bytes: Uint8Array
  mediaType: SniffedMediaType
  base64: string
  /** Length of `base64`, in chars (the unit every budget uses). */
  base64Chars: number
  /** `data:<mediaType>;base64,…` — the composer thumbnail and the send path. */
  previewUrl: string
  width: number
  height: number
  wasPassThrough: boolean
  wasAlphaFlattened: boolean
}

export interface StructuredSkip {
  ok: false
  code: ImageSkipCode
}

export interface NormalizeImageOptions {
  /** Decode guard; paste/pathless drops default to 40 MiB. */
  maxRawBytes?: number
  /** Declared mime type from the OS/clipboard, logged only — magic bytes win. */
  declaredMime?: string
  spec?: VisionImageSpec
  /** DI seam so the encode ladder is testable without a DOM. */
  codec?: ImageCodecAdapter
}

/* ─────────────────────────────── byte sniffing ─────────────────────────── */

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const PNG_METADATA_CHUNKS = new Set(['eXIf', 'tEXt', 'iTXt', 'zTXt', 'tIME'])

/** HEIF-family brands (plus the generic `mif1`/`msf1` container brands). */
const HEIC_BRANDS = new Set([
  'heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1',
])
/** AVIF brands — `mif1` + a compatible `avif` brand also counts. */
const AVIF_BRANDS = new Set(['avif', 'avis'])

function u16be(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 8) | bytes[offset + 1]
}

function u16le(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8)
}

function u24le(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16)
}

function u32be(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset] * 0x1000000 +
    ((bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3])
  )
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  if (offset + length > bytes.length) return ''
  let out = ''
  for (let i = 0; i < length; i++) out += String.fromCharCode(bytes[offset + i])
  return out
}

function startsWith(bytes: Uint8Array, signature: readonly number[]): boolean {
  if (bytes.length < signature.length) return false
  return signature.every((value, index) => bytes[index] === value)
}

function sniffPng(bytes: Uint8Array): SniffedImageInfo | null {
  if (!startsWith(bytes, PNG_SIGNATURE) || bytes.length < 24) return null
  // The first chunk is IHDR: length(4) type(4) width(4) height(4).
  const info: SniffedImageInfo = {
    mediaType: 'image/png',
    width: u32be(bytes, 16),
    height: u32be(bytes, 20),
    hasExif: false,
  }
  // Walk the chunk list (bounded structural walk, no CRC check) so the
  // pass-through decision knows whether orientation metadata must be baked.
  let offset = 8
  while (offset + 12 <= bytes.length) {
    const length = u32be(bytes, offset)
    const type = ascii(bytes, offset + 4, 4)
    const next = offset + 8 + length + 4
    if (!type) break
    if (type === 'eXIf') info.hasExif = true
    if (type === 'IEND' || next > bytes.length) break
    offset = next
  }
  return info
}

function sniffJpeg(bytes: Uint8Array): SniffedImageInfo | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null
  let offset = 2
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset++
      continue
    }
    const marker = bytes[offset + 1]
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
        mediaType: 'image/jpeg',
        width: u16be(bytes, offset + 7),
        height: u16be(bytes, offset + 5),
      }
    }
    offset += 2 + length
  }
  return null
}

function sniffWebp(bytes: Uint8Array): SniffedImageInfo | null {
  if (
    bytes.length < 30 ||
    ascii(bytes, 0, 4) !== 'RIFF' ||
    ascii(bytes, 8, 4) !== 'WEBP'
  ) {
    return null
  }
  const chunk = ascii(bytes, 12, 4)
  if (chunk === 'VP8X') {
    return {
      mediaType: 'image/webp',
      width: 1 + u24le(bytes, 24),
      height: 1 + u24le(bytes, 27),
    }
  }
  if (chunk === 'VP8L' && bytes[20] === 0x2f) {
    const bits = bytes[21] | (bytes[22] << 8) | (bytes[23] << 16) | (bytes[24] << 24)
    return {
      mediaType: 'image/webp',
      width: 1 + (bits & 0x3fff),
      height: 1 + ((bits >> 14) & 0x3fff),
    }
  }
  if (chunk === 'VP8 ') {
    // Lossy VP8: frame tag(3) + start code(3) + width(2) + height(2).
    return {
      mediaType: 'image/webp',
      width: u16le(bytes, 26) & 0x3fff,
      height: u16le(bytes, 28) & 0x3fff,
    }
  }
  return null
}

function sniffGif(bytes: Uint8Array): SniffedImageInfo | null {
  if (bytes.length < 10) return null
  const header = ascii(bytes, 0, 6)
  if (header !== 'GIF87a' && header !== 'GIF89a') return null
  return {
    mediaType: 'image/gif',
    width: u16le(bytes, 6),
    height: u16le(bytes, 8),
  }
}

function sniffBmp(bytes: Uint8Array): SniffedImageInfo | null {
  if (bytes.length < 14 || bytes[0] !== 0x42 || bytes[1] !== 0x4d) return null
  return { mediaType: 'image/bmp' }
}

function sniffTiff(bytes: Uint8Array): SniffedImageInfo | null {
  if (bytes.length < 4) return null
  const le = bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00
  const be = bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a
  return le || be ? { mediaType: 'image/tiff' } : null
}

/**
 * ISO BMFF (`ftyp`) container: scan the MAJOR and the compatible brands.
 * `mif1` alone is a HEIF container; `mif1` + compatible `avif` is AVIF.
 */
function sniffIsoBmff(bytes: Uint8Array): SniffedImageInfo | null {
  if (bytes.length < 16 || ascii(bytes, 4, 4) !== 'ftyp') return null
  const boxSize = u32be(bytes, 0)
  // 0 means "extends to EOF" in ISO BMFF; anything below the 16-byte `ftyp`
  // minimum is malformed and must not be scanned for brand strings.
  if (boxSize !== 0 && boxSize < 16) return null
  const limit = boxSize === 0 ? bytes.length : Math.min(boxSize, bytes.length)
  const brands: string[] = [ascii(bytes, 8, 4)]
  for (let offset = 16; offset + 4 <= limit; offset += 4) {
    brands.push(ascii(bytes, offset, 4))
  }
  if (brands.some((brand) => AVIF_BRANDS.has(brand))) return { mediaType: 'image/avif' }
  if (brands.some((brand) => HEIC_BRANDS.has(brand))) return { mediaType: 'image/heic' }
  return null
}

/**
 * Magic-byte format + (when free) dimension sniffing. Declared mime types are
 * never trusted: the bytes decide (ADR-44-5).
 */
export function sniffImageInfo(bytes: Uint8Array): SniffedImageInfo | null {
  return (
    sniffPng(bytes) ??
    sniffJpeg(bytes) ??
    sniffWebp(bytes) ??
    sniffGif(bytes) ??
    sniffBmp(bytes) ??
    sniffTiff(bytes) ??
    sniffIsoBmff(bytes)
  )
}

/* ─────────────────────────────── pure helpers ──────────────────────────── */

/** base64 length of `rawBytes` bytes (`ceil(n/3)*4`) — the budget unit. */
export function base64EncodedLength(rawBytes: number): number {
  return Math.ceil(rawBytes / 3) * 4
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk))
  }
  return btoa(binary)
}

/** Inverse of `bytesToBase64` (path attachments arrive as base64 over IPC). */
export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function basename(pathOrName: string): string {
  return pathOrName.split(/[\\/]/).pop() ?? pathOrName
}

/**
 * Pixel-bomb pre-check (header dimensions) + format routing.
 *
 * `pass-through` means "may be forwarded untouched IF the PNG denylist strip
 * succeeds without `eXIf` and the stripped base64 fits" — the async pipeline
 * may downgrade it to `re-encode`, never the other way round.
 */
export function classifyImage(
  info: SniffedImageInfo | null,
  rawBytes: number,
  spec: VisionImageSpec = VISION_IMAGE_SPEC
): ImageClassification {
  if (!info) return { kind: 'reject', code: 'image-invalid' }

  // A zero-dimension header is structurally invalid (PNG/GIF never allow 0),
  // and a 0×N PNG would otherwise qualify for pass-through.
  if ((info.width != null && info.width <= 0) || (info.height != null && info.height <= 0)) {
    return { kind: 'reject', code: 'image-invalid' }
  }

  if (info.width != null && info.height != null) {
    if (
      info.width * info.height > spec.maxPixels ||
      Math.max(info.width, info.height) > spec.maxPixelEdge
    ) {
      return { kind: 'reject', code: 'image-too-many-pixels' }
    }
  }

  switch (info.mediaType) {
    case 'image/tiff':
      return { kind: 'reject', code: 'image-unsupported-tiff' }
    case 'image/heic':
      return { kind: 'reject', code: 'image-unsupported-heic' }
    case 'image/png':
    case 'image/gif': {
      // `eXIf` carries orientation: only a Chromium re-encode can bake it.
      if (info.mediaType === 'image/png' && info.hasExif) return { kind: 're-encode' }
      const maxBytes =
        info.mediaType === 'image/png' ? spec.passThroughMaxBytesPng : spec.passThroughMaxBytesGif
      const longEdge = Math.max(info.width ?? Number.POSITIVE_INFINITY, info.height ?? 0)
      if (longEdge <= spec.maxLongEdge && rawBytes <= maxBytes) {
        return { kind: 'pass-through' }
      }
      return { kind: 're-encode' }
    }
    case 'image/jpeg':
    case 'image/webp':
    case 'image/bmp':
    case 'image/avif':
      // Chromium can decode them; providers only take png/jpeg/gif/webp.
      // JPEG/WebP are ALWAYS re-encoded (bakes orientation, drops EXIF/GPS/XMP).
      return { kind: 're-encode' }
    default:
      return { kind: 'reject', code: 'image-invalid' }
  }
}

export type ImageExtensionClass =
  | 'supported'
  | 'unsupported-heic'
  | 'unsupported-tiff'
  | 'not-image'

/** Renderer-local overlay: extensions the shared map intentionally omits. */
const IMAGE_EXTENSION_OVERLAY: Record<string, string> = {
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
}

/**
 * Classify by file extension BEFORE touching the host (path attachments).
 * `.heic/.heif` and `.tiff/.tif` must short-circuit: `readFileData` would
 * otherwise answer `binary` / `too-large` and the user would never see the
 * structured skip chip. `.svg`/`.ico` stay non-images (text attachment path).
 */
export function classifyImageExtension(pathOrName: string): ImageExtensionClass {
  const name = basename(pathOrName)
  const dot = name.lastIndexOf('.')
  if (dot < 0) return 'not-image'
  const extension = name.slice(dot).toLowerCase()
  const mediaType = IMAGE_EXTENSION_TO_MIME[extension] ?? IMAGE_EXTENSION_OVERLAY[extension]
  if (!mediaType) return 'not-image'
  if (mediaType === 'image/tiff') return 'unsupported-tiff'
  if (mediaType === 'image/heic' || mediaType === 'image/heif') return 'unsupported-heic'
  return 'supported'
}

/**
 * Proportional, shrink-only geometry. Both edges are clamped to ≥1 px: a
 * `1×20000` source must not produce a zero-height canvas (drawImage /
 * convertToBlob throw on 0-sized surfaces).
 */
export function computeScaledDimensions(
  width: number,
  height: number,
  maxEdge: number
): { width: number; height: number; scaled: boolean } {
  const longest = Math.max(width, height)
  if (longest <= maxEdge) return { width, height, scaled: false }
  const ratio = maxEdge / longest
  return {
    width: Math.max(1, Math.round(width * ratio)),
    height: Math.max(1, Math.round(height * ratio)),
    scaled: true,
  }
}

/**
 * PNG denylist chunk filter (ADR-44-4). Drops `eXIf`/`tEXt`/`iTXt`/`zTXt`/`tIME`
 * — XMP also lives inside `iTXt` — and keeps everything else (including the
 * APNG `acTL`/`fcTL`/`fdAT` chunks). CRCs are NOT recomputed (nothing removed
 * is a dependent of a kept chunk) and NOT verified: only the structure is
 * checked here (signature, chunk bounds, IHDR first, IEND last). A malformed
 * stream returns `null` so the caller falls back to a re-encode.
 *
 * `hadExif: true` means the file stores orientation in `eXIf`; forwarding it
 * untouched would drop that information, so callers must re-encode instead.
 */
export function stripPngMetadataChunks(
  bytes: Uint8Array
): { bytes: Uint8Array; hadExif: boolean } | null {
  const signatureLength = PNG_SIGNATURE.length
  if (bytes.length < signatureLength + 12 || !startsWith(bytes, PNG_SIGNATURE)) return null

  let offset = signatureLength
  let sawIhdr = false
  let sawIend = false
  let hadExif = false
  let keptLength = signatureLength
  const kept: Uint8Array[] = [bytes.subarray(0, signatureLength)]

  while (offset + 12 <= bytes.length) {
    const length = u32be(bytes, offset)
    const type = ascii(bytes, offset + 4, 4)
    const dataEnd = offset + 8 + length
    const next = dataEnd + 4
    // Truncated chunk / length running past the buffer.
    if (!type || next > bytes.length) return null
    if (!sawIhdr) {
      if (type !== 'IHDR') return null
      sawIhdr = true
    }
    if (type === 'eXIf') hadExif = true
    if (!PNG_METADATA_CHUNKS.has(type)) {
      const slice = bytes.subarray(offset, next)
      kept.push(slice)
      keptLength += slice.length
    }
    if (type === 'IEND') {
      sawIend = true
      offset = next
      break
    }
    offset = next
  }

  // Require IHDR, IEND and no trailing bytes after IEND ("IEND ends the file").
  if (!sawIhdr || !sawIend || offset !== bytes.length) return null

  const out = new Uint8Array(keptLength)
  let cursor = 0
  for (const part of kept) {
    out.set(part, cursor)
    cursor += part.length
  }
  return { bytes: out, hadExif }
}

/**
 * Single-message budget (images only). Text attachments never count; a skipped
 * image keeps its chip but consumes neither a slot nor any characters.
 */
export function checkMessageBudget(
  existing: readonly BudgetAttachment[],
  next: { base64Chars: number; isImage: boolean; skipReason?: string },
  spec: VisionImageSpec = VISION_IMAGE_SPEC
): { ok: true } | { ok: false; code: 'image-budget-exceeded' } {
  let images = 0
  let chars = 0
  for (const attachment of existing) {
    if (!attachment.isImage || attachment.skipReason) continue
    images += 1
    chars += attachment.base64Chars ?? 0
  }
  const counts = next.isImage && !next.skipReason
  if (!counts) return { ok: true }
  if (images + 1 > spec.maxImagesPerMessage) {
    return { ok: false, code: 'image-budget-exceeded' }
  }
  if (chars + next.base64Chars > spec.maxMessageBase64Chars) {
    return { ok: false, code: 'image-budget-exceeded' }
  }
  return { ok: true }
}

/**
 * Append by key, first-come-first-served. Returns `existing` unchanged when
 * every incoming key is already present, so the caller's commit can skip the
 * state update entirely. The result may BE `existing` itself — never mutate it.
 *
 * Clipboard attachments carry a synthetic `clipboard:<counter>` path — two
 * pasted screenshots are both named `image.png`, so name-based dedupe would
 * silently drop the second one (the plan's #17 case).
 */
export function appendUniqueAttachments<A extends { path: string }>(
  existing: A[],
  incoming: readonly A[],
  keyOf: (attachment: A) => string = (attachment) => attachment.path
): A[] {
  let next: A[] | null = null
  const seen = new Set(existing.map(keyOf))
  for (const attachment of incoming) {
    const key = keyOf(attachment)
    if (seen.has(key)) continue
    seen.add(key)
    if (!next) next = [...existing]
    next.push(attachment)
  }
  return next ?? existing
}

/* ───────────────────────────── browser codec (lazy) ────────────────────── */

/**
 * Default codec: Chromium's own decoder + canvas. Created lazily so importing
 * this module under `bun test` never touches DOM globals.
 */
export function createBrowserImageCodec(): ImageCodecAdapter {
  return {
    async decode(bytes: Uint8Array): Promise<DecodedImage> {
      // Copy into an ArrayBuffer-backed view: `BlobPart` does not accept a
      // `SharedArrayBuffer`-backed Uint8Array (TS lib typing, not a runtime
      // constraint — the bytes always come from `arrayBuffer()`/base64).
      const blob = new Blob([new Uint8Array(bytes)])
      // `from-image` bakes the EXIF orientation into the bitmap (no EXIF
      // parser of our own; JPEG/WebP are re-encoded, so orientation survives).
      const bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' })
      return {
        bitmap,
        width: bitmap.width,
        height: bitmap.height,
        hasAlpha: bitmapHasTransparency(bitmap),
      }
    },

    async encode(bitmap: unknown, options: EncodeOptions): Promise<Uint8Array> {
      const canvas = new OffscreenCanvas(options.width, options.height)
      const context = canvas.getContext('2d')
      if (!context) throw new Error('canvas 2d context unavailable')
      if (options.type === 'image/jpeg') {
        // JPEG has no alpha channel: composite onto white instead of letting
        // the canvas default (transparent black) darken the picture.
        context.fillStyle = '#FFFFFF'
        context.fillRect(0, 0, options.width, options.height)
      }
      context.drawImage(bitmap as ImageBitmap, 0, 0, options.width, options.height)
      const blob = await canvas.convertToBlob({
        type: options.type,
        quality: options.quality == null ? undefined : options.quality / 100,
      })
      return new Uint8Array(await blob.arrayBuffer())
    },
  }
}

/**
 * 256×256 grid sample: does the decoded image really carry transparency?
 * Sampling larger than 64 keeps a small transparent region from being averaged
 * away by the downscale (which would flatten it to white on the JPEG path).
 */
function bitmapHasTransparency(bitmap: ImageBitmap): boolean {
  try {
    const width = Math.min(bitmap.width, 256)
    const height = Math.min(bitmap.height, 256)
    if (width < 1 || height < 1) return false
    const canvas = new OffscreenCanvas(width, height)
    const context = canvas.getContext('2d', { willReadFrequently: true })
    if (!context) return false
    context.drawImage(bitmap, 0, 0, width, height)
    const data = context.getImageData(0, 0, width, height).data
    for (let index = 3; index < data.length; index += 4) {
      if (data[index] < 250) return true
    }
    return false
  } catch {
    return false
  }
}

function closeBitmap(bitmap: unknown): void {
  const close = (bitmap as { close?: () => void } | null)?.close
  if (typeof close === 'function') close.call(bitmap)
}

/* ──────────────────────────── the async pipeline ───────────────────────── */

/** Shared by one normalize call: did ANY encode attempt succeed? */
interface EncodeStats {
  succeeded: number
}

async function encodeOrNull(
  codec: ImageCodecAdapter,
  bitmap: unknown,
  options: EncodeOptions,
  stats: EncodeStats
): Promise<Uint8Array | null> {
  try {
    const bytes = await codec.encode(bitmap, options)
    stats.succeeded += 1
    return bytes
  } catch {
    return null
  }
}

function fitsSingleImage(bytes: Uint8Array, spec: VisionImageSpec): boolean {
  return base64EncodedLength(bytes.length) <= spec.maxSingleImageBase64Chars
}

/**
 * Normalize one image for the vision channel.
 *
 * Raw guard → magic sniff → classification → (PNG/GIF) pass-through or decode
 * → decode-time pixel re-check → scale + alpha sample → PNG-first / JPEG ladder
 * → downscale loop → PNG-only anti-inflation. Never throws; failures come back
 * as a `StructuredSkip` the composer shows as a warning chip.
 */
export async function normalizeImageBytes(
  bytes: Uint8Array,
  name: string,
  opts: NormalizeImageOptions = {}
): Promise<NormalizedImage | StructuredSkip> {
  const spec = opts.spec ?? VISION_IMAGE_SPEC
  const maxRawBytes = opts.maxRawBytes ?? spec.maxRawBytesPaste
  const rawLength = bytes.length
  const baseName = basename(name)
  // The declared type is observable only: a clipboard that says image/png but
  // carries JPEG bytes is normal, and magic bytes always win (ADR-44-5).
  const declared = opts.declaredMime ? ` declared=${opts.declaredMime}` : ''
  const skip = (code: ImageSkipCode): StructuredSkip => {
    console.warn(`[anybuff-image] skip code=${code} name=${baseName} bytes=${rawLength}${declared}`)
    return { ok: false, code }
  }
  const done = (
    output: Uint8Array,
    mediaType: SniffedMediaType,
    width: number,
    height: number,
    flags: { wasPassThrough: boolean; wasAlphaFlattened: boolean }
  ): NormalizedImage => {
    const base64 = bytesToBase64(output)
    console.info(
      `[anybuff-image] normalize decision=${flags.wasPassThrough ? 'pass-through' : 're-encode'} ` +
        `bytes=${rawLength}→${output.length} dims=${width}x${height} ` +
        `wasPassThrough=${flags.wasPassThrough} name=${baseName}${declared}`
    )
    return {
      ok: true,
      bytes: output,
      mediaType,
      base64,
      base64Chars: base64.length,
      previewUrl: `data:${mediaType};base64,${base64}`,
      width,
      height,
      wasPassThrough: flags.wasPassThrough,
      wasAlphaFlattened: flags.wasAlphaFlattened,
    }
  }

  // 1. Decode guard (not a memory ceiling — the bytes are already in memory).
  if (rawLength === 0) return skip('image-invalid')
  if (rawLength > maxRawBytes) return skip('image-too-large')

  // 2. Magic bytes decide the format; declared mime types are never trusted.
  const info = sniffImageInfo(bytes)
  const classification = classifyImage(info, rawLength, spec)
  if (classification.kind === 'reject') return skip(classification.code)
  if (!info) return skip('image-invalid')

  // 3–5. Pass-through candidate (PNG/GIF only). PNG goes through the denylist
  // strip first; a structural anomaly or an `eXIf` chunk downgrades it to a
  // re-encode (one-way: pass-through can never be upgraded back).
  if (classification.kind === 'pass-through') {
    const candidate =
      info.mediaType === 'image/png'
        ? (() => {
            const stripped = stripPngMetadataChunks(bytes)
            return stripped && !stripped.hadExif ? stripped.bytes : null
          })()
        : bytes
    if (candidate && fitsSingleImage(candidate, spec)) {
      return done(candidate, info.mediaType, info.width ?? 0, info.height ?? 0, {
        wasPassThrough: true,
        wasAlphaFlattened: false,
      })
    }
    // Fall through to a re-encode. With the default spec this is unreachable
    // (a 150 KiB PNG / 1.2 MiB GIF always fits 4.5M base64 chars) — it only
    // fires when a caller injects a tighter spec.
  }

  // 6. Decode (bakes the EXIF orientation; Chromium throws on real garbage).
  const codec = opts.codec ?? createBrowserImageCodec()
  let decoded: DecodedImage
  try {
    decoded = await codec.decode(bytes)
  } catch {
    return skip('image-decode-failed')
  }

  try {
    if (!(decoded.width > 0) || !(decoded.height > 0)) return skip('image-decode-failed')

    // Formats without header dimensions (AVIF, BMP) can only be checked here.
    if (info.width == null || info.height == null) {
      if (
        decoded.width * decoded.height > spec.maxPixels ||
        Math.max(decoded.width, decoded.height) > spec.maxPixelEdge
      ) {
        return skip('image-too-many-pixels')
      }
    }

    const isPngSource = info.mediaType === 'image/png'
    // Only used by the PNG anti-inflation step (and only without `eXIf`).
    const strippedSource =
      isPngSource && !info.hasExif ? stripPngMetadataChunks(bytes) : null
    const stats: EncodeStats = { succeeded: 0 }

    /**
     * PNG-only anti-inflation: a re-encoded PNG must never be larger than the
     * original minus its metadata chunks (rescues extremely optimized PNGs).
     * JPEG/WebP must NEVER fall back to raw bytes — that would let un-stripped
     * EXIF/GPS back onto the wire.
     */
    const maybeUseStrippedPng = (encoded: Uint8Array, scaled: boolean): Uint8Array => {
      if (!strippedSource || strippedSource.hadExif || scaled) return encoded
      if (!fitsSingleImage(strippedSource.bytes, spec)) return encoded
      return encoded.length >= strippedSource.bytes.length ? strippedSource.bytes : encoded
    }

    let maxEdge = spec.maxLongEdge
    for (;;) {
      const dims = computeScaledDimensions(decoded.width, decoded.height, maxEdge)

      const pngCandidate = async (): Promise<Uint8Array | null> =>
        encodeOrNull(
          codec,
          decoded.bitmap,
          { type: 'image/png', width: dims.width, height: dims.height },
          stats
        )

      // 8a. True transparency keeps PNG (lossless) first; anything over budget
      // falls back to a white-composited JPEG and is flagged as flattened.
      if (decoded.hasAlpha) {
        const png = await pngCandidate()
        if (png) {
          const chosen = maybeUseStrippedPng(png, dims.scaled)
          if (fitsSingleImage(chosen, spec)) {
            return done(chosen, 'image/png', dims.width, dims.height, {
              wasPassThrough: false,
              wasAlphaFlattened: false,
            })
          }
        }
      }

      // 8b. Opaque PNG sources try PNG first, but only when the ENCODED output
      // stays under the 384 KiB budget; otherwise the JPEG ladder wins the
      // traffic argument (4K screenshots save 70–90 %).
      if (!decoded.hasAlpha && isPngSource) {
        const png = await pngCandidate()
        if (png) {
          const chosen = maybeUseStrippedPng(png, dims.scaled)
          if (chosen.length <= spec.pngReencodeOutputMaxBytes && fitsSingleImage(chosen, spec)) {
            return done(chosen, 'image/png', dims.width, dims.height, {
              wasPassThrough: false,
              wasAlphaFlattened: false,
            })
          }
        }
      }

      // 8c. JPEG quality ladder (opaque sources, or alpha that did not fit).
      for (const quality of spec.jpegQualities) {
        const jpeg = await encodeOrNull(
          codec,
          decoded.bitmap,
          { type: 'image/jpeg', quality, width: dims.width, height: dims.height },
          stats
        )
        if (!jpeg) continue
        if (fitsSingleImage(jpeg, spec)) {
          return done(jpeg, 'image/jpeg', dims.width, dims.height, {
            wasPassThrough: false,
            wasAlphaFlattened: decoded.hasAlpha,
          })
        }
      }

      // 8d. Still over budget: shrink 20 % and retry the whole ladder.
      if (maxEdge <= spec.minDownscaleEdge) {
        return skip(stats.succeeded > 0 ? 'image-unreachable-size' : 'image-decode-failed')
      }
      maxEdge = Math.max(spec.minDownscaleEdge, Math.round(maxEdge * 0.8))
    }
  } finally {
    // 9. Always release the decoded bitmap (64 MP RGBA is ~256 MB).
    closeBitmap(decoded.bitmap)
  }
}
