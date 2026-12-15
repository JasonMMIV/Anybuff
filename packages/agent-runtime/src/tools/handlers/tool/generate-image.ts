import { jsonToolResult } from '@codebuff/common/util/messages'

import type { CodebuffToolHandlerFunction } from '../handler-function-type'
import type { CodebuffToolOutput } from '@codebuff/common/tools/list'

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : undefined
}

export const handleGenerateImage = (async (params) => {
  await params.previousToolCallFinished
  const deps = params.imageGeneration
  if (!deps) {
    return {
      output: jsonToolResult({
        errorMessage:
          'Image generation is not configured. Ask the user to choose an image model in Settings → General.',
        code: 'not-configured',
      }),
      creditsUsed: 0,
    } satisfies { output: CodebuffToolOutput<'generate_image'>; creditsUsed: number }
  }

  const { prompt, aspect_ratio, image_ids, image_path } = params.toolCall.input
  // The schema intentionally strips unknown keys, so a model that still sends
  // the old `image_url` would otherwise silently generate a NEW image from the
  // prompt instead of editing the URL it named. Reject it explicitly.
  if ((params.toolCall.input as Record<string, unknown>).image_url !== undefined) {
    return {
      output: jsonToolResult({
        errorMessage:
          'image_url is not supported. Use image_ids from generate_image/view_image, or image_path for a project image.',
        code: 'image-url-unsupported',
      }),
      creditsUsed: 0,
    }
  }
  if (image_ids?.length && image_path) {
    return {
      output: jsonToolResult({
        errorMessage: 'Pass either image_ids or image_path, not both.',
        code: 'image-source-conflict',
      }),
      creditsUsed: 0,
    }
  }
  if (image_path && !deps.allowProjectPaths) {
    return {
      output: jsonToolResult({
        errorMessage:
          'image_path is not available in Chat mode. Attach the image to the chat instead.',
        code: 'image-path-unavailable',
      }),
      creditsUsed: 0,
    }
  }

  try {
    const image = image_ids?.length
      ? await deps.editImage({
          prompt,
          aspectRatio: aspect_ratio,
          sourceImageIds: image_ids,
          signal: params.signal,
        })
      : image_path
        ? await deps.editImage({
            prompt,
            aspectRatio: aspect_ratio,
            sourcePath: image_path,
            signal: params.signal,
          })
        : await deps.createImage({
            prompt,
            aspectRatio: aspect_ratio ?? '1:1',
            signal: params.signal,
          })

    return {
      output: jsonToolResult({
        image_id: image.imageId,
        path: image.path,
        mimeType: image.mimeType,
        width: image.width,
        height: image.height,
        model: deps.model,
        ...(image.editedFrom ? { editedFrom: image.editedFrom } : {}),
        ...(image.sourcePath ? { sourcePath: image.sourcePath } : {}),
      }),
      creditsUsed: 0,
    } satisfies { output: CodebuffToolOutput<'generate_image'>; creditsUsed: number }
  } catch (error) {
    return {
      output: jsonToolResult({
        errorMessage: errorMessage(error),
        ...(errorCode(error) ? { code: errorCode(error) } : {}),
      }),
      creditsUsed: 0,
    } satisfies { output: CodebuffToolOutput<'generate_image'>; creditsUsed: number }
  }
}) satisfies CodebuffToolHandlerFunction<'generate_image'>
