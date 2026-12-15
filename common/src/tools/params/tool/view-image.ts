import z from 'zod/v4'

import { $getNativeToolCallExampleString } from '../utils'
import { toolResultOutputSchema } from '../../../types/messages/content-part'

import type { $ToolParams } from '../../constants'

const toolName = 'view_image'
const endsAgentStep = true

const imageIdSchema = z
  .string()
  .regex(/^img_[0-9a-f]{20}$/, 'Image ids look like img_<20 hex characters>')

const inputSchema = z
  .object({
    image_id: imageIdSchema
      .optional()
      .describe(
        'Image id returned by generate_image, or listed by view_image with no arguments.',
      ),
    image_path: z
      .string()
      .trim()
      .min(1)
      .max(2048)
      .optional()
      .describe(
        'Existing image inside the project, for example "assets/logo.png". Do not pass paths outside the project.',
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        'Only for listing (no image_id / image_path): page offset, 0-based. Each page has up to 50 images.',
      ),
  })
  .describe(
    'View an image in this conversation or inside the project, or list the images in this conversation.',
  )

const description = `
View an image so you can actually inspect it. Pass the image_id returned by generate_image (generated or attached), or image_path for an existing image inside the project. Call with no arguments to list the image ids in this conversation (metadata only; 50 per page, newest first) when you no longer know an id; pass offset from next_offset to see the next page.

With an id or path, this returns the image to you as an image part, plus its id or path, MIME type and dimensions. Listing returns only metadata. It does not create a new image and does not count against the per-run image limit.

If the current chat model cannot view images, listing still works, but viewing returns an error. Do not claim you saw the image in that case; describe the edit from the user's words instead. Do not use read_files for images.

Example:
${$getNativeToolCallExampleString({
  toolName,
  inputSchema,
  input: { image_id: 'img_ab12cd34ef5678901234' },
  endsAgentStep,
})}
`.trim()

export const viewImageParams = {
  toolName,
  endsAgentStep,
  description,
  inputSchema,
  // The result may be json-only (metadata or listing) or json + media. Keep the
  // schema permissive so the media part survives validation/type stripping.
  outputSchema: z.array(toolResultOutputSchema),
} satisfies $ToolParams
