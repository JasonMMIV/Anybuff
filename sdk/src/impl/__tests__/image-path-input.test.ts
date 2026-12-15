import { afterAll, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { createImageGeneration } from '../image-generation'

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
  const dir = mkdtempSync(join(tmpdir(), 'anybuff-image-path-'))
  dirs.push(dir)
  return dir
}

function writeConfig(dir: string): void {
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
}

function writeAsset(dir: string, relativePath: string, bytes: Uint8Array): string {
  const target = join(dir, relativePath)
  mkdirSync(join(target, '..'), { recursive: true })
  writeFileSync(target, bytes)
  return target
}

async function makeDeps(dir: string) {
  const deps = await createImageGeneration({
    option: {
      model: 'test/gpt-image-2.6',
      outputDir: join(dir, 'images'),
      maxPerRun: 10,
    },
    apiKeyOverrides: { test: 'test-key' },
    canViewImages: true,
    allowProjectPaths: true,
    cwd: dir,
  })
  expect(deps).toBeDefined()
  return deps!
}

beforeEach(() => {
  process.env.ANYBUFF_PROVIDER_CONFIG = ''
  // Any test that reaches the provider is a bug: a rejected path must never be
  // uploaded. Fail loudly instead of returning a fake image.
  globalThis.fetch = (async () => {
    throw new Error('provider must not be called for a rejected image_path')
  }) as unknown as typeof fetch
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

describe('generate_image image_path confinement', () => {
  it('rejects .. escapes', async () => {
    const dir = tempDir()
    writeConfig(dir)
    const deps = await makeDeps(dir)

    await expect(
      deps.editImage({
        prompt: 'x',
        sourcePath: '../outside.png',
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/inside the project/)
  })

  it('rejects an absolute path outside the project', async () => {
    const dir = tempDir()
    writeConfig(dir)
    const outside = tempDir()
    writeAsset(outside, 'secret.png', png(64, 64))
    const deps = await makeDeps(dir)

    await expect(
      deps.editImage({
        prompt: 'x',
        sourcePath: join(outside, 'secret.png'),
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/inside the project/)
  })

  it('rejects a directory', async () => {
    const dir = tempDir()
    writeConfig(dir)
    mkdirSync(join(dir, 'assets'), { recursive: true })
    const deps = await makeDeps(dir)

    await expect(
      deps.editImage({
        prompt: 'x',
        sourcePath: 'assets',
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/regular file/)
  })

  it('rejects SVG and PDF content by magic byte, not by extension', async () => {
    const dir = tempDir()
    writeConfig(dir)
    writeAsset(dir, 'assets/logo.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))
    writeAsset(dir, 'assets/doc.pdf', Buffer.from('%PDF-1.7\n%not an image'))
    const deps = await makeDeps(dir)

    await expect(
      deps.editImage({
        prompt: 'x',
        sourcePath: 'assets/logo.svg',
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/not a PNG, JPEG or WebP/)
    await expect(
      deps.editImage({
        prompt: 'x',
        sourcePath: 'assets/doc.pdf',
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/not a PNG, JPEG or WebP/)
  })

  it('rejects images larger than 20 MB', async () => {
    const dir = tempDir()
    writeConfig(dir)
    const big = Buffer.alloc(MAX_BYTES + 1)
    big.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    writeAsset(dir, 'assets/huge.png', big)
    const deps = await makeDeps(dir)

    await expect(
      deps.editImage({
        prompt: 'x',
        sourcePath: 'assets/huge.png',
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/larger than 20 MB/)
  })

  // Windows without developer mode cannot create symlinks; skipping is
  // explicit so the gap is visible in the test output (POSIX CI covers it).
  it.skipIf(process.platform === 'win32')(
    'rejects a symlink that escapes the project',
    async () => {
    const dir = tempDir()
    writeConfig(dir)
    const outside = tempDir()
    const secret = writeAsset(outside, 'secret.png', png(64, 64))
    mkdirSync(join(dir, 'assets'), { recursive: true })
    symlinkSync(secret, join(dir, 'assets', 'link.png'), 'file')
    const deps = await makeDeps(dir)

    await expect(
      deps.editImage({
        prompt: 'x',
        sourcePath: 'assets/link.png',
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/inside the project/)
    },
  )

  it('reads a project image, never overwrites it, and records sourcePath', async () => {
    const dir = tempDir()
    writeConfig(dir)
    const original = png(640, 480)
    writeAsset(dir, 'assets/logo.png', original)
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          data: [{ b64_json: Buffer.from(png(640, 480)).toString('base64') }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as unknown as typeof fetch
    const deps = await makeDeps(dir)

    const image = await deps.editImage({
      prompt: 'make the background white',
      sourcePath: 'assets/logo.png',
      signal: new AbortController().signal,
    })

    expect(image.sourcePath?.replace(/\\/g, '/')).toContain('assets/logo.png')
    // The project file is untouched: editing always writes a new asset.
    expect(
      Buffer.from(readFileSync(join(dir, 'assets', 'logo.png'))).equals(
        Buffer.from(original),
      ),
    ).toBe(true)
    expect(image.path.startsWith(join(dir, 'images'))).toBe(true)
  })
})
