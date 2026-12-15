/**
 * Settings → General image-model picker.
 *
 * The classifier lives in common so the host run seam and the renderer cannot
 * drift apart. See `@codebuff/common/util/image-models`.
 */
export {
  imageProfileHintForBaseURL,
  isImageGenerationModel,
  isImageModelCandidate,
  parseImageModelRoute,
} from '@codebuff/common/util/image-models'
