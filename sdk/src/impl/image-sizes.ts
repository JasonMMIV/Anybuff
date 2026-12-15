import { imageProfileHintForBaseURL } from '@codebuff/common/util/image-models'

import type { ModelCapabilities, ProviderConfig } from '../provider-config'

/** Upstream freebuff's nine ratios, each roughly one megapixel. */
export const IMAGE_RATIO_SIZES = {
  '1:1': { width: 1024, height: 1024 },
  '16:9': { width: 1392, height: 752 },
  '9:16': { width: 752, height: 1392 },
  '4:3': { width: 1184, height: 880 },
  '3:4': { width: 880, height: 1184 },
  '3:2': { width: 1248, height: 832 },
  '2:3': { width: 832, height: 1248 },
  '21:9': { width: 1568, height: 672 },
  '9:21': { width: 672, height: 1568 },
} as const

export type ImageAspectRatio = keyof typeof IMAGE_RATIO_SIZES

export const IMAGE_ASPECT_RATIOS = Object.keys(IMAGE_RATIO_SIZES) as ImageAspectRatio[]

export type ImageProfileId = 'openai' | 'xai' | 'generic'

/** A declared size list cannot satisfy the requested ratio. Fail loud. */
export class ImageSizeError extends Error {
  readonly code = 'size-unsupported'

  constructor(
    message: string,
    readonly allowedSizes: readonly string[],
  ) {
    super(message)
    this.name = 'ImageSizeError'
  }
}

export type ImageProfile = {
  id: ImageProfileId
  generateMode: 'openai-json' | 'xai-json' | 'generic-json'
  editMode: 'openai-multipart' | 'xai-json' | 'unsupported'
  allowedRatios: readonly ImageAspectRatio[]
  allowedSizes?: readonly string[]
  resolution?: '1k' | '2k'
  verifiedAt?: string
}

function declaredRatios(
  image: NonNullable<ModelCapabilities['image']> | undefined,
): ImageAspectRatio[] | undefined {
  const declared = image?.aspectRatios?.filter(
    (value): value is ImageAspectRatio => value in IMAGE_RATIO_SIZES,
  )
  return declared?.length ? declared : undefined
}

/**
 * Profile selection is host-based, not `provider.type`-based: OpenRouter is
 * openai-compatible for chat and not for images. A user declaration always
 * wins over the host heuristic.
 */
export function resolveImageProfile(params: {
  provider: ProviderConfig
  model: string
  capabilities?: ModelCapabilities
}): ImageProfile {
  const { provider, capabilities } = params
  const image = capabilities?.image
  // Shared with the Settings picker so host classification cannot drift.
  const hint = imageProfileHintForBaseURL(provider.baseURL)
  const isOpenAI = hint === 'openai'
  const isXai = hint === 'xai'

  const base: ImageProfile = isOpenAI
    ? {
        id: 'openai',
        generateMode: 'openai-json',
        editMode: 'openai-multipart',
        allowedRatios: IMAGE_ASPECT_RATIOS,
        allowedSizes: image?.sizes,
        verifiedAt: '2026-12-14',
      }
    : isXai
      ? {
          id: 'xai',
          generateMode: 'xai-json',
          editMode: 'xai-json',
          allowedRatios: IMAGE_ASPECT_RATIOS,
          resolution: image?.resolution ?? '1k',
          verifiedAt: '2026-12-14',
        }
      : {
          id: 'generic',
          generateMode: 'generic-json',
          editMode: 'unsupported',
          allowedRatios: IMAGE_ASPECT_RATIOS,
          allowedSizes: image?.sizes,
        }

  // Explicit declarations may narrow the ratio menu and enable/override edits.
  const ratios = declaredRatios(image) ?? base.allowedRatios
  const editMode =
    image?.supportsEdit === false
      ? 'unsupported'
      : image?.editMode ??
        (image?.supportsEdit === true && base.id === 'generic'
          ? 'openai-multipart'
          : base.editMode)

  return {
    ...base,
    allowedRatios: ratios,
    editMode,
    ...(image?.sizes ? { allowedSizes: image.sizes } : {}),
    ...(image?.resolution ? { resolution: image.resolution } : {}),
  }
}

export type ResolvedImageSize = {
  /** OpenAI/generic `size` (`WIDTHxHEIGHT`). */
  size?: string
  /** xAI `aspect_ratio`. */
  aspectRatio?: ImageAspectRatio
  width: number
  height: number
}

function ratioNumber(ratio: string): number | undefined {
  const [w, h] = ratio.split(':').map(Number)
  if (!w || !h) return undefined
  return w / h
}

/** Closest supported ratio by absolute log-ratio distance. */
export function nearestAspectRatio(
  width: number,
  height: number,
  allowed: readonly ImageAspectRatio[],
): ImageAspectRatio {
  const target = width / height
  let best = allowed[0] ?? '1:1'
  let bestDistance = Infinity
  for (const ratio of allowed) {
    const value = ratioNumber(ratio)
    if (value === undefined) continue
    const distance = Math.abs(Math.log(value / target))
    if (distance < bestDistance) {
      best = ratio
      bestDistance = distance
    }
  }
  return best
}

export function resolveImageSize(params: {
  profile: ImageProfile
  aspectRatio?: string
  source?: { width: number; height: number }
}): ResolvedImageSize {
  const { profile, source } = params
  const requested =
    params.aspectRatio && params.aspectRatio in IMAGE_RATIO_SIZES
      ? (params.aspectRatio as ImageAspectRatio)
      : undefined

  if (profile.id === 'xai') {
    const ratio =
      requested ??
      (source
        ? nearestAspectRatio(source.width, source.height, profile.allowedRatios)
        : '1:1')
    const size = IMAGE_RATIO_SIZES[ratio]
    return { aspectRatio: ratio, width: size.width, height: size.height }
  }

  // OpenAI edits accept an arbitrary `WIDTHxHEIGHT`; a project image should
  // keep its own dimensions rather than being silently squared — unless the
  // user declared the sizes this gateway accepts.
  if (
    source &&
    profile.editMode === 'openai-multipart' &&
    !profile.allowedSizes?.length
  ) {
    return {
      size: `${source.width}x${source.height}`,
      width: source.width,
      height: source.height,
    }
  }

  const ratio =
    requested ??
    (source
      ? nearestAspectRatio(source.width, source.height, profile.allowedRatios)
      : '1:1')
  const ratioValue = ratioNumber(ratio)

  // A declared size list is the gateway contract: never send a size outside it,
  // and never silently hand back a different aspect ratio than the one that was
  // requested. Compare each candidate against the REQUESTED ratio (not against
  // the roughly-one-megapixel table entry, whose ratio can differ by >2%: 16:9
  // in the table is 1392x752, while an exact declared 1536x864 must still
  // match). No candidate within 2% => fail loud with the accepted list.
  if (ratioValue && profile.allowedSizes?.length) {
    let best: string | undefined
    let bestDistance = Infinity
    for (const value of profile.allowedSizes) {
      const [w, h] = value.split('x').map(Number)
      if (!w || !h) continue
      const distance = Math.abs(Math.log(w / h / ratioValue))
      if (distance < bestDistance) {
        best = value
        bestDistance = distance
      }
    }
    if (best && bestDistance <= Math.log(1.02)) {
      const [width, height] = best.split('x').map(Number) as [number, number]
      return { size: best, width, height }
    }
    throw new ImageSizeError(
      `Unsupported aspect ratio '${ratio}' for the declared sizes (${profile.allowedSizes.join(', ')}).`,
      profile.allowedSizes,
    )
  }

  const size = IMAGE_RATIO_SIZES[ratio]
  return { size: `${size.width}x${size.height}`, width: size.width, height: size.height }
}

/** Body keys the profile owns; user `modelCapabilities.image.params` may not override them. */
const RESERVED_IMAGE_BODY_KEYS = new Set([
  'model',
  'prompt',
  'n',
  'size',
  'response_format',
  'aspect_ratio',
  'image',
  'images',
])

export function mergeImageParams(
  params: Record<string, string | number | boolean> | undefined,
): Record<string, string | number | boolean> {
  if (!params) return {}
  return Object.fromEntries(
    Object.entries(params).filter(([key]) => !RESERVED_IMAGE_BODY_KEYS.has(key)),
  )
}
