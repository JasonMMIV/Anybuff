import { describe, expect, test } from 'bun:test'

import {
  isImageGenerationModel,
  isImageModelCandidate,
  parseImageModelRoute,
} from '../src/renderer/src/utils/image-models'

describe('isImageGenerationModel', () => {
  test.each([
    'gpt-image-2.6',
    'gpt-image-2.6-sunburst',
    'dall-e-3',
    'grok-imagine-image-2.0',
    'grok-2-image-1212',
    'imagen-4.0-generate-001',
    'gemini-3-pro-image-preview',
    'gemini-2.5-flash-image',
    'flux-1.1-pro',
    'black-forest-labs/flux-schnell',
    'seedream-4.0',
    'qwen-image-plus',
    'wanx2.1-t2i-turbo',
    'wan2.2-t2i-flash',
    'stable-diffusion-3.5-large',
    'sdxl-turbo',
    'sd3.5-large',
    'sd-3.5-large',
    'recraft-v3',
    'ideogram-v3',
    'midjourney-v6',
    'cogview-4',
    'kolors',
    'nano-banana',
    'playground-v2.5',
    'luma-photon',
    'amazon.nova-canvas-v1',
  ])('accepts image model %s', (model) => {
    expect(isImageGenerationModel(model)).toBe(true)
  })

  test.each([
    'gpt-5.5',
    'gpt-5.4-mini',
    'gpt-4o',
    'claude-sonnet-4-5',
    'claude-opus-4-5',
    'llama-3.3-70b',
    'qwen-vl-max',
    'qwen3-max',
    'text-embedding-3-large',
    'whisper-1',
    'deepseek-v3',
    'grok-4',
    'gemini-2.5-flash',
    'gemini-2.5-pro',
    'wanxlm',
  ])('rejects chat/embedding model %s', (model) => {
    expect(isImageGenerationModel(model)).toBe(false)
  })

  test('a declaration wins for a custom name', () => {
    expect(isImageGenerationModel('my-custom-model', true)).toBe(true)
    expect(isImageGenerationModel('my-custom-model')).toBe(false)
  })

  test('ignores blank model ids', () => {
    expect(isImageGenerationModel('')).toBe(false)
    expect(isImageGenerationModel('   ')).toBe(false)
  })
})

describe('isImageModelCandidate', () => {
  test('OpenAI-compatible image models are candidates only when image-named', () => {
    expect(isImageModelCandidate({ type: 'openai-compatible' }, 'gpt-image-2.6')).toBe(true)
    expect(isImageModelCandidate({ type: 'openai-compatible' }, 'gpt-5.5')).toBe(false)
    expect(isImageModelCandidate({ type: 'openai-compatible' }, 'gemini-2.5-flash-image')).toBe(true)
  })

  test('non-OpenAI providers need an explicit declaration', () => {
    expect(isImageModelCandidate({ type: 'anthropic-compatible' }, 'gpt-image-2.6')).toBe(false)
    expect(
      isImageModelCandidate(
        {
          type: 'anthropic-compatible',
          modelCapabilities: { 'my-custom-model': { image: {} } },
        },
        'my-custom-model',
      ),
    ).toBe(true)
  })
})

describe('parseImageModelRoute', () => {
  test('keeps model ids containing slashes intact', () => {
    expect(parseImageModelRoute('openrouter/google/gemini-3-pro-image-preview')).toEqual({
      providerId: 'openrouter',
      modelId: 'google/gemini-3-pro-image-preview',
    })
  })

  test('rejects malformed routes', () => {
    expect(parseImageModelRoute('')).toEqual({ providerId: '', modelId: '' })
    expect(parseImageModelRoute('gpt-image-2.6')).toEqual({ providerId: '', modelId: '' })
    expect(parseImageModelRoute('/model')).toEqual({ providerId: '', modelId: '' })
  })
})
