/**
 * Image-model classification shared by the Settings pickers, the composer's
 * main-model selector and the host run seam.
 *
 * The classifier lives in common so the host run seam and the renderer cannot
 * drift apart. See `@codebuff/common/util/image-models`.
 */
export {
  imageProfileHintForBaseURL,
  isChatModelCandidate,
  isImageGenerationModel,
  isImageModelCandidate,
  parseImageModelRoute,
} from '@codebuff/common/util/image-models'
