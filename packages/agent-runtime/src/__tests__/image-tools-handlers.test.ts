import { describe, expect, test } from 'bun:test'

import { handleGenerateImage } from '../tools/handlers/tool/generate-image'
import { handleViewImage } from '../tools/handlers/tool/view-image'
import { extractSubagentContextParams } from '../tools/handlers/tool/spawn-agent-utils'

function baseParams(overrides: Record<string, unknown>) {
  return {
    previousToolCallFinished: Promise.resolve(),
    signal: new AbortController().signal,
    ...overrides,
  } as any
}

function deps(overrides: Record<string, unknown> = {}) {
  return {
    model: 'p/gpt-image-2.6',
    maxPerRun: 4,
    maxAttempts: 8,
    canViewImages: true,
    allowProjectPaths: true,
    createImage: async () => ({
      imageId: 'img_aaaaaaaaaaaaaaaaaaaa',
      path: '/data/img_aaaaaaaaaaaaaaaaaaaa.png',
      mimeType: 'image/png',
      width: 1024,
      height: 1024,
      model: 'p/gpt-image-2.6',
    }),
    editImage: async () => ({
      imageId: 'img_bbbbbbbbbbbbbbbbbbbb',
      path: '/data/img_bbbbbbbbbbbbbbbbbbbb.png',
      mimeType: 'image/png',
      width: 1024,
      height: 768,
      model: 'p/gpt-image-2.6',
      editedFrom: ['img_aaaaaaaaaaaaaaaaaaaa'],
    }),
    viewImage: async () => ({
      path: '/data/img_aaaaaaaaaaaaaaaaaaaa.png',
      data: 'aGVsbG8=',
      mimeType: 'image/png',
      width: 1024,
      height: 1024,
    }),
    listImages: async () => ({
      images: [
        {
          imageId: 'img_aaaaaaaaaaaaaaaaaaaa',
          mimeType: 'image/png',
          width: 1024,
          height: 1024,
          source: 'generated' as const,
          createdAt: 1,
        },
      ],
      total: 1,
    }),
    ...overrides,
  }
}

describe('generate_image handler', () => {
  test('returns a clear error when image tools are not configured', async () => {
    const result = await handleGenerateImage(
      baseParams({
        toolCall: { toolName: 'generate_image', toolCallId: '1', input: { prompt: 'x' } },
      }),
    )
    expect(String((result.output[0] as any).value.errorMessage)).toContain(
      'not configured',
    )
  })

  test('creates, edits and rejects image_url/dual sources', async () => {
    const created = await handleGenerateImage(
      baseParams({
        toolCall: { toolName: 'generate_image', toolCallId: '1', input: { prompt: 'x' } },
        imageGeneration: deps(),
      }),
    )
    expect((created.output[0] as any).value.image_id).toBe('img_aaaaaaaaaaaaaaaaaaaa')

    const edited = await handleGenerateImage(
      baseParams({
        toolCall: {
          toolName: 'generate_image',
          toolCallId: '2',
          input: { prompt: 'y', image_ids: ['img_aaaaaaaaaaaaaaaaaaaa'] },
        },
        imageGeneration: deps(),
      }),
    )
    expect((edited.output[0] as any).value.editedFrom).toEqual([
      'img_aaaaaaaaaaaaaaaaaaaa',
    ])

    const url = await handleGenerateImage(
      baseParams({
        toolCall: {
          toolName: 'generate_image',
          toolCallId: '3',
          input: { prompt: 'z', image_url: 'https://example.com/a.png' },
        },
        imageGeneration: deps(),
      }),
    )
    expect(String((url.output[0] as any).value.errorMessage)).toContain(
      'image_url is not supported',
    )

    const both = await handleGenerateImage(
      baseParams({
        toolCall: {
          toolName: 'generate_image',
          toolCallId: '4',
          input: {
            prompt: 'z',
            image_ids: ['img_aaaaaaaaaaaaaaaaaaaa'],
            image_path: 'a.png',
          },
        },
        imageGeneration: deps(),
      }),
    )
    expect(String((both.output[0] as any).value.errorMessage)).toContain(
      'not both',
    )

    const chatPath = await handleGenerateImage(
      baseParams({
        toolCall: {
          toolName: 'generate_image',
          toolCallId: '5',
          input: { prompt: 'z', image_path: 'a.png' },
        },
        imageGeneration: deps({ allowProjectPaths: false }),
      }),
    )
    expect(String((chatPath.output[0] as any).value.errorMessage)).toContain(
      'Chat mode',
    )
  })
})

describe('subagent image deps', () => {
  test('spawned agents inherit the root image closure (shared cap/manifest)', () => {
    const closure = deps()
    const extracted = extractSubagentContextParams({
      imageGeneration: closure,
    } as any)
    expect(extracted.imageGeneration).toBe(closure)
  })
})

describe('view_image handler', () => {
  test('lists metadata without needing a vision-capable model', async () => {
    const result = await handleViewImage(
      baseParams({
        toolCall: { toolName: 'view_image', toolCallId: '1', input: {} },
        imageGeneration: deps({ canViewImages: false }),
      }),
    )
    expect((result.output[0] as any).value.total).toBe(1)
  })

  test('refuses pixels for non-vision models and emits media when allowed', async () => {
    const denied = await handleViewImage(
      baseParams({
        toolCall: {
          toolName: 'view_image',
          toolCallId: '2',
          input: { image_id: 'img_aaaaaaaaaaaaaaaaaaaa' },
        },
        imageGeneration: deps({ canViewImages: false }),
      }),
    )
    expect(String((denied.output[0] as any).value.errorMessage)).toContain(
      'cannot view images',
    )

    const viewed = await handleViewImage(
      baseParams({
        toolCall: {
          toolName: 'view_image',
          toolCallId: '3',
          input: { image_id: 'img_aaaaaaaaaaaaaaaaaaaa' },
        },
        imageGeneration: deps(),
      }),
    )
    expect((viewed.output[0] as any).value.viewed).toBe(true)
    expect(viewed.output[1]).toMatchObject({ type: 'media', data: 'aGVsbG8=' })
  })
})
