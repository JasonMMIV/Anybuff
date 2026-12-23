/**
 * Image-generation model classification.
 *
 * The models.dev catalog is intentionally chat-only (image-only models are
 * projected out), so callers cannot ask it. An explicit
 * `modelCapabilities.image` declaration always wins; otherwise we recognize
 * the common image-generation families/names. A custom model with an
 * unrecognized name remains selectable by declaring `modelCapabilities.image`.
 *
 * Kept in common so the Desktop Settings picker and the host run seam use the
 * exact same rule — otherwise the UI can offer a model the host refuses (or
 * the host can keep a stale chat model mounted as an image model).
 */
const IMAGE_NAME_TOKEN = /(^|[-_/. ])image([-_/. ]|$)/i

const IMAGE_FAMILY_PATTERNS: readonly RegExp[] = [
  // OpenAI / xAI / Google
  /\bgpt-image\b/i,
  /\bdall-e\b/i,
  /\bgrok-imagine\b/i,
  /\bimagen\b/i,
  /\bnano-banana\b/i,
  // Open-weight image families
  /\bflux\b/i,
  /\bseedream\b/i,
  /\bseededit\b/i,
  /\bqwen-image\b/i,
  /\bwanx(?=[0-9.-]|$)/i,
  /\bwan[0-9.]*-(?:t2i|i2i)\b/i,
  /\bstable-diffusion\b/i,
  /\bsdxl\b/i,
  /\bsd[-_. ]?3(?:[.\d]+)?\b/i,
  /\brecraft\b/i,
  /\bideogram\b/i,
  /\bmidjourney\b/i,
  /\bcogview\b/i,
  /\bkolors\b/i,
  /\bplayground-v2\b/i,
  /\bpixart\b/i,
  /\bkandinsky\b/i,
  /\bjanus(?:-pro)?(?:[-_/.]|$)/i,
  /\bphoton\b/i,
  /\bnova-canvas\b/i,
]

export function isImageGenerationModel(
  model: string,
  declared = false,
): boolean {
  if (declared) return true
  const id = model.trim()
  if (!id) return false
  return IMAGE_NAME_TOKEN.test(id) || IMAGE_FAMILY_PATTERNS.some((re) => re.test(id))
}

/** A provider/model pair that may use the image tools in Settings. */
export function isImageModelCandidate(
  provider: {
    type: string
    modelCapabilities?: Record<string, { image?: unknown }>
  },
  model: string,
): boolean {
  const declared = Boolean(provider.modelCapabilities?.[model]?.image)
  // provider.type is not an image capability signal (OpenRouter is a
  // counter-example); a non-OpenAI provider only appears when the user
  // explicitly declares modelCapabilities.image for that model.
  if (provider.type !== 'openai-compatible' && !declared) return false
  return isImageGenerationModel(model, declared)
}

/**
 * A provider/model pair that may serve as the main (chat/agent) model.
 *
 * Image-generation models are a separate role (the Settings `imageModel`
 * route), so they are kept out of the composer's model selector and every
 * other chat-model picker. The name-family test applies across provider
 * types — a model named `gpt-image-*` / `*-image-*` is an image-generation
 * model wherever it is served — and an explicit `modelCapabilities.image`
 * declaration always opts the pair out of main-model use.
 */
export function isChatModelCandidate(
  provider: {
    modelCapabilities?: Record<string, { image?: unknown }>
  },
  model: string,
): boolean {
  const declared = Boolean(provider.modelCapabilities?.[model]?.image)
  return !isImageGenerationModel(model, declared)
}

export type ImageProfileHint = 'openai' | 'xai' | 'other'

/**
 * Host-level image-profile hint, shared by the SDK profile resolver and the
 * Settings picker so the two cannot drift (OpenAI vs xAI vs a generic
 * gateway). Azure deliberately stays `other`: it shares the request shape but
 * needs a deployment path, `api-key` auth and `api-version`.
 */
export function imageProfileHintForBaseURL(baseURL: string): ImageProfileHint {
  let host: string
  try {
    host = new URL(baseURL).hostname.toLowerCase()
  } catch {
    return 'other'
  }
  if (host === 'api.openai.com' || host.endsWith('.openai.com')) return 'openai'
  if (host === 'api.x.ai' || host.endsWith('.x.ai')) return 'xai'
  return 'other'
}

/** Split `${providerId}/${modelId}` at the first slash only. */
export function parseImageModelRoute(route: string): {
  providerId: string
  modelId: string
} {
  const separator = route.indexOf('/')
  if (separator <= 0) return { providerId: '', modelId: '' }
  return {
    providerId: route.slice(0, separator),
    modelId: route.slice(separator + 1),
  }
}
