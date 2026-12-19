/**
 * Provider session-attribution headers for OpenAI-compatible providers.
 *
 * OpenCode and Command Code require a stable per-conversation session id on
 * inference requests. The conversation id is the natural source; callers
 * without one (connection tests, reasoning probes, utility calls) pass a
 * deterministic id derived from provider identity so provider-side routing,
 * attribution and prompt-cache prefixes stay stable instead of being random
 * per request.
 */

import { createHash } from 'crypto'

/** Identifies AnyBuff to OpenCode; never impersonate the official client. */
export const OPENCODE_CLIENT_ID = 'anybuff'
export const OPENCODE_SESSION_HEADER = 'x-opencode-session'
export const OPENCODE_CLIENT_HEADER = 'x-opencode-client'

/** Header Command Code checks first for session attribution. */
export const COMMAND_CODE_SESSION_HEADER = 'CommandCode-Session-Id'

export interface ProviderSessionIdentity {
  providerId: string
  baseURL: string
  conversationId?: string
  sessionId?: string
  requestId?: string
}

function hostnameOf(rawBaseURL: string): string | undefined {
  const raw = rawBaseURL.trim()
  if (!raw) return undefined
  const parseHost = (value: string): string | undefined => {
    try {
      const url = new URL(value)
      return url.hostname ? url.hostname.toLowerCase() : undefined
    } catch {
      return undefined
    }
  }
  // The provider form accepts free text; tolerate a missing scheme so
  // `opencode.ai/zen/go/v1` is treated the same as its https form.
  return parseHost(raw) ?? parseHost(`https://${raw}`)
}

/** Exact-host match only; lookalike hosts must never receive session ids. */
export function isOpenCodeBaseUrl(baseURL: string): boolean {
  return hostnameOf(baseURL) === 'opencode.ai'
}

/** Exact-host match only; lookalike hosts must never receive session ids. */
export function isCommandCodeBaseUrl(baseURL: string): boolean {
  return hostnameOf(baseURL) === 'api.commandcode.ai'
}

/**
 * Deterministic UUID-shaped id (SHA-1, version-5 shape) for callers without a
 * conversation id. Stability matters more than uniqueness here: a random value
 * per request would defeat provider-side attribution and prompt-cache prefixes.
 */
export function oauthStableUuid(seed: string): string {
  const bytes = Buffer.from(
    createHash('sha1').update(seed, 'utf8').digest().subarray(0, 16),
  )
  bytes[6] = (bytes[6]! & 0x0f) | 0x50
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/**
 * Stable OpenCode session id for one conversation.
 * Priority: conversation id -> session id -> request id -> deterministic uuid.
 */
export function resolveOpenCodeSessionId(identity: ProviderSessionIdentity): string {
  for (const candidate of [
    identity.conversationId,
    identity.sessionId,
    identity.requestId,
  ]) {
    const value = (candidate ?? '').trim()
    if (value) return value
  }
  return oauthStableUuid(
    `opencode:${identity.providerId}:${identity.baseURL}`,
  )
}

export function openCodeSessionHeaders(
  identity: ProviderSessionIdentity,
): Record<string, string> {
  return {
    [OPENCODE_SESSION_HEADER]: resolveOpenCodeSessionId(identity),
    [OPENCODE_CLIENT_HEADER]: OPENCODE_CLIENT_ID,
  }
}

function isValidCommandCodeSessionId(value: string): boolean {
  if (value.length === 0 || value.length > 256) return false
  const lower = value.toLowerCase()
  if (lower === 'null' || lower === 'undefined') return false
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code > 0x7e) return false
  }
  return true
}

/**
 * Stable Command Code session id for one conversation.
 * Priority: conversation id -> session id -> request id -> deterministic uuid.
 * Candidates the API rejects (empty, >256 chars, non-printable ASCII,
 * `null`/`undefined`) are skipped.
 */
export function resolveCommandCodeSessionId(
  identity: ProviderSessionIdentity,
): string {
  for (const candidate of [
    identity.conversationId,
    identity.sessionId,
    identity.requestId,
  ]) {
    const value = (candidate ?? '').trim()
    if (isValidCommandCodeSessionId(value)) return value
  }
  return oauthStableUuid(
    `commandcode:${identity.providerId}:${identity.baseURL}`,
  )
}

export function commandCodeSessionHeaders(
  identity: ProviderSessionIdentity,
): Record<string, string> {
  return {
    [COMMAND_CODE_SESSION_HEADER]: resolveCommandCodeSessionId(identity),
  }
}

/**
 * Session attribution headers for a configured provider. Exact-host dispatch
 * only; unrelated providers (and OAuth subscriptions, which are not part of
 * the configured-provider layer) get no automatic headers.
 */
export function providerSessionHeaders(
  identity: ProviderSessionIdentity,
): Record<string, string> {
  if (isOpenCodeBaseUrl(identity.baseURL)) {
    return openCodeSessionHeaders(identity)
  }
  if (isCommandCodeBaseUrl(identity.baseURL)) {
    return commandCodeSessionHeaders(identity)
  }
  return {}
}

function normalizeCommandCodeEndpoint(raw: string): string {
  let path = raw.trim().toLowerCase()
  if (!path) return ''
  try {
    const url = new URL(path)
    if (url.protocol && url.hostname) path = url.pathname
  } catch {
    // Not an absolute URL; treat it as a path string.
  }
  if (!path) return ''
  if (!path.startsWith('/')) path = `/${path}`
  while (path.length > 1 && path.endsWith('/')) {
    path = path.slice(0, -1)
  }
  return path
}

/**
 * Whether a Command Code `/models` row advertises `endpoint` (e.g.
 * `/chat/completions`, `/responses`, `/messages`).
 *
 * Rows whose `supported_endpoints` is missing, empty, or has no parseable
 * string entries fail open so older payloads and unrecognized responses are
 * never hidden.
 */
export function commandCodeModelSupportsEndpoint(
  row: Record<string, unknown>,
  endpoint: string,
): boolean {
  const rawEndpoints = row.supported_endpoints
  if (!Array.isArray(rawEndpoints)) return true
  const wanted = normalizeCommandCodeEndpoint(endpoint)
  if (!wanted) return true
  let foundAny = false
  for (const entry of rawEndpoints) {
    if (typeof entry !== 'string') continue
    const normalized = normalizeCommandCodeEndpoint(entry)
    if (!normalized) continue
    foundAny = true
    if (normalized === wanted || normalized.endsWith(wanted)) return true
  }
  return !foundAny
}
