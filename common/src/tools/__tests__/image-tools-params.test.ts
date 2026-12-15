import { describe, expect, it } from 'bun:test'

import { generateImageParams } from '../params/tool/generate-image'
import { viewImageParams } from '../params/tool/view-image'

const imageId = `img_${'a'.repeat(20)}`

describe('generate_image schema', () => {
  it('accepts generation, image_ids edit and image_path edit', () => {
    expect(generateImageParams.inputSchema.safeParse({ prompt: 'a cabin' }).success).toBe(true)
    expect(
      generateImageParams.inputSchema.safeParse({
        prompt: 'make it dusk',
        image_ids: [imageId],
      }).success,
    ).toBe(true)
    expect(
      generateImageParams.inputSchema.safeParse({
        prompt: 'make it dusk',
        image_path: 'assets/logo.png',
      }).success,
    ).toBe(true)
  })

  it('rejects malformed ids and more than four references', () => {
    expect(
      generateImageParams.inputSchema.safeParse({
        prompt: 'x',
        image_ids: ['not-an-id'],
      }).success,
    ).toBe(false)
    expect(
      generateImageParams.inputSchema.safeParse({
        prompt: 'x',
        image_ids: Array.from({ length: 5 }, () => imageId),
      }).success,
    ).toBe(false)
  })

  it('keeps image_url visible so the handler can reject it explicitly', () => {
    const parsed = generateImageParams.inputSchema.safeParse({
      prompt: 'x',
      image_url: 'https://example.com/a.png',
    })
    expect(parsed.success).toBe(true)
    expect(parsed.success && parsed.data.image_url).toBe('https://example.com/a.png')
  })
})

describe('view_image schema', () => {
  it('accepts an id, a path, or neither (list)', () => {
    expect(viewImageParams.inputSchema.safeParse({ image_id: imageId }).success).toBe(true)
    expect(viewImageParams.inputSchema.safeParse({ image_path: 'assets/logo.png' }).success).toBe(true)
    expect(viewImageParams.inputSchema.safeParse({}).success).toBe(true)
    expect(viewImageParams.inputSchema.safeParse({ offset: 50 }).success).toBe(true)
  })

  it('rejects a malformed id', () => {
    expect(viewImageParams.inputSchema.safeParse({ image_id: 'nope' }).success).toBe(false)
  })
})
