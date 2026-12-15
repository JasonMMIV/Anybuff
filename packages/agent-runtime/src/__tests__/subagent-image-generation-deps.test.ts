import { describe, expect, it } from 'bun:test'

import { extractSubagentContextParams } from '../tools/handlers/tool/spawn-agent-utils'

import type { ImageGenerationDeps } from '@codebuff/common/types/contracts/agent-runtime'

const imageGeneration = {
  model: 'test/gpt-image-2.6',
  maxPerRun: 4,
  maxAttempts: 8,
  canViewImages: true,
  allowProjectPaths: true,
  createImage: async () => {
    throw new Error('unused')
  },
  editImage: async () => {
    throw new Error('unused')
  },
  viewImage: async () => {
    throw new Error('unused')
  },
  listImages: async () => ({ images: [], total: 0 }),
} as unknown as ImageGenerationDeps

describe('extractSubagentContextParams (ADR-43)', () => {
  it('forwards the root image closure so cap/manifest/vision gate are shared', () => {
    const out = extractSubagentContextParams({
      imageGeneration,
    } as never)

    expect(out.imageGeneration).toBe(imageGeneration)
  })

  it('omits the closure when the root has no image model', () => {
    const out = extractSubagentContextParams({} as never)

    expect(out.imageGeneration).toBeUndefined()
  })
})
