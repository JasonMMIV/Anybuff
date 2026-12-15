import { describe, expect, it } from 'bun:test'

import { resolveImageProfile, resolveImageSize } from '../image-sizes'

const provider = (baseURL: string) =>
  ({
    id: 'p',
    label: 'p',
    type: 'openai-compatible' as const,
    baseURL,
    apiKeyEnv: 'P_KEY',
    models: ['m'],
  }) as any

describe('resolveImageProfile', () => {
  it('matches OpenAI and xAI by host, not provider.type', () => {
    expect(resolveImageProfile({ provider: provider('https://api.openai.com/v1'), model: 'm' }).id).toBe('openai')
    expect(resolveImageProfile({ provider: provider('https://api.x.ai/v1'), model: 'm' }).id).toBe('xai')
    expect(resolveImageProfile({ provider: provider('https://openrouter.ai/api/v1'), model: 'm' }).id).toBe('generic')
  })

  it('honors a declared edit protocol and ratios', () => {
    const profile = resolveImageProfile({
      provider: provider('https://gateway.example/v1'),
      model: 'm',
      capabilities: {
        image: {
          supportsEdit: true,
          editMode: 'openai-multipart',
          aspectRatios: ['1:1', '16:9'],
        },
      } as any,
    })
    expect(profile.editMode).toBe('openai-multipart')
    expect(profile.allowedRatios).toEqual(['1:1', '16:9'])
  })

  it('lets a generic gateway opt into OpenAI multipart edits', () => {
    const profile = resolveImageProfile({
      provider: provider('https://gateway.example/v1'),
      model: 'm',
      capabilities: { image: { supportsEdit: true } } as any,
    })
    expect(profile.id).toBe('generic')
    expect(profile.editMode).toBe('openai-multipart')
  })
})

describe('resolveImageSize', () => {
  it('maps OpenAI generation ratios to WxH', () => {
    expect(
      resolveImageSize({
        profile: { id: 'openai', generateMode: 'openai-json', editMode: 'openai-multipart', allowedRatios: ['1:1', '16:9'] },
        aspectRatio: '16:9',
      }),
    ).toMatchObject({ size: '1392x752', width: 1392, height: 752 })
  })

  it('keeps a project image’s own dimensions for OpenAI edits', () => {
    expect(
      resolveImageSize({
        profile: { id: 'openai', generateMode: 'openai-json', editMode: 'openai-multipart', allowedRatios: ['1:1'] },
        source: { width: 1000, height: 300 },
      }),
    ).toMatchObject({ size: '1000x300', width: 1000, height: 300 })
  })

  it('uses a declared size that matches the requested ratio', () => {
    expect(
      resolveImageSize({
        profile: {
          id: 'openai',
          generateMode: 'openai-json',
          editMode: 'openai-multipart',
          allowedRatios: ['1:1', '16:9'],
          allowedSizes: ['1536x864', '1024x1024'],
        },
        aspectRatio: '16:9',
      }),
    ).toMatchObject({ size: '1536x864', width: 1536, height: 864 })
  })

  it('fails loud instead of silently changing the ratio', () => {
    expect(() =>
      resolveImageSize({
        profile: {
          id: 'openai',
          generateMode: 'openai-json',
          editMode: 'openai-multipart',
          allowedRatios: ['1:1', '16:9'],
          allowedSizes: ['1024x1024'],
        },
        aspectRatio: '16:9',
      }),
    ).toThrow(/Unsupported aspect ratio/)
  })

  it('maps arbitrary project dimensions to the nearest xAI ratio', () => {
    expect(
      resolveImageSize({
        profile: { id: 'xai', generateMode: 'xai-json', editMode: 'xai-json', allowedRatios: ['1:1', '16:9', '21:9'] },
        source: { width: 1000, height: 300 },
      }),
    ).toMatchObject({ aspectRatio: '21:9' })
  })
})
