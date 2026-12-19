/**
 * AnyBuff image generation seam (ADR-43).
 *
 * Everything provider-specific lives here: model routing, profile selection,
 * HTTP, response decoding, byte validation, atomic asset storage and the
 * per-task manifest. agent-runtime sees only `ImageGenerationDeps`.
 *
 * Assets are content-addressed (`img_` + sha256(bytes)[:20]); the manifest is
 * the single source of truth. Output is always a NEW file: editing never
 * overwrites the source, whether that source is a generated image, a chat
 * attachment or a project file.
 */

import { createHash, randomUUID } from 'crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { basename, dirname, isAbsolute, join, relative } from 'path'

import { loadProviderConfigSync, resolveConfiguredProviderModel, resolveModelCapabilities } from '../provider-config'
import { resolveFilePath } from '../tools/path-utils'
import { assertUrlAllowed } from '../tools/ssrf'
import { detectImage, isEditableImage } from './image-bytes'
import {
  mergeImageParams,
  resolveImageProfile,
  resolveImageSize,
  type ImageProfile,
} from './image-sizes'
import { providerSessionHeaders } from './provider-session-headers'
import { getRunOverrides } from './run-overrides'

import type { GeneratedImage, ImageGenerationDeps } from '@codebuff/common/types/contracts/agent-runtime'
import type {
  ModelCapabilities,
  ProviderConfig,
  ResolvedProviderModel,
} from '../provider-config'

const LOG_PREFIX = '[anybuff-image]'
const MANIFEST_VERSION = 1
const MAX_INPUT_BYTES = 20 * 1024 * 1024
const MAX_VIEW_BYTES = 8 * 1024 * 1024
const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024
const LIST_PAGE_SIZE = 50
const GENERATE_TIMEOUT_MS = 300_000
const DOWNLOAD_TIMEOUT_MS = 60_000

export type ImageGenerationOption = {
  /** `${providerId}/${model}`. */
  model: string
  /** 1–10; default 4. */
  maxPerRun?: number
  /** Host-owned asset directory (task-scoped). */
  outputDir?: string
}

/** Shared output-dir resolution for the run seam and materialization. */
export function imageOutputDir(option?: ImageGenerationOption): string {
  return option?.outputDir?.trim() || join(tmpdir(), 'anybuff-images')
}

export type ImageManifestEntry = {
  file: string
  mimeType: string
  width: number
  height: number
  bytes: number
  source: 'generated' | 'edited' | 'attachment'
  model?: string
  createdAt: number
  sourceImageIds?: string[]
  sourcePath?: string
}

type ImageManifest = {
  version: 1
  images: Record<string, ImageManifestEntry>
}

export class ImageError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'ImageError'
  }
}

function log(message: string): void {
  console.info(`${LOG_PREFIX} ${message}`)
}

function logError(message: string): void {
  console.warn(`${LOG_PREFIX} ${message}`)
}

/**
 * Provider error bodies sometimes echo the request headers. Redact credential
 * shapes before they reach a tool result, a log or the transcript.
 */
function redactProviderBody(text: string): string {
  return text
    .slice(0, 300)
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(
      /\b(x-api-key|api-key|api_key|apikey)\b\s*[:=]\s*["']?[^\s"',}]+/gi,
      '$1=[redacted]',
    )
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[redacted]')
}

function maxPerRunOf(value: number | undefined): number {
  return Math.min(10, Math.max(1, Math.floor(value ?? 4)))
}

function timeoutSignal(ms: number): AbortSignal {
  return AbortSignal.timeout(ms)
}

function abortedError(): ImageError {
  return new ImageError('aborted', 'Tool call cancelled: the run was aborted by the user.')
}

function asImageError(error: unknown): ImageError {
  if (error instanceof ImageError) return error
  if (error instanceof Error && error.name === 'AbortError') return abortedError()
  // Preserve a structured `code` from helpers outside this module (for example
  // ImageSizeError's `size-unsupported`) so the tool result stays actionable.
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === 'string' && code.length > 0) {
    return new ImageError(
      code,
      error instanceof Error ? error.message : String(error),
    )
  }
  return new ImageError(
    'unknown',
    error instanceof Error ? error.message : String(error),
  )
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function makeImageId(bytes: Uint8Array): string {
  return `img_${sha256Hex(bytes).slice(0, 20)}`
}

function manifestPath(outputDir: string): string {
  return join(outputDir, 'manifest.json')
}

function emptyManifest(): ImageManifest {
  return { version: MANIFEST_VERSION, images: {} }
}

function readManifest(outputDir: string): ImageManifest {
  const file = manifestPath(outputDir)
  if (!existsSync(file)) return emptyManifest()
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf-8'))
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      !('images' in parsed) ||
      typeof (parsed as { images: unknown }).images !== 'object' ||
      (parsed as { images: unknown }).images === null
    ) {
      return emptyManifest()
    }
    return {
      version: MANIFEST_VERSION,
      images: (parsed as { images: ImageManifest['images'] }).images,
    }
  } catch {
    return emptyManifest()
  }
}

function fsyncFile(filePath: string): void {
  let fd: number | undefined
  try {
    fd = openSync(filePath, 'r+')
    fsyncSync(fd)
  } catch {
    // Best-effort durability.
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // ignore
      }
    }
  }
}

function renameWithRetry(fromPath: string, toPath: string): void {
  let delay = 50
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      renameSync(fromPath, toPath)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (!['EPERM', 'EACCES', 'EBUSY', 'EEXIST'].includes(code ?? '') || attempt === 5) {
        throw error
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay)
      delay *= 2
    }
  }
}

function writeBytesAtomic(filePath: string, bytes: Uint8Array): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`
  writeFileSync(tempPath, bytes)
  fsyncFile(tempPath)
  renameWithRetry(tempPath, filePath)
}

function writeManifestAtomic(outputDir: string, manifest: ImageManifest): void {
  const file = manifestPath(outputDir)
  mkdirSync(dirname(file), { recursive: true })
  const tempPath = `${file}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`
  writeFileSync(tempPath, JSON.stringify(manifest, null, 2), 'utf-8')
  fsyncFile(tempPath)
  renameWithRetry(tempPath, file)
}

/**
 * manifest read-modify-write is single-writer per output directory. Root and
 * concurrent subagents can generate at the same time; without this a
 * last-write-wins race drops one of the entries.
 */
const manifestQueues = new Map<string, Promise<unknown>>()

function withManifestLock<T>(outputDir: string, fn: () => Promise<T>): Promise<T> {
  const key = join(outputDir, 'manifest.json')
  const previous = manifestQueues.get(key) ?? Promise.resolve()
  const next = previous.then(fn, fn)
  const tail = next.then(
    () => undefined,
    () => undefined,
  )
  manifestQueues.set(key, tail)
  // Drop the entry once this queue drains (unless a newer write replaced it),
  // so long-lived processes do not retain one promise per output directory.
  void tail.then(() => {
    if (manifestQueues.get(key) === tail) manifestQueues.delete(key)
  })
  return next
}

function ensureOutputDir(outputDir: string): void {
  mkdirSync(outputDir, { recursive: true, mode: 0o700 })
}

function readImageFile(path: string, maxBytes: number): Uint8Array {
  let stat
  try {
    stat = statSync(path)
  } catch {
    throw new ImageError('image-not-found', 'The stored image file is missing.')
  }
  if (!stat.isFile()) {
    throw new ImageError('image-invalid', `${basename(path)} is not a regular file.`)
  }
  if (stat.size > maxBytes) {
    throw new ImageError(
      'image-too-large',
      `The image is larger than ${Math.round(maxBytes / 1024 / 1024)} MB.`,
    )
  }
  return readFileSync(path)
}

function detectOrThrow(bytes: Uint8Array, code = 'image-invalid') {
  const info = detectImage(bytes)
  if (!info) {
    throw new ImageError(code, 'The data is not a PNG, JPEG, WebP or GIF image.')
  }
  return info
}

function projectImagePath(params: {
  cwd: string
  imagePath: string
  maxBytes: number
  allowGif?: boolean
}): { path: string; relativePath: string; bytes: Uint8Array } {
  const { cwd, imagePath, maxBytes, allowGif = false } = params
  const resolved = resolveFilePath(cwd, imagePath)
  if (!resolved.isWithinProject) {
    throw new ImageError(
      'image-path-outside-project',
      'image_path must point to a file inside the project. Attach the file to the chat instead.',
    )
  }

  let realRoot: string
  let realTarget: string
  try {
    realRoot = realpathSync.native(cwd)
    realTarget = realpathSync.native(resolved.fullPath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'unknown'
    throw new ImageError(
      'image-path-unreadable',
      `Could not read image_path (${code}).`,
    )
  }

  const rel = relative(realRoot, realTarget)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new ImageError(
      'image-path-outside-project',
      'image_path must point to a file inside the project. Attach the file to the chat instead.',
    )
  }

  let stat
  try {
    stat = statSync(realTarget)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'unknown'
    throw new ImageError('image-path-unreadable', `Could not read image_path (${code}).`)
  }
  if (!stat.isFile()) {
    throw new ImageError('image-path-invalid', 'image_path must point to a regular file.')
  }
  if (stat.size > maxBytes) {
    throw new ImageError('image-path-too-large', `image_path is larger than ${Math.round(maxBytes / 1024 / 1024)} MB.`)
  }
  const bytes = readFileSync(realTarget)
  const info = detectImage(bytes)
  if (!info || (!allowGif && !isEditableImage(info))) {
    throw new ImageError(
      'image-path-invalid',
      allowGif
        ? 'image_path is not a PNG, JPEG, WebP or GIF image inside the project.'
        : 'image_path is not a PNG, JPEG or WebP image inside the project.',
    )
  }
  return { path: realTarget, relativePath: resolved.relativePath, bytes }
}

async function readResponseCapped(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  const contentLength = response.headers.get('content-length')
  if (contentLength && Number(contentLength) > maxBytes) {
    throw new ImageError('download-failed', 'The downloaded image is too large.')
  }
  if (!response.body) {
    const buffer = new Uint8Array(await response.arrayBuffer())
    if (buffer.byteLength > maxBytes) {
      throw new ImageError('download-failed', 'The downloaded image is too large.')
    }
    return buffer
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel()
      throw new ImageError('download-failed', 'The downloaded image is too large.')
    }
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

/**
 * Download a provider-returned image URL without leaking the provider key.
 *
 * Residual risk (accepted, see ADR-43): `assertUrlAllowed` validates the URL
 * host, but the following `fetch` resolves DNS again — a rebinding DNS server
 * can still answer with a private address. Pinning the resolved IP needs a
 * custom dispatcher; P0 keeps the pre-flight check, manual redirects and the
 * byte cap.
 */
async function downloadImage(url: string, signal: AbortSignal): Promise<Uint8Array> {
  let current = url
  for (let hop = 0; hop < 4; hop++) {
    await assertUrlAllowed(new URL(current))
    const response = await fetch(current, {
      redirect: 'manual',
      signal: AbortSignal.any([signal, timeoutSignal(DOWNLOAD_TIMEOUT_MS)]),
    })
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      if (!location) {
        throw new ImageError('download-failed', 'The image server redirected without a location.')
      }
      if (hop === 3) {
        throw new ImageError('download-failed', 'Too many redirects while downloading the image.')
      }
      current = new URL(location, current).toString()
      continue
    }
    if (!response.ok) {
      throw new ImageError(
        'download-failed',
        `Could not download the generated image (HTTP ${response.status}).`,
      )
    }
    return readResponseCapped(response, MAX_DOWNLOAD_BYTES)
  }
  throw new ImageError('download-failed', 'Too many redirects while downloading the image.')
}

function providerHeaders(provider: ResolvedProviderModel): Record<string, string> {
  return {
    ...providerSessionHeaders({
      providerId: provider.providerId,
      baseURL: provider.provider.baseURL,
      conversationId: getRunOverrides()?.conversationId,
    }),
    ...(provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : {}),
    'user-agent': 'anybuff-image/1.0',
  }
}

type ProviderCallResult = {
  bytes: Uint8Array
  model: string
}

function decodeProviderResponse(
  payload: unknown,
  provider: ResolvedProviderModel,
): { b64?: string; url?: string } {
  if (!payload || typeof payload !== 'object') {
    throw new ImageError('provider-empty', 'The image provider returned no image.')
  }
  const data = (payload as { data?: unknown }).data
  if (!Array.isArray(data) || data.length === 0) {
    throw new ImageError('provider-empty', 'The image provider returned no image.')
  }
  const first = data[0]
  if (!first || typeof first !== 'object') {
    throw new ImageError('provider-empty', 'The image provider returned no image.')
  }
  const b64 = (first as { b64_json?: unknown }).b64_json
  const url = (first as { url?: unknown }).url
  if (typeof b64 === 'string' && b64.length > 0) return { b64 }
  if (typeof url === 'string' && url.length > 0) return { url }
  throw new ImageError('provider-empty', `The image provider returned no image for ${provider.providerId}/${provider.providerModel}.`)
}

async function fetchJson(
  url: string,
  init: RequestInit,
  signal: AbortSignal,
): Promise<unknown> {
  const response = await fetch(url, {
    ...init,
    signal: AbortSignal.any([signal, timeoutSignal(GENERATE_TIMEOUT_MS)]),
  })
  const text = await response.text()
  if (!response.ok) {
    const body = redactProviderBody(text)
    throw new ImageError(
      'provider-http',
      `Image provider returned HTTP ${response.status}: ${body}`,
    )
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new ImageError('provider-empty', 'The image provider returned invalid JSON.')
  }
}

function generationBody(params: {
  provider: ResolvedProviderModel
  profile: ImageProfile
  prompt: string
  aspectRatio: string
  capabilities: ModelCapabilities
}): Record<string, unknown> {
  const { provider, profile, prompt, aspectRatio, capabilities } = params
  const size = resolveImageSize({ profile, aspectRatio })
  return {
    model: provider.providerModel,
    prompt,
    n: 1,
    ...(profile.id === 'xai'
      ? {
          aspect_ratio: size.aspectRatio,
          resolution: profile.resolution ?? '1k',
        }
      : { size: size.size }),
    ...mergeImageParams(capabilities.image?.params),
  }
}

async function callGeneration(params: {
  provider: ResolvedProviderModel
  profile: ImageProfile
  prompt: string
  aspectRatio: string
  capabilities: ModelCapabilities
  signal: AbortSignal
}): Promise<ProviderCallResult> {
  const { provider, profile, prompt, aspectRatio, capabilities, signal } = params
  const baseURL = provider.provider.baseURL.replace(/\/+$/, '')
  const payload = await fetchJson(
    `${baseURL}/images/generations`,
    {
      method: 'POST',
      headers: {
        ...providerHeaders(provider),
        'content-type': 'application/json',
      },
      body: JSON.stringify(
        generationBody({ provider, profile, prompt, aspectRatio, capabilities }),
      ),
    },
    signal,
  )
  const image = decodeProviderResponse(payload, provider)
  if (image.b64) {
    return { bytes: Buffer.from(image.b64, 'base64'), model: `${provider.providerId}/${provider.providerModel}` }
  }
  return {
    bytes: await downloadImage(image.url!, signal),
    model: `${provider.providerId}/${provider.providerModel}`,
  }
}

async function callOpenAIEdit(params: {
  provider: ResolvedProviderModel
  profile: ImageProfile
  prompt: string
  sources: Uint8Array[]
  sourceNames: string[]
  width: number
  height: number
  aspectRatio?: string
  capabilities: ModelCapabilities
  signal: AbortSignal
}): Promise<ProviderCallResult> {
  const { profile, provider, prompt, sources, sourceNames, width, height, aspectRatio, capabilities, signal } =
    params
  const baseURL = provider.provider.baseURL.replace(/\/+$/, '')
  // Respect the profile's declared `allowedSizes` rather than rebuilding a
  // synthetic OpenAI profile here. An explicit ratio maps through the table;
  // without one, keep the source image's exact dimensions.
  const size = resolveImageSize({
    profile,
    ...(aspectRatio ? { aspectRatio } : { source: { width, height } }),
  }).size
  const form = new FormData()
  form.append('model', provider.providerModel)
  form.append('prompt', prompt)
  form.append('n', '1')
  form.append('size', size ?? `${width}x${height}`)
  sources.forEach((bytes, index) => {
    const info = detectOrThrow(bytes)
    form.append(
      'image[]',
      new Blob([bytes as unknown as BlobPart], { type: info.mimeType }),
      sourceNames[index] ?? `source-${index}.${info.extension}`,
    )
  })
  for (const [key, value] of Object.entries(mergeImageParams(capabilities.image?.params))) {
    form.append(key, String(value))
  }

  const response = await fetch(`${baseURL}/images/edits`, {
    method: 'POST',
    headers: providerHeaders(provider),
    body: form,
    signal: AbortSignal.any([signal, timeoutSignal(GENERATE_TIMEOUT_MS)]),
  })
  const text = await response.text()
  if (!response.ok) {
    throw new ImageError(
      'provider-http',
      `Image provider returned HTTP ${response.status}: ${redactProviderBody(text)}`,
    )
  }
  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch {
    throw new ImageError('provider-empty', 'The image provider returned invalid JSON.')
  }
  const image = decodeProviderResponse(payload, provider)
  if (image.b64) {
    return {
      bytes: Buffer.from(image.b64, 'base64'),
      model: `${provider.providerId}/${provider.providerModel}`,
    }
  }
  return {
    bytes: await downloadImage(image.url!, signal),
    model: `${provider.providerId}/${provider.providerModel}`,
  }
}

async function callXaiEdit(params: {
  provider: ResolvedProviderModel
  prompt: string
  sources: Uint8Array[]
  aspectRatio?: string
  capabilities: ModelCapabilities
  signal: AbortSignal
}): Promise<ProviderCallResult> {
  const { provider, prompt, sources, aspectRatio, capabilities, signal } = params
  const baseURL = provider.provider.baseURL.replace(/\/+$/, '')
  const references = sources.map((bytes) => {
    if (bytes.byteLength > MAX_VIEW_BYTES) {
      throw new ImageError('edit-input-too-large', 'An xAI edit input is larger than 8 MB.')
    }
    const info = detectOrThrow(bytes)
    return {
      url: `data:${info.mimeType};base64,${Buffer.from(bytes).toString('base64')}`,
      type: 'image_url',
    }
  })
  const body = {
    model: provider.providerModel,
    prompt,
    ...(references.length === 1
      ? { image: references[0] }
      : { images: references }),
    ...(aspectRatio ? { aspect_ratio: aspectRatio } : {}),
    ...mergeImageParams(capabilities.image?.params),
  }
  const payload = await fetchJson(
    `${baseURL}/images/edits`,
    {
      method: 'POST',
      headers: {
        ...providerHeaders(provider),
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    },
    signal,
  )
  const image = decodeProviderResponse(payload, provider)
  if (image.b64) {
    return {
      bytes: Buffer.from(image.b64, 'base64'),
      model: `${provider.providerId}/${provider.providerModel}`,
    }
  }
  return {
    bytes: await downloadImage(image.url!, signal),
    model: `${provider.providerId}/${provider.providerModel}`,
  }
}

function assertAspectRatio(profile: ImageProfile, aspectRatio: string | undefined): void {
  if (!aspectRatio) return
  if (!(profile.allowedRatios as readonly string[]).includes(aspectRatio)) {
    throw new ImageError(
      'size-unsupported',
      `Unsupported aspect ratio '${aspectRatio}'. Supported: ${profile.allowedRatios.join(', ')}.`,
    )
  }
}

function assertBudget(params: {
  successCount: number
  reservedSuccessCount: number
  attemptCount: number
  maxPerRun: number
  maxAttempts: number
}): void {
  if (params.successCount + params.reservedSuccessCount >= params.maxPerRun) {
    throw new ImageError(
      'limit-reached',
      `This run reached the image limit (${params.maxPerRun}). Send another message to continue.`,
    )
  }
  if (params.attemptCount >= params.maxAttempts) {
    throw new ImageError(
      'attempts-exhausted',
      `Image generation failed ${params.maxAttempts} times this run. Check the provider/model and try again.`,
    )
  }
}

async function saveImage(params: {
  outputDir: string
  bytes: Uint8Array
  model: string
  source: 'generated' | 'edited'
  sourceImageIds?: string[]
  sourcePath?: string
}): Promise<GeneratedImage> {
  const { outputDir, bytes, model, source, sourceImageIds, sourcePath } = params
  if (bytes.byteLength > MAX_INPUT_BYTES) {
    throw new ImageError('image-too-large', 'The generated image is larger than 20 MB.')
  }
  const info = detectOrThrow(bytes)
  const imageId = makeImageId(bytes)
  const file = `${imageId}.${info.extension}`
  const target = join(outputDir, file)

  return withManifestLock(outputDir, async () => {
    ensureOutputDir(outputDir)
    const manifest = readManifest(outputDir)
    const existing = manifest.images[imageId]
    const wroteNewFile = !existing || !existsSync(target)
    if (wroteNewFile) {
      writeBytesAtomic(target, bytes)
    }
    manifest.images[imageId] = {
      file,
      mimeType: info.mimeType,
      width: info.width,
      height: info.height,
      bytes: bytes.byteLength,
      source,
      model,
      createdAt: existing?.createdAt ?? Date.now(),
      ...(sourceImageIds?.length ? { sourceImageIds } : {}),
      ...(sourcePath ? { sourcePath } : {}),
    }
    try {
      writeManifestAtomic(outputDir, manifest)
    } catch (error) {
      // ADR-13: never leave a newly written asset behind when the manifest
      // write fails; the image would be undiscoverable and leak disk space.
      if (wroteNewFile) {
        try {
          rmSync(target, { force: true })
        } catch {
          // best-effort
        }
      }
      throw error
    }
    return {
      imageId,
      path: target,
      mimeType: info.mimeType,
      width: info.width,
      height: info.height,
      model,
      ...(sourceImageIds?.length ? { editedFrom: sourceImageIds } : {}),
      ...(sourcePath ? { sourcePath } : {}),
    }
  })
}

/**
 * Materialize chat attachments into the task asset store. Called by the SDK
 * run before the user message is built. Invalid images are skipped (the run
 * must not fail because one attachment was not an image); ids are returned in
 * content order so the message can carry an `[Attached image IDs: ...]` hint.
 */
export async function materializeAttachments(params: {
  outputDir: string
  content: Array<{ image: string; mediaType?: string }>
}): Promise<Array<string | undefined>> {
  const { outputDir, content } = params
  if (content.length === 0) return []
  ensureOutputDir(outputDir)
  return withManifestLock(outputDir, async () => {
    const manifest = readManifest(outputDir)
    const ids: Array<string | undefined> = []
    for (const part of content) {
      try {
        const comma = part.image.indexOf(',')
        const base64 = comma >= 0 ? part.image.slice(comma + 1) : part.image
        const bytes = Buffer.from(base64, 'base64')
        if (bytes.byteLength === 0 || bytes.byteLength > MAX_INPUT_BYTES) {
          logError(`attach-rejected code=too-large bytes=${bytes.byteLength}`)
          ids.push(undefined)
          continue
        }
        const info = detectImage(bytes)
        if (!info) {
          logError(`attach-rejected code=invalid bytes=${bytes.byteLength}`)
          ids.push(undefined)
          continue
        }
        const imageId = makeImageId(bytes)
        const file = `${imageId}.${info.extension}`
        const target = join(outputDir, file)
        if (!manifest.images[imageId] || !existsSync(target)) {
          writeBytesAtomic(target, bytes)
          manifest.images[imageId] = {
            file,
            mimeType: info.mimeType,
            width: info.width,
            height: info.height,
            bytes: bytes.byteLength,
            source: 'attachment',
            createdAt: Date.now(),
          }
          writeManifestAtomic(outputDir, manifest)
        }
        log(`attach id=${imageId} bytes=${bytes.byteLength} ok`)
        ids.push(imageId)
      } catch (error) {
        logError(`attach-rejected code=unknown`)
        ids.push(undefined)
      }
    }
    return ids
  })
}

export async function createImageGeneration(params: {
  option?: ImageGenerationOption
  apiKeyOverrides?: Record<string, string>
  canViewImages: boolean
  allowProjectPaths: boolean
  cwd: string
}): Promise<ImageGenerationDeps | undefined> {
  const { option, apiKeyOverrides, canViewImages, allowProjectPaths, cwd } = params

  let model = option?.model?.trim()
  let outputDir = option?.outputDir?.trim()
  let configuredMaxPerRun: number | undefined
  if (!model) {
    try {
      const config = loadProviderConfigSync().config
      const configured = config.imageModel
      model = typeof configured === 'string' ? configured.trim() : undefined
      configuredMaxPerRun = config.imageMaxPerRun
      outputDir = outputDir ?? imageOutputDir(option)
    } catch (error) {
      logError(`config-load-failed ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }
  if (!model) return undefined
  outputDir = outputDir ?? imageOutputDir(option)
  try {
    ensureOutputDir(outputDir)
  } catch (error) {
    // A read-only/corrupt data dir must not take down a normal chat run.
    logError(`output-dir-failed ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }

  const maxPerRun = maxPerRunOf(option?.maxPerRun ?? configuredMaxPerRun)
  const maxAttempts = Math.max(8, maxPerRun + 4)

  let loadedConfig: ReturnType<typeof loadProviderConfigSync>
  let resolved: ResolvedProviderModel | undefined
  let capabilities: ModelCapabilities = {}
  let resolveError: ImageError | undefined

  try {
    loadedConfig = loadProviderConfigSync()
    resolved = resolveConfiguredProviderModel({
      model,
      loadedConfig,
      apiKeyOverrides,
    })
    if (!resolved) {
      resolveError = new ImageError(
        'model-unroutable',
        `Cannot route image model '${model}'. Check the provider mapping in anybuff.json.`,
      )
    } else {
      capabilities = resolveModelCapabilities({
        providerId: resolved.providerId,
        model,
        loadedConfig,
      })
      if (resolved.provider.type !== 'openai-compatible' && !capabilities.image) {
        resolveError = new ImageError(
          'provider-unsupported',
          `Image generation needs an OpenAI-compatible provider or an explicit modelCapabilities.image declaration; '${resolved.providerId}' is ${resolved.provider.type}.`,
        )
      }
    }
  } catch (error) {
    resolveError = new ImageError(
      'no-api-key',
      error instanceof Error ? error.message : String(error),
    )
  }

  const getResolved = (): ResolvedProviderModel => {
    if (resolveError) throw resolveError
    if (!resolved) {
      throw new ImageError('model-unroutable', `Cannot route image model '${model}'.`)
    }
    return resolved
  }

  const profile = (): ImageProfile => {
    const current = getResolved()
    return resolveImageProfile({
      provider: current.provider as ProviderConfig,
      model,
      capabilities,
    })
  }

  let successCount = 0
  let attemptCount = 0
  // Root and parallel subagents share this closure. Reserve a success slot
  // synchronously before the HTTP call; otherwise several concurrent calls
  // can all pass the budget check before any of them increments successCount.
  let reservedSuccessCount = 0

  const reserve = (): (() => void) => {
    assertBudget({
      successCount,
      reservedSuccessCount,
      attemptCount,
      maxPerRun,
      maxAttempts,
    })
    attemptCount++
    reservedSuccessCount++
    let released = false
    return () => {
      if (released) return
      released = true
      reservedSuccessCount = Math.max(0, reservedSuccessCount - 1)
    }
  }

  const createImage: ImageGenerationDeps['createImage'] = async (input) => {
    if (input.signal.aborted) throw abortedError()
    try {
      const provider = getResolved()
      const currentProfile = profile()
      assertAspectRatio(currentProfile, input.aspectRatio)
      const releaseSlot = reserve()
      try {
        const image = await callGeneration({
        provider,
        profile: currentProfile,
        prompt: input.prompt,
        aspectRatio: input.aspectRatio,
          capabilities,
          signal: input.signal,
        })
        const saved = await saveImage({
          outputDir: outputDir!,
          bytes: image.bytes,
          model: image.model,
          source: 'generated',
        })
        successCount++
        releaseSlot()
        log(`model=${image.model} size=${saved.width}x${saved.height} bytes=${image.bytes.byteLength} ok`)
        return saved
      } catch (error) {
        releaseSlot()
        throw error
      }
    } catch (error) {
      throw asImageError(error)
    }
  }

  const editImage: ImageGenerationDeps['editImage'] = async (input) => {
    if (input.signal.aborted) throw abortedError()
    if (input.sourceImageIds?.length && input.sourcePath) {
      throw new ImageError('image-source-conflict', 'Pass either image_ids or image_path, not both.')
    }
    if (!input.sourceImageIds?.length && !input.sourcePath) {
      throw new ImageError('image-source-required', 'Pass image_ids or image_path.')
    }
    try {
      const provider = getResolved()
      const currentProfile = profile()
      assertAspectRatio(currentProfile, input.aspectRatio)
      if (currentProfile.editMode === 'unsupported') {
        throw new ImageError(
          'edit-unsupported',
          `${model} does not support image editing. Choose an edit-capable model.`,
        )
      }

      let sources: Uint8Array[] = []
      let names: string[] = []
      let width = 1024
      let height = 1024
      let sourceImageIds: string[] | undefined
      let sourcePath: string | undefined

      if (input.sourceImageIds?.length) {
        if (input.sourceImageIds.length > 4) {
          throw new ImageError('edit-input-too-many', 'You can edit at most 4 images at once.')
        }
        const manifest = readManifest(outputDir!)
        sourceImageIds = []
        for (const imageId of input.sourceImageIds) {
          const entry = manifest.images[imageId]
          if (!entry) {
            throw new ImageError('image-not-found', `Image ${imageId} is not in this conversation's image manifest.`)
          }
          const target = join(outputDir!, entry.file)
          const bytes = readImageFile(target, MAX_INPUT_BYTES)
          const info = detectOrThrow(bytes)
          if (!isEditableImage(info)) {
            throw new ImageError('edit-input-invalid', 'One of the source images is not a PNG, JPEG or WebP image.')
          }
          if (sources.length === 0) {
            width = info.width
            height = info.height
          }
          sources.push(bytes)
          names.push(entry.file)
          sourceImageIds.push(imageId)
        }
      } else {
        if (!allowProjectPaths) {
          throw new ImageError(
            'image-path-unavailable',
            'image_path is not available in Chat mode. Attach the image to the chat instead.',
          )
        }
        const source = projectImagePath({
          cwd,
          imagePath: input.sourcePath!,
          maxBytes: MAX_INPUT_BYTES,
        })
        const info = detectOrThrow(source.bytes)
        if (!isEditableImage(info)) {
          throw new ImageError('image-path-invalid', 'image_path is not a PNG, JPEG or WebP image inside the project.')
        }
        width = info.width
        height = info.height
        sources = [source.bytes]
        names = [basename(source.relativePath)]
        sourcePath = source.relativePath
      }

      if (provider.provider.type !== 'openai-compatible') {
        throw new ImageError(
          'provider-unsupported',
          `Image editing needs an OpenAI-compatible provider; '${provider.providerId}' is ${provider.provider.type}.`,
        )
      }

      // Count only real HTTP attempts: an unsupported edit or a missing id must
      // surface as its own error, not exhaust the budget and become
      // `attempts-exhausted` after eight tool calls.
      const releaseSlot = reserve()
      try {
        const image =
          currentProfile.editMode === 'openai-multipart'
            ? await callOpenAIEdit({
                provider,
                profile: currentProfile,
                prompt: input.prompt,
                sources,
                sourceNames: names,
                width,
                height,
                aspectRatio: input.aspectRatio,
                capabilities,
                signal: input.signal,
              })
            : await callXaiEdit({
                provider,
                prompt: input.prompt,
                sources,
                // xAI has no `size`: when the model did not choose a ratio, use
                // the nearest supported ratio to the first source image.
                aspectRatio:
                  input.aspectRatio ??
                  resolveImageSize({
                    profile: currentProfile,
                    source: { width, height },
                  }).aspectRatio,
                capabilities,
                signal: input.signal,
              })

        const saved = await saveImage({
          outputDir: outputDir!,
          bytes: image.bytes,
          model: image.model,
          source: 'edited',
          ...(sourceImageIds?.length ? { sourceImageIds } : {}),
          ...(sourcePath ? { sourcePath } : {}),
        })
        successCount++
        releaseSlot()
        log(`edit model=${image.model} inputs=${sources.length} bytes=${image.bytes.byteLength} ok`)
        return saved
      } catch (error) {
        releaseSlot()
        throw error
      }
    } catch (error) {
      throw asImageError(error)
    }
  }

  const viewImage: ImageGenerationDeps['viewImage'] = async (input) => {
    if (input.signal.aborted) throw abortedError()
    if (input.imageId && input.imagePath) {
      throw new ImageError('image-source-conflict', 'Pass either image_id or image_path, not both.')
    }
    if (!input.imageId && !input.imagePath) {
      throw new ImageError('image-source-required', 'Pass image_id or image_path.')
    }
    if (input.imagePath) {
      if (!allowProjectPaths) {
        throw new ImageError(
          'image-path-unavailable',
          'image_path is not available in Chat mode. Attach the image to the chat instead.',
        )
      }
      const source = projectImagePath({
        cwd,
        imagePath: input.imagePath,
        maxBytes: MAX_INPUT_BYTES,
        allowGif: true,
      })
      if (source.bytes.byteLength > MAX_VIEW_BYTES) {
        throw new ImageError('view-too-large', 'The image is larger than 8 MB and cannot be viewed.')
      }
      const info = detectOrThrow(source.bytes)
      return {
        path: source.path,
        data: Buffer.from(source.bytes).toString('base64'),
        mimeType: info.mimeType,
        width: info.width,
        height: info.height,
      }
    }

    const manifest = readManifest(outputDir!)
    const entry = manifest.images[input.imageId!]
    if (!entry) {
      throw new ImageError('image-not-found', `Image ${input.imageId} is not in this conversation's image manifest.`)
    }
    const target = join(outputDir!, entry.file)
    const fileRelative = relative(outputDir!, target)
    if (!fileRelative || fileRelative.startsWith('..') || isAbsolute(fileRelative)) {
      throw new ImageError('image-invalid', 'Manifest file escapes the image directory.')
    }
    let stat
    try {
      stat = statSync(target)
    } catch {
      throw new ImageError('image-not-found', 'The stored image file is missing.')
    }
    if (stat.size > MAX_VIEW_BYTES) {
      throw new ImageError('view-too-large', 'The image is larger than 8 MB and cannot be viewed.')
    }
    const bytes = readFileSync(target)
    const info = detectImage(bytes)
    if (!info) {
      throw new ImageError('image-invalid', 'The stored image is not a PNG, JPEG, WebP or GIF image.')
    }
    log(`view id=${input.imageId} bytes=${bytes.byteLength} ok`)
    return {
      path: target,
      data: Buffer.from(bytes).toString('base64'),
      mimeType: info.mimeType,
      width: info.width,
      height: info.height,
    }
  }

  const listImages: ImageGenerationDeps['listImages'] = async (input) => {
    if (input.signal.aborted) throw abortedError()
    const manifest = readManifest(outputDir!)
    const entries = Object.entries(manifest.images)
      .map(([imageId, entry]) => ({ imageId, ...entry }))
      .sort((a, b) => b.createdAt - a.createdAt)
    const offset = Math.max(0, Math.floor(input.offset ?? 0))
    const page = entries.slice(offset, offset + LIST_PAGE_SIZE)
    const nextOffset = offset + page.length < entries.length ? offset + page.length : undefined
    log(`list offset=${offset} count=${page.length} total=${entries.length}`)
    return {
      images: page.map((entry) => ({
        imageId: entry.imageId,
        mimeType: entry.mimeType,
        width: entry.width,
        height: entry.height,
        source: entry.source,
        createdAt: entry.createdAt,
        ...(entry.sourcePath ? { sourcePath: entry.sourcePath } : {}),
      })),
      total: entries.length,
      ...(nextOffset !== undefined ? { nextOffset } : {}),
    }
  }

  return {
    model,
    maxPerRun,
    maxAttempts,
    canViewImages,
    allowProjectPaths,
    createImage,
    editImage,
    viewImage,
    listImages,
  }
}
