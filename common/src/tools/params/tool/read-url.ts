import z from 'zod/v4'

import { $getNativeToolCallExampleString, jsonToolResultSchema } from '../utils'

import type { $ToolParams } from '../../constants'

const toolName = 'read_url'
const endsAgentStep = true
const inputSchema = z
  .object({
    url: z
      .url()
      .refine((value) => {
        try {
          const parsedUrl = new URL(value)
          return (
            parsedUrl.protocol === 'http:' || parsedUrl.protocol === 'https:'
          )
        } catch {
          return false
        }
      }, 'URL must use http:// or https://')
      .describe(
        'The full http:// or https:// URL to fetch and extract readable text from.',
      ),
    max_chars: z
      .number()
      .int()
      .min(1_000)
      .max(50_000)
      .default(20_000)
      .optional()
      .describe(
        'Maximum number of extracted text characters to return. Defaults to 20000.',
      ),
  })
  .describe('Fetch a URL and extract readable text from the page.')

const description = `
Purpose: Fetch a URL returned by web_search and extract the readable page text so you can answer with source-backed evidence.

Use this after web_search when snippets are not enough. Prefer authoritative, relevant pages from the search results. The tool follows redirects, extracts titles and metadata, strips scripts/styles/navigation boilerplate from HTML, and returns normalized readable text. PDFs are text-extracted, and pages that need JavaScript are rendered in a local headless browser when one is installed (otherwise a configured provider may fetch them).

Do not use run_terminal_command with curl just to inspect web pages; use read_url instead. If read_url reports unsupported content or extraction failure, then choose a different search result or explain the limitation.

Example:
${$getNativeToolCallExampleString({
  toolName,
  inputSchema,
  input: {
    url: 'https://react.dev/reference/react/useActionState',
    max_chars: 12000,
  },
  endsAgentStep,
})}
`.trim()

export const readUrlParams = {
  toolName,
  endsAgentStep,
  description,
  inputSchema,
  outputSchema: jsonToolResultSchema(
    z.union([
      z.object({
        url: z.string(),
        finalUrl: z.string(),
        status: z.number(),
        contentType: z.string().optional(),
        title: z.string().optional(),
        description: z.string().optional(),
        text: z.string(),
        truncated: z.boolean(),
        /** `http`, `pdf`, `headless`, or the provider id that extracted it. */
        via: z.string().optional(),
        /** PDF page count when the source was a PDF. */
        pages: z.number().optional(),
        /** Human/model-readable note about a fallback that was used. */
        notice: z.string().optional(),
      }),
      z.object({
        url: z.string().optional(),
        errorMessage: z.string(),
      }),
    ]),
  ),
} satisfies $ToolParams
