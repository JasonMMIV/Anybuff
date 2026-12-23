/**
 * ADR-43 host settings contract:
 * - an explicit None clears the image model;
 * - an invalid/stale route is rejected on save but a previously saved stale
 *   route is preserved (Theme saves must never silently drop it);
 * - the run seam ignores a stale route and strips the tools instead.
 */
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { installHostEnv } from '../env'
import { noEncryptionSecrets } from './helpers'
import {
  getAppSettings,
  getImageGenerationConfig,
  loadSettings,
  saveSettings,
  setImageSettings,
  updateProviders,
  type ProviderConfig,
} from '../settings/settings'

function pinEnv(): string {
  const dataDir = mkdtempSync(join(tmpdir(), 'host-image-settings-'))
  installHostEnv({
    paths: { dataDir, appDataDir: dataDir, homeDir: dataDir },
    secrets: noEncryptionSecrets(),
    keyOverrides: {},
  })
  return dataDir
}

function provider(): ProviderConfig {
  return {
    id: 'p',
    label: 'P',
    type: 'openai-compatible',
    baseURL: 'https://api.openai.com/v1',
    apiKeyEnv: 'P_API_KEY',
    models: ['gpt-image-2.6', 'gpt-5.5'],
  }
}

describe('image settings', () => {
  test('saves a route and clamps the per-run cap', () => {
    const dataDir = pinEnv()
    try {
      updateProviders([provider()], 'p/gpt-5.5', 'default', 'balanced')
      expect(setImageSettings({ model: 'p/gpt-image-2.6', maxPerRun: 99 })).toEqual({})

      const settings = loadSettings()
      expect(settings.imageModel).toBe('p/gpt-image-2.6')
      expect(settings.imageMaxPerRun).toBe(10)
      expect(getImageGenerationConfig()).toMatchObject({
        model: 'p/gpt-image-2.6',
        maxPerRun: 10,
      })
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('rejects a model outside the provider list without clearing the old route', () => {
    const dataDir = pinEnv()
    try {
      updateProviders([provider()], 'p/gpt-5.5', 'default', 'balanced')
      setImageSettings({ model: 'p/gpt-image-2.6' })
      const result = setImageSettings({ model: 'p/not-a-model' })
      expect(result.error).toContain('not in the provider')
      expect(loadSettings().imageModel).toBe('p/gpt-image-2.6')
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('an explicit None clears the model', () => {
    const dataDir = pinEnv()
    try {
      updateProviders([provider()], 'p/gpt-5.5', 'default', 'balanced')
      setImageSettings({ model: 'p/gpt-image-2.6' })
      setImageSettings({ model: null })
      expect(loadSettings().imageModel).toBeUndefined()
      expect(getImageGenerationConfig()).toBeUndefined()
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('a chat-only route is ignored by the run seam and rejected as a new pick', () => {
    const dataDir = pinEnv()
    try {
      updateProviders([provider()], 'p/gpt-5.5', 'default', 'balanced')
      const s = loadSettings()
      s.imageModel = 'p/gpt-5.5'
      saveSettings(s)

      // A persisted stale chat route is preserved (a Theme save must not clear
      // it) but must not keep generate_image/view_image mounted.
      expect(getImageGenerationConfig()).toBeUndefined()
      expect(setImageSettings({ model: 'p/gpt-5.5' })).toEqual({})
      expect(loadSettings().imageModel).toBe('p/gpt-5.5')

      // Selecting it fresh after None is refused by the shared classifier.
      setImageSettings({ model: null })
      const result = setImageSettings({ model: 'p/gpt-5.5' })
      expect(result.error).toContain('not an image-generation model')
      expect(loadSettings().imageModel).toBeUndefined()
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('a stale saved route is preserved but ignored by the run seam', () => {
    const dataDir = pinEnv()
    try {
      updateProviders([provider()], 'p/gpt-5.5', 'default', 'balanced')
      setImageSettings({ model: 'p/gpt-image-2.6' })
      const settings = loadSettings()
      settings.providers = settings.providers.map((p) => ({
        ...p,
        models: p.models.filter((model) => model !== 'gpt-image-2.6'),
      }))
      saveSettings(settings)

      expect(loadSettings().imageModel).toBe('p/gpt-image-2.6')
      expect(getImageGenerationConfig()).toBeUndefined()
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('the main activeModel can never be an image-generation model', () => {
    const dataDir = pinEnv()
    try {
      updateProviders([provider()], 'p/gpt-5.5', 'default', 'balanced')
      updateProviders([provider()], 'p/gpt-image-2.6', 'default', 'balanced')
      expect(loadSettings().activeModel).toBe('p/gpt-5.5')

      // A dead previous route is not a valid fallback — use the first chat model.
      updateProviders([provider()], 'ghost/model', 'default', 'balanced')
      updateProviders([provider()], 'p/gpt-image-2.6', 'default', 'balanced')
      expect(loadSettings().activeModel).toBe('p/gpt-5.5')

      // A persisted stale image route self-heals on read (pre-fix settings file).
      const s = loadSettings()
      s.activeModel = 'p/gpt-image-2.6'
      saveSettings(s)
      expect(getAppSettings().activeModel).toBe('p/gpt-5.5')
      expect(loadSettings().activeModel).toBe('p/gpt-5.5')
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})
