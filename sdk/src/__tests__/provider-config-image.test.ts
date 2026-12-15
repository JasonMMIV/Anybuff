import { afterAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import {
  clearProviderConfigCacheForTest,
  loadProviderConfigSync,
} from '../provider-config'

const dirs: string[] = []

function configFile(content: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'anybuff-image-config-'))
  dirs.push(dir)
  const file = join(dir, 'anybuff.json')
  writeFileSync(file, JSON.stringify(content))
  return file
}

afterAll(() => {
  clearProviderConfigCacheForTest()
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

describe('provider config image fields', () => {
  it('loads imageModel and imageMaxPerRun from anybuff.json', () => {
    const file = configFile({
      providers: {
        p: {
          type: 'openai-compatible',
          baseURL: 'https://api.openai.com/v1',
          apiKeyEnv: 'P_KEY',
          models: ['gpt-image-2.6'],
        },
      },
      defaultModel: 'p/gpt-image-2.6',
      imageModel: 'p/gpt-image-2.6',
      imageMaxPerRun: 7,
    })
    clearProviderConfigCacheForTest()
    const loaded = loadProviderConfigSync({
      env: { ANYBUFF_PROVIDER_CONFIG: file } as NodeJS.ProcessEnv,
    })
    expect(loaded.config.imageModel).toBe('p/gpt-image-2.6')
    expect(loaded.config.imageMaxPerRun).toBe(7)
  })

  it('merges image fields across fragments', () => {
    const base = configFile({
      providers: {
        p: {
          type: 'openai-compatible',
          baseURL: 'https://api.openai.com/v1',
          apiKeyEnv: 'P_KEY',
          models: ['gpt-image-2.6'],
        },
      },
      imageModel: 'p/gpt-image-2.6',
    })
    const top = configFile({
      include: [base],
      defaultModel: 'p/gpt-image-2.6',
      imageMaxPerRun: 3,
    })
    clearProviderConfigCacheForTest()
    const loaded = loadProviderConfigSync({
      env: { ANYBUFF_PROVIDER_CONFIG: top } as NodeJS.ProcessEnv,
    })
    expect(loaded.config.imageModel).toBe('p/gpt-image-2.6')
    expect(loaded.config.imageMaxPerRun).toBe(3)
  })
})
