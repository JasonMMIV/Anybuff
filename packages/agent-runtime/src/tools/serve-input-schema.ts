import { jsonSchema as wrapJsonSchema } from 'ai'
import z from 'zod/v4'
import { convertJsonSchemaToZod } from 'zod-from-json-schema'

import type { Logger } from '@codebuff/common/types/contracts/logger'

const jsonSchemaToZodCache = new WeakMap<Record<string, unknown>, z.ZodType>()

type SchemaIssueOpts = { logger?: Logger; name?: string }

function warnSchemaIssue(
  opts: SchemaIssueOpts | undefined,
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
 * One diagnostic line per (tool, parameter) pair per process. Unknown keys used
 * to disappear silently when `validate` returned Zod's stripped `result.data`
 * (v3.42: a script sent as `expression` instead of `function` was dropped
 * locally, leaving `{pageId}`, and the MCP server answered with the misleading
 * "Specify exactly one of function or sourcePath"). Values are deliberately
 * never logged — only the parameter name and, for strings, its UTF-8 length.
 */
const warnedUnknownParameters = new Set<string>()

function logUnknownParameters(
  value: unknown,
  properties: Record<string, unknown> | undefined,
  opts: SchemaIssueOpts | undefined,
): void {
  if (!properties) return
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return
  }
  const toolName = opts?.name ?? 'unknown'
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (Object.hasOwn(properties, key)) continue
    const dedupeKey = `${toolName}\u0000${key}`
    if (warnedUnknownParameters.has(dedupeKey)) continue
    warnedUnknownParameters.add(dedupeKey)
    const bytes =
      typeof raw === 'string'
        ? new TextEncoder().encode(raw).length
        : undefined
    const message =
      `[anybuff-mcp] unknown-parameter: "${toolName}" received undeclared parameter "${key}"` +
      (bytes === undefined ? '' : ` (${bytes} bytes)`) +
      '; forwarding it unchanged so the MCP server can accept or reject it.'
    if (opts?.logger) {
      opts.logger.warn({ toolName, parameter: key, bytes }, message)
    } else {
      console.warn(message)
    }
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
  opts?: SchemaIssueOpts,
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
  opts?: SchemaIssueOpts,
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
  const declaredProperties =
    normalizedJsonSchema.properties &&
    typeof normalizedJsonSchema.properties === 'object' &&
    !Array.isArray(normalizedJsonSchema.properties)
      ? (normalizedJsonSchema.properties as Record<string, unknown>)
      : undefined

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
          if (!result.success) {
            return { success: false as const, error: result.error }
          }
          // Validation is a gate, not a rewriter. Returning `result.data`
          // applies Zod's default object behavior (strip undeclared keys) and
          // silently deletes model-supplied arguments before the MCP server
          // sees them — a script sent as `expression` instead of `function`
          // used to vanish here, leaving `{pageId}` and making
          // chrome-devtools-mcp report "Specify exactly one of function or
          // sourcePath". Forward the original payload instead so strict
          // servers can reject the offending key by name.
          //
          // Do NOT add strict local validation here before aligning the
          // synthetic `cb_easp` field that the removed legacy XML builders
          // used to advertise with what MCP tools actually accept
          // (maintenance guide v3.42).
          logUnknownParameters(value, declaredProperties, opts)
          return { success: true as const, value }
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
