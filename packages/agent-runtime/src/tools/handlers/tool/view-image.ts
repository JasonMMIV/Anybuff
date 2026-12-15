import { jsonToolResult, mediaToolResult } from '@codebuff/common/util/messages'

import type { CodebuffToolHandlerFunction } from '../handler-function-type'
import type { CodebuffToolOutput } from '@codebuff/common/tools/list'

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : undefined
}

export const handleViewImage = (async (params) => {
  await params.previousToolCallFinished
  const deps = params.imageGeneration
  if (!deps) {
    return {
      output: jsonToolResult({
        errorMessage:
          'Image viewing is not configured. Ask the user to choose an image model in Settings → General.',
        code: 'not-configured',
      }),
      creditsUsed: 0,
    }
  }

  const {
    image_id: imageId,
    image_path: imagePath,
    offset,
  } = params.toolCall.input

  if (imageId && imagePath) {
    return {
      output: jsonToolResult({
        errorMessage: 'Pass either image_id or image_path, not both.',
        code: 'image-source-conflict',
      }),
      creditsUsed: 0,
    }
  }
  if (imagePath && !deps.allowProjectPaths) {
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
    if (!imageId && !imagePath) {
      const list = await deps.listImages({
        offset,
        signal: params.signal,
      })
      return {
        output: jsonToolResult({
          images: list.images.map((item) => ({
            image_id: item.imageId,
            mimeType: item.mimeType,
            width: item.width,
            height: item.height,
            source: item.source,
            created_at: item.createdAt,
            ...(item.sourcePath ? { source_path: item.sourcePath } : {}),
          })),
          total: list.total,
          ...(list.nextOffset !== undefined
            ? { next_offset: list.nextOffset }
            : {}),
        }),
        creditsUsed: 0,
      } satisfies { output: CodebuffToolOutput<'view_image'>; creditsUsed: number }
    }

    // Listing is metadata-only and works for non-vision models; pixels need a
    // chat model that actually accepts image input.
    if (!deps.canViewImages) {
      return {
        output: jsonToolResult({
          errorMessage:
            "The current chat model cannot view images. Describe the change from the user's words instead; do not claim you saw the image.",
          code: 'view-unsupported',
        }),
        creditsUsed: 0,
      } satisfies { output: CodebuffToolOutput<'view_image'>; creditsUsed: number }
    }

    const image = await deps.viewImage({
      imageId,
      imagePath,
      signal: params.signal,
    })

    const output: CodebuffToolOutput<'view_image'> = [
      ...jsonToolResult({
        ...(imageId ? { image_id: imageId } : { image_path: imagePath }),
        path: image.path,
        mimeType: image.mimeType,
        width: image.width,
        height: image.height,
        viewed: true,
      }),
      ...mediaToolResult({ data: image.data, mediaType: image.mimeType }),
    ]
    return { output, creditsUsed: 0 }
  } catch (error) {
    return {
      output: jsonToolResult({
        errorMessage: errorMessage(error),
        ...(errorCode(error) ? { code: errorCode(error) } : {}),
      }),
      creditsUsed: 0,
    } satisfies { output: CodebuffToolOutput<'view_image'>; creditsUsed: number }
  }
}) satisfies CodebuffToolHandlerFunction<'view_image'>
