import { afterAll, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { createImageGeneration, materializeAttachments } from '../image-generation'
import {
  OPENCODE_CLIENT_HEADER,
  OPENCODE_SESSION_HEADER,
} from '../provider-session-headers'
import { withRunOverrides } from '../run-overrides'

function png(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(24)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  bytes.set([0x49, 0x48, 0x44, 0x52], 12)
  const view = new DataView(bytes.buffer)
  view.setUint32(16, width)
  view.setUint32(20, height)
  return bytes
}

const dirs: string[] = []
const originalFetch = globalThis.fetch

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'anybuff-image-'))
  dirs.push(dir)
  return dir
}

function writeConfig(
  dir: string,
  imageCapabilities?: Record<string, unknown>,
): string {
  const configPath = join(dir, 'anybuff.json')
  writeFileSync(
    configPath,
    JSON.stringify({
      providers: {
        test: {
          type: 'openai-compatible',
          baseURL: 'https://api.openai.com/v1',
          apiKeyEnv: 'TEST_IMAGE_KEY',
          models: ['gpt-image-2.6'],
          ...(imageCapabilities
            ? { modelCapabilities: { 'gpt-image-2.6': { image: imageCapabilities } } }
            : {}),
        },
      },
      defaultModel: 'test/gpt-image-2.6',
    }),
  )
  process.env.ANYBUFF_PROVIDER_CONFIG = configPath
  return configPath
}

beforeEach(() => {
  process.env.ANYBUFF_PROVIDER_CONFIG = ''
})

afterAll(() => {
  globalThis.fetch = originalFetch
  delete process.env.ANYBUFF_PROVIDER_CONFIG
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

describe('createImageGeneration', () => {
  it('generates, edits, views, lists and materializes attachments', async () => {
    const dir = tempDir()
    writeConfig(dir)
    const generated = png(1024, 1024)
    const edited = png(1024, 768)
    const b64 = Buffer.from(generated).toString('base64')
    let calls = 0
    globalThis.fetch = (async () => {
      calls++
      const payload = calls === 1 ? generated : edited
      return new Response(
        JSON.stringify({ data: [{ b64_json: Buffer.from(payload).toString('base64') }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as unknown as typeof fetch

    const deps = await createImageGeneration({
      option: {
        model: 'test/gpt-image-2.6',
        outputDir: join(dir, 'images'),
        maxPerRun: 2,
      },
      apiKeyOverrides: { test: 'test-key' },
      canViewImages: true,
      allowProjectPaths: false,
      cwd: dir,
    })
    expect(deps).toBeDefined()

    const first = await deps!.createImage({
      prompt: 'a cabin',
      aspectRatio: '1:1',
      signal: new AbortController().signal,
    })
    expect(first.imageId).toMatch(/^img_[0-9a-f]{20}$/)
    expect(readFileSync(first.path).byteLength).toBe(edited.byteLength)
    expect(calls).toBe(1)

    const second = await deps!.editImage({
      prompt: 'make it dusk',
      sourceImageIds: [first.imageId],
      signal: new AbortController().signal,
    })
    expect(second.editedFrom).toEqual([first.imageId])
    expect(calls).toBe(2)

    const viewed = await deps!.viewImage({
      imageId: first.imageId,
      signal: new AbortController().signal,
    })
    expect(viewed.data).toBe(b64)

    const attachmentIds = await materializeAttachments({
      outputDir: join(dir, 'images'),
      content: [{ image: Buffer.from(png(512, 512)).toString('base64'), mediaType: 'image/png' }],
    })
    expect(attachmentIds[0]).toMatch(/^img_/)

    const listed = await deps!.listImages({ signal: new AbortController().signal })
    expect(listed.total).toBe(3)
    expect(listed.images.some((image) => image.source === 'attachment')).toBe(true)
    expect(listed.images.some((image) => image.imageId === first.imageId)).toBe(true)
  })

  it('enforces the per-run success cap', async () => {
    const dir = tempDir()
    writeConfig(dir)
    let calls = 0
    globalThis.fetch = (async () => {
      calls++
      return new Response(
        JSON.stringify({
          data: [{ b64_json: Buffer.from(png(1024, 1024 + calls)).toString('base64') }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as unknown as typeof fetch

    const deps = await createImageGeneration({
      option: { model: 'test/gpt-image-2.6', outputDir: join(dir, 'images'), maxPerRun: 2 },
      apiKeyOverrides: { test: 'test-key' },
      canViewImages: true,
      allowProjectPaths: false,
      cwd: dir,
    })
    await deps!.createImage({ prompt: 'one', aspectRatio: '1:1', signal: new AbortController().signal })
    await deps!.createImage({ prompt: 'two', aspectRatio: '1:1', signal: new AbortController().signal })
    await expect(
      deps!.createImage({ prompt: 'three', aspectRatio: '1:1', signal: new AbortController().signal }),
    ).rejects.toThrow(/reached the image limit/)
    expect(calls).toBe(2)
  })

  it('uses declared edit sizes when an aspect ratio is supplied', async () => {
    const dir = tempDir()
    writeConfig(dir, { sizes: ['1536x864'] })
    const sourceIds = await materializeAttachments({
      outputDir: join(dir, 'images'),
      content: [{ image: Buffer.from(png(1024, 1024)).toString('base64') }],
    })
    let seenSize = ''
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const form = init?.body as FormData
      seenSize = String(form.get('size'))
      return new Response(
        JSON.stringify({ data: [{ b64_json: Buffer.from(png(1536, 864)).toString('base64') }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as unknown as typeof fetch

    const deps = await createImageGeneration({
      option: { model: 'test/gpt-image-2.6', outputDir: join(dir, 'images'), maxPerRun: 4 },
      apiKeyOverrides: { test: 'test-key' },
      canViewImages: true,
      allowProjectPaths: false,
      cwd: dir,
    })
    await deps!.editImage({
      prompt: 'wider',
      aspectRatio: '16:9',
      sourceImageIds: [sourceIds[0]!],
      signal: new AbortController().signal,
    })
    expect(seenSize).toBe('1536x864')
  })

  it('sends provider session headers on image generation calls', async () => {
    const dir = tempDir()
    const configPath = join(dir, 'anybuff.json')
    writeFileSync(
      configPath,
      JSON.stringify({
        providers: {
          'oc-image': {
            type: 'openai-compatible',
            baseURL: 'https://opencode.ai/zen/go/v1',
            apiKeyEnv: 'TEST_IMAGE_KEY',
            models: ['gpt-image-2.6'],
          },
        },
        defaultModel: 'oc-image/gpt-image-2.6',
      }),
    )
    process.env.ANYBUFF_PROVIDER_CONFIG = configPath
    let captured: Headers | undefined
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      captured = new Headers(init?.headers)
      return new Response(
        JSON.stringify({
          data: [{ b64_json: Buffer.from(png(1024, 1024)).toString('base64') }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as unknown as typeof fetch

    await withRunOverrides({ conversationId: 'conv-image-1' }, async () => {
      const deps = await createImageGeneration({
        option: { model: 'oc-image/gpt-image-2.6', outputDir: join(dir, 'images'), maxPerRun: 2 },
        apiKeyOverrides: { 'oc-image': 'test-key' },
        canViewImages: true,
        allowProjectPaths: false,
        cwd: dir,
      })
      await deps!.createImage({
        prompt: 'a cabin',
        aspectRatio: '1:1',
        signal: new AbortController().signal,
      })
    })

    expect(captured?.get(OPENCODE_SESSION_HEADER)).toBe('conv-image-1')
    expect(captured?.get(OPENCODE_CLIENT_HEADER)).toBe('anybuff')
    expect(captured?.get('authorization')).toBe('Bearer test-key')
  })

  it('reserves success slots so parallel calls cannot exceed the cap', async () => {
    const dir = tempDir()
    writeConfig(dir)
    let calls = 0
    globalThis.fetch = (async () => {
      calls++
      const bytes = png(1024, 1024 + calls)
      await new Promise((resolve) => setTimeout(resolve, 5))
      return new Response(
        JSON.stringify({ data: [{ b64_json: Buffer.from(bytes).toString('base64') }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as unknown as typeof fetch

    const deps = await createImageGeneration({
      option: { model: 'test/gpt-image-2.6', outputDir: join(dir, 'images'), maxPerRun: 2 },
      apiKeyOverrides: { test: 'test-key' },
      canViewImages: true,
      allowProjectPaths: false,
      cwd: dir,
    })
    const results = await Promise.allSettled([
      deps!.createImage({ prompt: 'one', aspectRatio: '1:1', signal: new AbortController().signal }),
      deps!.createImage({ prompt: 'two', aspectRatio: '1:1', signal: new AbortController().signal }),
      deps!.createImage({ prompt: 'three', aspectRatio: '1:1', signal: new AbortController().signal }),
    ])

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(2)
    expect(results.some((result) => result.status === 'rejected')).toBe(true)
    expect(calls).toBe(2)
  })

  it('rejects both image_ids and image_path / project escapes', async () => {
    const dir = tempDir()
    writeConfig(dir)
    const deps = await createImageGeneration({
      option: { model: 'test/gpt-image-2.6', outputDir: join(dir, 'images'), maxPerRun: 4 },
      apiKeyOverrides: { test: 'test-key' },
      canViewImages: true,
      allowProjectPaths: true,
      cwd: dir,
    })
    expect(deps).toBeDefined()

    await expect(
      deps!.editImage({
        prompt: 'x',
        sourceImageIds: [`img_${'a'.repeat(20)}`],
        sourcePath: 'assets/logo.png',
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/not both/)

    await expect(
      deps!.editImage({
        prompt: 'x',
        sourcePath: '../outside.png',
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/inside the project/)
  })

  it('surfaces size-unsupported when declared sizes cannot satisfy the ratio', async () => {
    const dir = tempDir()
    writeConfig(dir, { sizes: ['1024x1024'] })
    const ids = await materializeAttachments({
      outputDir: join(dir, 'images'),
      content: [{ image: Buffer.from(png(1024, 1024)).toString('base64') }],
    })
    const deps = await createImageGeneration({
      option: { model: 'test/gpt-image-2.6', outputDir: join(dir, 'images'), maxPerRun: 4 },
      apiKeyOverrides: { test: 'test-key' },
      canViewImages: true,
      allowProjectPaths: false,
      cwd: dir,
    })

    const error = await deps!
      .editImage({
        prompt: 'wider',
        aspectRatio: '16:9',
        sourceImageIds: [ids[0]!],
        signal: new AbortController().signal,
      })
      .then(() => undefined)
      .catch((thrown: { code?: string }) => thrown)

    expect((error as { code?: string } | undefined)?.code).toBe('size-unsupported')
    expect(String((error as { message?: string } | undefined)?.message)).toContain(
      "Unsupported aspect ratio '16:9'",
    )
  })

  it('redacts credentials from provider error bodies on generate and edit', async () => {
    const dir = tempDir()
    writeConfig(dir)
    const secret = 'sk-live-abcdef123456'
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: 'unauthorized',
          echo: `Bearer ${secret} api-key: abc123`,
        }),
        { status: 401, headers: { 'content-type': 'application/json' } },
      )) as unknown as typeof fetch

    const deps = await createImageGeneration({
      option: { model: 'test/gpt-image-2.6', outputDir: join(dir, 'images'), maxPerRun: 4 },
      apiKeyOverrides: { test: 'test-key' },
      canViewImages: true,
      allowProjectPaths: false,
      cwd: dir,
    })

    const generateError = await deps!
      .createImage({ prompt: 'x', aspectRatio: '1:1', signal: new AbortController().signal })
      .then(() => undefined)
      .catch((error: Error) => error)
    expect(String(generateError?.message)).toContain('Bearer [redacted]')
    expect(String(generateError?.message)).not.toContain(secret)
    expect(String(generateError?.message)).not.toContain('abc123')

    const ids = await materializeAttachments({
      outputDir: join(dir, 'images'),
      content: [{ image: Buffer.from(png(64, 64)).toString('base64') }],
    })
    const editError = await deps!
      .editImage({
        prompt: 'x',
        sourceImageIds: [ids[0]!],
        signal: new AbortController().signal,
      })
      .then(() => undefined)
      .catch((error: Error) => error)
    expect(String(editError?.message)).toContain('Bearer [redacted]')
    expect(String(editError?.message)).not.toContain(secret)
    expect(String(editError?.message)).not.toContain('abc123')
  })
})
