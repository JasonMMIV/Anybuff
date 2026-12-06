const MAX_REPAIR_DEPTH = 3

function collectTypes(prop: Record<string, unknown>): Set<string> {
  const types = new Set<string>()
  const addType = (t: unknown) => {
    if (typeof t === 'string') types.add(t)
    else if (Array.isArray(t)) {
      for (const item of t) {
        if (typeof item === 'string') types.add(item)
      }
    }
  }
  addType(prop.type)
  for (const key of ['anyOf', 'oneOf'] as const) {
    const variants = prop[key]
    if (!Array.isArray(variants)) continue
    for (const variant of variants) {
      if (variant && typeof variant === 'object') {
        addType((variant as Record<string, unknown>).type)
      }
    }
  }
  return types
}

function findMaximum(prop: Record<string, unknown>): number | undefined {
  if (typeof prop.maximum === 'number') return prop.maximum
  for (const key of ['anyOf', 'oneOf'] as const) {
    const variants = prop[key]
    if (!Array.isArray(variants)) continue
    for (const variant of variants) {
      if (
        variant &&
        typeof variant === 'object' &&
        typeof (variant as Record<string, unknown>).maximum === 'number'
      ) {
        return (variant as Record<string, unknown>).maximum as number
      }
    }
  }
  return undefined
}

function findKeywordObject(
  prop: Record<string, unknown>,
  key: 'items' | 'properties',
): Record<string, unknown> | undefined {
  const own = prop[key]
  if (own && typeof own === 'object' && !Array.isArray(own)) {
    return own as Record<string, unknown>
  }
  // JSON Schema unions (including the nullable wrappers Zod v4 emits) hide the
  // real item/property definitions inside a variant.
  for (const variantKey of ['anyOf', 'oneOf'] as const) {
    const variants = prop[variantKey]
    if (!Array.isArray(variants)) continue
    for (const variant of variants) {
      if (!variant || typeof variant !== 'object' || Array.isArray(variant)) {
        continue
      }
      const nested = (variant as Record<string, unknown>)[key]
      if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
        return nested as Record<string, unknown>
      }
    }
  }
  return undefined
}

function repairValue(value: unknown, schema: unknown, depth: number): unknown {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return value
  }
  const prop = schema as Record<string, unknown>
  const types = collectTypes(prop)
  const acceptsString = types.has('string')
  const wantsInteger = types.has('integer')
  const wantsNumber = types.has('number')
  const wantsBoolean = types.has('boolean')
  const wantsArray = types.has('array')
  const wantsObject = types.has('object')

  let current: unknown = value

  // 1. Scalar coercion only when schema does NOT also accept a plain string.
  if (typeof current === 'string' && !acceptsString) {
    const trimmed = current.trim()
    if (wantsInteger && /^-?\d+$/.test(trimmed)) {
      const parsed = Number(trimmed)
      if (Number.isSafeInteger(parsed)) current = parsed
    } else if (wantsNumber && /^-?\d+(?:\.\d+)?$/.test(trimmed)) {
      const parsed = Number(trimmed)
      if (Number.isFinite(parsed)) current = parsed
    } else if (wantsBoolean) {
      const lower = trimmed.toLowerCase()
      if (lower === 'true' || lower === 'false') {
        return lower === 'true'
      }
    }
  }

  // 2. Clamp numeric values above schema.maximum (only for numeric schemas).
  if (typeof current === 'number' && (wantsNumber || wantsInteger)) {
    const max = findMaximum(prop)
    if (max !== undefined && current > max) {
      return max
    }
    return current
  }

  // 3. Parse JSON-encoded arrays/objects when schema expects structure, but
  //    never when the schema also accepts a plain string: for a union like
  //    anyOf: [string, object] the JSON text may be the intended value.
  if (typeof current === 'string' && !acceptsString) {
    const trimmed = current.trim()
    if (
      (wantsArray && trimmed.startsWith('[')) ||
      (wantsObject && trimmed.startsWith('{'))
    ) {
      try {
        const decoded: unknown = JSON.parse(trimmed)
        if (
          (wantsArray && Array.isArray(decoded)) ||
          (wantsObject &&
            decoded !== null &&
            typeof decoded === 'object' &&
            !Array.isArray(decoded))
        ) {
          current = decoded
        }
      } catch {
        // Leave invalid JSON untouched so Zod reports a clear validation error.
      }
    }
  }

  if (depth >= MAX_REPAIR_DEPTH) return current

  // 4. Bounded recursion into nested object properties and array items. Builds
  //    new containers so the caller's (possibly frozen, possibly shared)
  //    tool-call input is never mutated in place.
  const itemsSchema = findKeywordObject(prop, 'items')
  if (Array.isArray(current) && itemsSchema) {
    return current.map((item) => repairValue(item, itemsSchema, depth + 1))
  }
  const childProps = findKeywordObject(prop, 'properties')
  if (
    current !== null &&
    typeof current === 'object' &&
    !Array.isArray(current) &&
    childProps
  ) {
    const record = current as Record<string, unknown>
    const next: Record<string, unknown> = { ...record }
    for (const [k, v] of Object.entries(record)) {
      if (k in childProps) {
        next[k] = repairValue(v, childProps[k], depth + 1)
      }
    }
    return next
  }

  return current
}

/**
 * Conservatively repairs custom/MCP tool parameters against their JSON Schema
 * when the value's intent is unambiguous and only its wire wrapper is wrong.
 */
export function repairCustomToolInput(
  parameters: Record<string, unknown>,
  rawSchema: unknown,
): void {
  const properties = (rawSchema as { properties?: unknown } | null)?.properties
  if (!properties || typeof properties !== 'object') return

  const propMap = properties as Record<string, unknown>
  for (const [param, value] of Object.entries(parameters)) {
    if (!(param in propMap)) continue
    parameters[param] = repairValue(value, propMap[param], 0)
  }
}
