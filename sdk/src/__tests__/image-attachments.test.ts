import { afterAll, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { createImageGeneration, materializeAttachments } from '../impl/image-generation'

const MAX_BYTES = 20 * 1024 * 1024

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
  const dir = mkdtempSync(join(tmpdir(), 'anybuff-image-attach-'))
  dirs.push(dir)
  return dir
}

function imageDir(dir: string): string {
  return join(dir, 'images')
}

function readManifest(dir: string): {
  images: Record<string, { source?: string; bytes?: number }>
} {
  const file = join(imageDir(dir), 'manifest.json')
  // Mirror production: a missing manifest means "nothing accepted yet", but a
  // present-and-corrupt manifest must fail the test instead of passing it.
  if (!existsSync(file)) return { images: {} }
  return JSON.parse(readFileSync(file, 'utf-8'))
}

beforeEach(() => {
  globalThis.fetch = (async () => {
    throw new Error('materializeAttachments must not call the provider')
  }) as unknown as typeof fetch
})

afterAll(() => {
  globalThis.fetch = originalFetch
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

describe('materializeAttachments', () => {
  it('is content-addressed and idempotent', async () => {
    const dir = tempDir()
    const bytes = png(512, 512)
    const content = [{ image: Buffer.from(bytes).toString('base64'), mediaType: 'image/png' }]

    const first = await materializeAttachments({ outputDir: imageDir(dir), content })
    const second = await materializeAttachments({ outputDir: imageDir(dir), content })

    expect(first[0]).toMatch(/^img_[0-9a-f]{20}$/)
    expect(second[0]).toBe(first[0])
    expect(Object.keys(readManifest(dir).images)).toHaveLength(1)
  })

  it('accepts a data URL as well as bare base64', async () => {
    const dir = tempDir()
    const base64 = Buffer.from(png(32, 32)).toString('base64')

    const ids = await materializeAttachments({
      outputDir: imageDir(dir),
      content: [{ image: `data:image/png;base64,${base64}`, mediaType: 'image/png' }],
    })

    expect(ids[0]).toMatch(/^img_/)
  })

  it('skips non-image content instead of failing the run', async () => {
    const dir = tempDir()
    const ids = await materializeAttachments({
      outputDir: imageDir(dir),
      content: [{ image: Buffer.from('not an image').toString('base64') }],
    })

    expect(ids).toEqual([undefined])
    expect(readManifest(dir).images).toEqual({})
  })

  it('skips attachments larger than 20 MB', async () => {
    const dir = tempDir()
    const big = Buffer.alloc(MAX_BYTES + 1)
    big.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

    const ids = await materializeAttachments({
      outputDir: imageDir(dir),
      content: [{ image: big.toString('base64') }],
    })

    expect(ids).toEqual([undefined])
  })

  it('records attachments without consuming the per-run generation cap', async () => {
    const dir = tempDir()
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
          },
        },
        defaultModel: 'test/gpt-image-2.6',
      }),
    )
    process.env.ANYBUFF_PROVIDER_CONFIG = configPath
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ data: [{ b64_json: Buffer.from(png(64, 64)).toString('base64') }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as unknown as typeof fetch

    try {
      const ids = await materializeAttachments({
        outputDir: imageDir(dir),
        content: [{ image: Buffer.from(png(256, 256)).toString('base64') }],
      })
      expect(ids[0]).toMatch(/^img_/)
      expect(readManifest(dir).images[ids[0]!]?.source).toBe('attachment')

      const deps = await createImageGeneration({
        option: {
          model: 'test/gpt-image-2.6',
          outputDir: imageDir(dir),
          maxPerRun: 1,
        },
        apiKeyOverrides: { test: 'test-key' },
        canViewImages: false,
        allowProjectPaths: false,
        cwd: dir,
      })
      // The attachment did not spend the single generation slot.
      const generated = await deps!.createImage({
        prompt: 'one',
        aspectRatio: '1:1',
        signal: new AbortController().signal,
      })
      expect(generated.imageId).toMatch(/^img_/)
      await expect(
        deps!.createImage({
          prompt: 'two',
          aspectRatio: '1:1',
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow(/reached the image limit/)
    } finally {
      delete process.env.ANYBUFF_PROVIDER_CONFIG
    }
  })
})
