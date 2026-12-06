import { jsonSchema as wrapJsonSchema } from 'ai'
import z from 'zod/v4'
import { convertJsonSchemaToZod } from 'zod-from-json-schema'

import type { Logger } from '@codebuff/common/types/contracts/logger'

const jsonSchemaToZodCache = new WeakMap<Record<string, unknown>, z.ZodType>()

function warnSchemaIssue(
  opts: { logger?: Logger; name?: string } | undefined,
  message: string,
  error: unknown,
): void {
  const detail = error instanceof Error ? error.message : String(error)
  if (opts?.logger) {
    opts.logger.warn({ toolName: opts.name, error: detail }, message)
  } else {
    console.warn(`${message} (${detail})`)
  }
}

/**
 * Ensures the inputSchema is a Zod schema. If it's a JSON Schema object
 * (from MCP or serialized SDK custom tools), converts it to Zod.
 *
 * Total by design: third-party MCP servers can emit JSON Schemas that
 * zod-from-json-schema cannot compile (e.g. invalid regex `pattern: "["`).
 * Falling back to a permissive passthrough object prevents a single broken
 * tool schema from aborting the entire agent run.
 */
export function ensureZodSchema(
  schema: z.ZodType | Record<string, unknown>,
  opts?: { logger?: Logger; name?: string },
): z.ZodType {
  if (
    schema &&
    typeof (schema as { safeParse?: unknown }).safeParse === 'function'
  ) {
    return schema as z.ZodType
  }
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return z.object({}).passthrough()
  }

  const raw = schema as Record<string, unknown>
  const cached = jsonSchemaToZodCache.get(raw)
  if (cached) return cached

  let compiled: z.ZodType
  try {
    compiled = convertJsonSchemaToZod(raw)
  } catch (error) {
    warnSchemaIssue(
      opts,
      `[anybuff-mcp] Failed to convert JSON Schema for "${opts?.name ?? 'unknown'}"; validation is permissive.`,
      error,
    )
    compiled = z.object({}).passthrough()
  }
  jsonSchemaToZodCache.set(raw, compiled)
  return compiled
}

export function ensureJsonSchemaCompatible(
  schema: z.ZodType,
  opts?: { logger?: Logger; name?: string },
): z.ZodType {
  try {
    z.toJSONSchema(schema, { io: 'input' })
    return schema
  } catch (error) {
    warnSchemaIssue(
      opts,
      `[anybuff-mcp] Failed to convert Zod inputSchema to JSON Schema for tool "${opts?.name ?? 'unknown'}"; falling back to empty passthrough object.`,
      error,
    )
    const fallback = z.object({}).passthrough()
    return schema.description ? fallback.describe(schema.description) : fallback
  }
}

/**
 * Prepares a custom/MCP tool's inputSchema for the AI SDK:
 * - Zod schemas (internal/TypeScript tools): validated via ensureJsonSchemaCompatible.
 * - Raw JSON Schema objects (MCP / serialized SDK custom tools): served VERBATIM
 *   via AI SDK's `jsonSchema()` so the model sees every declared property/type/required
 *   field without a lossy JSON Schema -> Zod -> JSON Schema round-trip.
 */
export function serveInputSchema(
  inputSchema: z.ZodType | Record<string, unknown>,
  opts?: { logger?: Logger; name?: string },
): z.ZodType | ReturnType<typeof wrapJsonSchema> {
  if (
    inputSchema &&
    typeof (inputSchema as { safeParse?: unknown }).safeParse === 'function'
  ) {
    return ensureJsonSchemaCompatible(inputSchema as z.ZodType, opts)
  }

  const rawJsonSchema =
    inputSchema && typeof inputSchema === 'object' && !Array.isArray(inputSchema)
      ? (inputSchema as Record<string, unknown>)
      : {}
  // Memoize on the CALLER's object, not the normalized copy: the copy is fresh
  // on every call, so keying on it would guarantee a miss and recompile the
  // schema for every tool call.
  const cachedValidationSchema = jsonSchemaToZodCache.get(rawJsonSchema)
  const normalizedJsonSchema: Record<string, unknown> =
    rawJsonSchema.type == null || rawJsonSchema.type === ''
      ? { ...rawJsonSchema, type: 'object' }
      : { ...rawJsonSchema }

  const validationSchema =
    cachedValidationSchema ?? ensureZodSchema(normalizedJsonSchema, opts)
  if (!cachedValidationSchema) {
    jsonSchemaToZodCache.set(rawJsonSchema, validationSchema)
  }
  return wrapJsonSchema(
    normalizedJsonSchema as unknown as Parameters<typeof wrapJsonSchema>[0],
    {
      validate: (value: unknown) => {
        try {
          const result = validationSchema.safeParse(value)
          return result.success
            ? { success: true as const, value: result.data }
            : { success: false as const, error: result.error }
        } catch (error) {
          warnSchemaIssue(
            opts,
            `[anybuff-mcp] Runtime schema validation threw for "${opts?.name ?? 'unknown'}"; allowing payload through.`,
            error,
          )
          return { success: true as const, value }
        }
      },
    },
  )
}
