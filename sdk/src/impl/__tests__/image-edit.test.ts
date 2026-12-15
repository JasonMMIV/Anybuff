import { afterAll, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { createImageGeneration, materializeAttachments } from '../image-generation'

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
  const dir = mkdtempSync(join(tmpdir(), 'anybuff-image-edit-'))
  dirs.push(dir)
  return dir
}

function writeConfig(
  dir: string,
  params: { baseURL: string; model: string; capabilities?: Record<string, unknown> },
): void {
  const configPath = join(dir, 'anybuff.json')
  writeFileSync(
    configPath,
    JSON.stringify({
      providers: {
        test: {
          type: 'openai-compatible',
          baseURL: params.baseURL,
          apiKeyEnv: 'TEST_IMAGE_KEY',
          models: [params.model],
          ...(params.capabilities
            ? { modelCapabilities: { [params.model]: params.capabilities } }
            : {}),
        },
      },
      defaultModel: `test/${params.model}`,
    }),
  )
  process.env.ANYBUFF_PROVIDER_CONFIG = configPath
}

async function makeDeps(dir: string, model: string) {
  const deps = await createImageGeneration({
    option: { model: `test/${model}`, outputDir: join(dir, 'images'), maxPerRun: 4 },
    apiKeyOverrides: { test: 'test-key' },
    canViewImages: true,
    allowProjectPaths: false,
    cwd: dir,
  })
  expect(deps).toBeDefined()
  return deps!
}

function failFetch(): void {
  globalThis.fetch = (async () => {
    throw new Error('provider must not be called')
  }) as unknown as typeof fetch
}

beforeEach(() => {
  process.env.ANYBUFF_PROVIDER_CONFIG = ''
  failFetch()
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

describe('generate_image edit protocols', () => {
  it('sends the xAI JSON body (images[], aspect_ratio, no size)', async () => {
    const dir = tempDir()
    writeConfig(dir, { baseURL: 'https://api.x.ai/v1', model: 'grok-imagine-image-2.0' })
    const ids = await materializeAttachments({
      outputDir: join(dir, 'images'),
      content: [
        { image: Buffer.from(png(640, 360)).toString('base64') },
        { image: Buffer.from(png(320, 320)).toString('base64') },
      ],
    })
    let body: Record<string, unknown> = {}
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      body = JSON.parse(String(init?.body))
      return new Response(
        JSON.stringify({ data: [{ b64_json: Buffer.from(png(1392, 752)).toString('base64') }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as unknown as typeof fetch

    const deps = await makeDeps(dir, 'grok-imagine-image-2.0')
    await deps.editImage({
      prompt: 'combine them',
      aspectRatio: '16:9',
      sourceImageIds: [ids[0]!, ids[1]!],
      signal: new AbortController().signal,
    })

    expect(body.model).toBe('grok-imagine-image-2.0')
    expect(Array.isArray(body.images)).toBe(true)
    expect((body.images as unknown[]).length).toBe(2)
    expect(body.image).toBeUndefined()
    expect(body.aspect_ratio).toBe('16:9')
    expect(body.size).toBeUndefined()
  })

  it('sends a single source as image, not images', async () => {
    const dir = tempDir()
    writeConfig(dir, { baseURL: 'https://api.x.ai/v1', model: 'grok-imagine-image-2.0' })
    const ids = await materializeAttachments({
      outputDir: join(dir, 'images'),
      content: [{ image: Buffer.from(png(640, 360)).toString('base64') }],
    })
    let body: Record<string, unknown> = {}
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      body = JSON.parse(String(init?.body))
      return new Response(
        JSON.stringify({ data: [{ b64_json: Buffer.from(png(1392, 752)).toString('base64') }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as unknown as typeof fetch

    const deps = await makeDeps(dir, 'grok-imagine-image-2.0')
    await deps.editImage({
      prompt: 'wider',
      sourceImageIds: [ids[0]!],
      signal: new AbortController().signal,
    })

    const single = body.image as { url?: string } | undefined
    expect(single?.url?.startsWith('data:image/png;base64,')).toBe(true)
    expect(body.images).toBeUndefined()
  })

  it('refuses edits on a generic gateway without an edit declaration', async () => {
    const dir = tempDir()
    writeConfig(dir, { baseURL: 'https://gateway.example/v1', model: 'gpt-image-2.6' })
    const ids = await materializeAttachments({
      outputDir: join(dir, 'images'),
      content: [{ image: Buffer.from(png(64, 64)).toString('base64') }],
    })
    const deps = await makeDeps(dir, 'gpt-image-2.6')

    await expect(
      deps.editImage({
        prompt: 'x',
        sourceImageIds: [ids[0]!],
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/does not support image editing/)
  })

  it('rejects more than four inputs', async () => {
    const dir = tempDir()
    writeConfig(dir, { baseURL: 'https://api.x.ai/v1', model: 'grok-imagine-image-2.0' })
    const ids = await materializeAttachments({
      outputDir: join(dir, 'images'),
      content: Array.from({ length: 5 }, (_, index) => ({
        image: Buffer.from(png(64 + index, 64)).toString('base64'),
      })),
    })
    const deps = await makeDeps(dir, 'grok-imagine-image-2.0')

    await expect(
      deps.editImage({
        prompt: 'x',
        sourceImageIds: ids as string[],
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/at most 4/)
  })

  it('rejects an unknown image id', async () => {
    const dir = tempDir()
    writeConfig(dir, { baseURL: 'https://api.x.ai/v1', model: 'grok-imagine-image-2.0' })
    const deps = await makeDeps(dir, 'grok-imagine-image-2.0')

    await expect(
      deps.editImage({
        prompt: 'x',
        sourceImageIds: [`img_${'a'.repeat(20)}`],
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/not in this conversation's image manifest/)
  })

  it('blocks an SSRF download URL returned by the provider', async () => {
    const dir = tempDir()
    writeConfig(dir, { baseURL: 'https://api.openai.com/v1', model: 'gpt-image-2.6' })
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ data: [{ url: 'http://127.0.0.1:8080/x.png' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch

    const deps = await makeDeps(dir, 'gpt-image-2.6')
    await expect(
      deps.createImage({
        prompt: 'x',
        aspectRatio: '1:1',
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/private or reserved/)
  })
})
