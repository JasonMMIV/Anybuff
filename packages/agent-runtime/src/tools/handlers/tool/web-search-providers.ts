import {
  WEBSEARCH_TIMEOUT_MS,
  fetchPublicWebUrl,
  readResponseTextWithLimit,
  stripHtml,
} from './web-search-utils'

import type { WebSearchResult } from './web-search-utils'
import type { WebSearchProviderId } from '@codebuff/common/types/contracts/agent-runtime'

export type WebSearchOutcome =
  | { results: WebSearchResult[]; notice?: string }
  | { error: string; status?: number }

/** Per-provider API keys forwarded by the host run-options channel (ADR-12). */
export type WebSearchProviderKeys =
  | Partial<Record<WebSearchProviderId, string>>
  | undefined

const REQUEST_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (compatible; AnyBuff/1.0; +https://github.com/anybuff)',
} as const

/** Providers that cannot serve a request at all without an API key. */
const KEY_REQUIRED: ReadonlySet<WebSearchProviderId> = new Set([
  'brave',
  'tavily',
  'tinyfish',
] satisfies WebSearchProviderId[])

const PROVIDER_LABEL: Record<WebSearchProviderId, string> = {
  firecrawl: 'Firecrawl',
  anysearch: 'AnySearch',
  'exa-mcp': 'Exa MCP',
  brave: 'Brave Search',
  tavily: 'Tavily',
  tinyfish: 'Tinyfish',
}

const KEY_HELP: Record<WebSearchProviderId, string> = {
  firecrawl: 'https://www.firecrawl.dev/app/api-keys',
  anysearch: 'https://anysearch.com/console/api-keys',
  'exa-mcp': 'https://dashboard.exa.ai/api-keys',
  brave: 'https://api.search.brave.com/app/keys',
  tavily: 'https://app.tavily.com/home',
  tinyfish: 'https://agent.tinyfish.ai/api-keys',
}

/** Per-result description cap (trades modest search tokens for higher density:
 *  standard 5 × 2,500 = 12.5K chars, deep 10 × 2,500 = 25K chars; preserves
 *  Tavily's default 3 chunks and Exa/Brave excerpts without excess read_url). */
const MAX_DESCRIPTION_CHARS = 2_500

function resultLimit(depth: 'standard' | 'deep'): number {
  return depth === 'deep' ? 10 : 5
}

function apiKeyFor(
  keys: WebSearchProviderKeys,
  provider: WebSearchProviderId,
): string | undefined {
  const value = keys?.[provider]?.trim()
  return value ? value : undefined
}

function clipDescription(value: string): string {
  const text = value.trim()
  return text.length > MAX_DESCRIPTION_CHARS
    ? `${text.slice(0, MAX_DESCRIPTION_CHARS)}…`
    : text
}

function firstNonEmptyText(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value !== 'string') continue
    const text = value.trim()
    if (text) return text
  }
  return ''
}

function toResult(
  title: unknown,
  url: unknown,
  description: unknown,
): WebSearchResult | null {
  const titleText = String(title ?? '')
  const urlText = String(url ?? '')
  if (!titleText.trim() && !urlText.trim()) return null
  // Provider payloads are untrusted: keep the old DuckDuckGo parser's guard
  // and only surface http(s) links (no `javascript:` / `data:` into `links`).
  if (urlText.trim() && !/^https?:\/\//i.test(urlText.trim())) return null
  return {
    title: titleText,
    url: urlText,
    description: clipDescription(String(description ?? '')),
  }
}

/**
 * Firecrawl v2 Search. The hosted `/v2/search` endpoint accepts keyless
 * requests (free, per-IP daily caps); a Bearer API key is optional and only
 * used for higher rate limits (reference: kelivo's FirecrawlSearchService).
 */
async function searchFirecrawl(
  query: string,
  depth: 'standard' | 'deep',
  signal: AbortSignal,
  apiKey: string | undefined,
): Promise<WebSearchOutcome> {
  const limit = resultLimit(depth)
  try {
    const { response } = await fetchPublicWebUrl({
      url: 'https://api.firecrawl.dev/v2/search',
      method: 'POST',
      body: JSON.stringify({
        query,
        limit,
        sources: [{ type: 'web' }],
      }),
      headers: {
        ...REQUEST_HEADERS,
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      signal,
    })
    if (!response.ok) {
      return {
        error: `Firecrawl search failed: HTTP ${response.status} ${response.statusText}`,
        status: response.status,
      }
    }
    const { text } = await readResponseTextWithLimit({ response })
    const payload = JSON.parse(text) as Record<string, unknown>
    const data =
      (payload.data as Record<string, unknown> | undefined) ?? payload
    const items: WebSearchResult[] = []
    const append = (list: unknown): void => {
      if (!Array.isArray(list)) return
      for (const raw of list) {
        if (!raw || typeof raw !== 'object') continue
        const m = raw as Record<string, unknown>
        const item = toResult(
          m.title,
          m.url,
          firstNonEmptyText(m.description, m.snippet, m.markdown),
        )
        if (!item) continue
        items.push(item)
        if (items.length >= limit) return
      }
    }
    // web results first; news only top up the remainder (kelivo semantics).
    append(data.web)
    if (items.length < limit) append(data.news)
    return { results: items.slice(0, limit) }
  } catch (error) {
    return {
      error:
        error instanceof Error
          ? `Firecrawl search failed: ${error.message}`
          : `Firecrawl search failed: ${String(error)}`,
    }
  }
}

/**
 * AnySearch `/v1/search`. Authentication is optional: anonymous requests are
 * rate-limited per client IP against the daily free quota, and a Bearer key
 * (also free) raises the quota. Envelope: `{ code, message, data: { results } }`.
 */
async function searchAnySearch(
  query: string,
  depth: 'standard' | 'deep',
  signal: AbortSignal,
  apiKey: string | undefined,
): Promise<WebSearchOutcome> {
  const limit = resultLimit(depth)
  try {
    const { response } = await fetchPublicWebUrl({
      url: 'https://api.anysearch.com/v1/search',
      method: 'POST',
      body: JSON.stringify({
        query,
        max_results: limit,
        format: 'json',
      }),
      headers: {
        ...REQUEST_HEADERS,
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      signal,
    })
    if (!response.ok) {
      return {
        error: `AnySearch search failed: HTTP ${response.status} ${response.statusText}`,
        status: response.status,
      }
    }
    const { text } = await readResponseTextWithLimit({ response })
    const payload = JSON.parse(text) as Record<string, unknown>
    // `code: 0` is success; anything else carries a stable error message.
    if (typeof payload.code === 'number' && payload.code !== 0) {
      const message = String(payload.message ?? 'unknown error')
      const requestId = String(payload.request_id ?? '').trim()
      return {
        error: `AnySearch search failed: ${message}${
          requestId ? ` (request_id: ${requestId})` : ''
        }`,
        status: response.status,
      }
    }
    const data =
      (payload.data as Record<string, unknown> | undefined) ?? payload
    const list = Array.isArray(data.results) ? data.results : []
    const results: WebSearchResult[] = []
    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue
      const m = raw as Record<string, unknown>
      const item = toResult(
        m.title,
        m.url,
        firstNonEmptyText(m.content, m.snippet, m.description),
      )
      if (!item) continue
      results.push(item)
      if (results.length >= limit) break
    }
    return { results }
  } catch (error) {
    return {
      error:
        error instanceof Error
          ? `AnySearch search failed: ${error.message}`
          : `AnySearch search failed: ${String(error)}`,
    }
  }
}

/* ─── Exa MCP (hosted Streamable HTTP MCP server) ─────────────────────── */

const EXA_MCP_URL = 'https://mcp.exa.ai/mcp'
const MCP_PROTOCOL_VERSION = '2025-06-18'

type McpJsonRpcEnvelope = {
  id?: number | string
  result?: unknown
  error?: { message?: string }
}

/**
 * Read one JSON-RPC envelope out of an MCP response. The Streamable HTTP
 * transport answers with either `application/json` or an SSE stream; keepalive
 * comments and unrelated notifications are skipped.
 */
function parseMcpEnvelope(
  body: string,
  contentType: string,
  id: number,
): McpJsonRpcEnvelope {
  if (contentType.includes('text/event-stream')) {
    for (const line of body.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed.startsWith('data:')) continue
      const payload = trimmed.slice(5).trim()
      if (!payload || payload === '[DONE]') continue
      try {
        const parsed = JSON.parse(payload) as McpJsonRpcEnvelope
        if (parsed.id === id) return parsed
      } catch {
        // partial frame / keepalive — keep scanning
      }
    }
    return {}
  }
  try {
    return JSON.parse(body) as McpJsonRpcEnvelope
  } catch {
    return {}
  }
}

/**
 * Exa's hosted MCP server (`web_search_exa`). One session per search:
 * initialize → notifications/initialized → tools/call, using the session id
 * the server hands back. Works keyless (tighter quota, needs a direct IPv4
 * connection); `x-api-key` is optional.
 */
async function searchExaMcp(
  query: string,
  depth: 'standard' | 'deep',
  signal: AbortSignal,
  apiKey: string | undefined,
): Promise<WebSearchOutcome> {
  const limit = resultLimit(depth)
  const baseHeaders: Record<string, string> = {
    ...REQUEST_HEADERS,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...(apiKey ? { 'x-api-key': apiKey } : {}),
  }
  try {
    const post = async (
      payload: Record<string, unknown>,
      sessionId?: string,
    ): Promise<{ response: Response; text: string }> => {
      const { response } = await fetchPublicWebUrl({
        url: EXA_MCP_URL,
        method: 'POST',
        body: JSON.stringify(payload),
        headers: {
          ...baseHeaders,
          ...(sessionId
            ? {
                'Mcp-Session-Id': sessionId,
                'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
              }
            : {}),
        },
        signal,
      })
      const { text } = await readResponseTextWithLimit({ response })
      return { response, text }
    }

    const init = await post({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'anybuff', version: '1.0.0' },
      },
    })
    if (!init.response.ok) {
      return {
        error: `Exa MCP search failed: HTTP ${init.response.status} ${init.response.statusText}`,
        status: init.response.status,
      }
    }
    const initEnvelope = parseMcpEnvelope(
      init.text,
      init.response.headers.get('content-type') ?? '',
      1,
    )
    if (initEnvelope.error) {
      return {
        error: `Exa MCP search failed: ${initEnvelope.error.message ?? 'initialize failed'}`,
      }
    }
    const sessionId =
      init.response.headers.get('mcp-session-id') ?? undefined
    await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, sessionId)

    const call = await post(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'web_search_exa',
          arguments: { query, numResults: limit },
        },
      },
      sessionId,
    )
    if (!call.response.ok) {
      return {
        error: `Exa MCP search failed: HTTP ${call.response.status} ${call.response.statusText}`,
        status: call.response.status,
      }
    }
    const envelope = parseMcpEnvelope(
      call.text,
      call.response.headers.get('content-type') ?? '',
      2,
    )
    if (envelope.error) {
      return {
        error: `Exa MCP search failed: ${envelope.error.message ?? 'unknown error'}`,
      }
    }
    const result = envelope.result as
      | { content?: unknown; isError?: boolean }
      | undefined
    const text = (Array.isArray(result?.content) ? result.content : [])
      .map((part) =>
        part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
          ? String((part as { text: string }).text)
          : '',
      )
      .filter((value) => value.trim().length > 0)
      .join('\n\n')
    if (result?.isError) {
      return {
        error: `Exa MCP search failed: ${text.trim() || 'tool call failed'}`,
      }
    }
    return { results: parseExaMcpResults(text).slice(0, limit) }
  } catch (error) {
    return {
      error:
        error instanceof Error
          ? `Exa MCP search failed: ${error.message}`
          : `Exa MCP search failed: ${String(error)}`,
    }
  }
}

/**
 * Parse Exa MCP's markdown result blocks:
 * `Title: … / URL: … / Published: … / Author: …` followed by `Highlights:`
 * (or `Text:`) content. Quota and crawl errors arrive as plain text with no
 * metadata header — surface them as errors instead of silently returning none.
 */
function parseExaMcpResults(text: string): WebSearchResult[] {
  const normalized = text.replace(/\r\n/g, '\n').trim()
  if (!normalized || /^no search results found/i.test(normalized)) return []
  const headerRe =
    /(?:^|\n)Title:[ \t]*(.*)\nURL:[ \t]*(\S+)[^\n]*(?:\n|$)/g
  const matches = [...normalized.matchAll(headerRe)]
  if (matches.length === 0) {
    throw new Error(normalized.slice(0, 500))
  }
  const results: WebSearchResult[] = []
  for (let index = 0; index < matches.length; index++) {
    const match = matches[index]!
    const start = match.index ?? 0
    const end =
      index + 1 < matches.length
        ? (matches[index + 1]!.index ?? normalized.length)
        : normalized.length
    const body = normalized.slice(start + match[0].length, end)
    const marker = /^(?:Highlights|Text):[ \t]*/m.exec(body)
    const description = marker
      ? body.slice(marker.index + marker[0].length)
      : body
    const url = (match[2] ?? '').trim()
    if (!/^https?:\/\//i.test(url)) continue
    const title = (match[1] ?? '').trim()
    results.push({
      title: !title || title === 'N/A' ? url : title,
      url,
      description: clipDescription(description),
    })
  }
  return results
}

/** Brave Search (`/res/v1/web/search`). Requires an `X-Subscription-Token`. */
async function searchBrave(
  query: string,
  depth: 'standard' | 'deep',
  signal: AbortSignal,
  apiKey: string | undefined,
): Promise<WebSearchOutcome> {
  if (!apiKey) {
    return { error: 'Brave Search needs an API key' }
  }
  const limit = resultLimit(depth)
  try {
    const searchUrl = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${limit}`
    const { response } = await fetchPublicWebUrl({
      url: searchUrl,
      headers: {
        ...REQUEST_HEADERS,
        Accept: 'application/json',
        'X-Subscription-Token': apiKey,
      },
      signal,
    })
    if (!response.ok) {
      return {
        error: `Brave Search failed: HTTP ${response.status} ${response.statusText}`,
        status: response.status,
      }
    }
    const { text } = await readResponseTextWithLimit({ response })
    const payload = JSON.parse(text) as Record<string, unknown>
    const web = payload.web as Record<string, unknown> | undefined
    const list = Array.isArray(web?.results) ? web.results : []
    const results: WebSearchResult[] = []
    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue
      const m = raw as Record<string, unknown>
      // Brave decorates query terms with <strong> tags (text_decorations
      // defaults to true); the tool feeds plain text to the model.
      const primary = stripHtml(firstNonEmptyText(m.description, m.snippet))
      const parts: string[] = primary ? [primary] : []
      if (Array.isArray(m.extra_snippets)) {
        for (const rawSnippet of m.extra_snippets) {
          if (typeof rawSnippet !== 'string') continue
          const cleaned = stripHtml(rawSnippet)
          if (!cleaned) continue
          if (
            parts.some(
              (existing) => existing === cleaned || existing.includes(cleaned),
            )
          ) {
            continue
          }
          parts.push(cleaned)
        }
      }
      const item = toResult(m.title, m.url, parts.join('\n'))
      if (!item) continue
      results.push(item)
      if (results.length >= limit) break
    }
    return { results }
  } catch (error) {
    return {
      error:
        error instanceof Error
          ? `Brave Search failed: ${error.message}`
          : `Brave Search failed: ${String(error)}`,
    }
  }
}

/** Tavily Search. Requires a Bearer API key. */
async function searchTavily(
  query: string,
  depth: 'standard' | 'deep',
  signal: AbortSignal,
  apiKey: string | undefined,
): Promise<WebSearchOutcome> {
  if (!apiKey) {
    return { error: 'Tavily needs an API key' }
  }
  const limit = resultLimit(depth)
  try {
    const { response } = await fetchPublicWebUrl({
      url: 'https://api.tavily.com/search',
      method: 'POST',
      body: JSON.stringify({
        query,
        max_results: limit,
        search_depth: depth === 'deep' ? 'advanced' : 'basic',
      }),
      headers: {
        ...REQUEST_HEADERS,
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      signal,
    })
    if (!response.ok) {
      return {
        error: `Tavily search failed: HTTP ${response.status} ${response.statusText}`,
        status: response.status,
      }
    }
    const { text } = await readResponseTextWithLimit({ response })
    const payload = JSON.parse(text) as Record<string, unknown>
    const list = Array.isArray(payload.results) ? payload.results : []
    const results: WebSearchResult[] = []
    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue
      const m = raw as Record<string, unknown>
      const item = toResult(
        m.title,
        m.url,
        firstNonEmptyText(m.content, m.snippet),
      )
      if (!item) continue
      results.push(item)
      if (results.length >= limit) break
    }
    return { results }
  } catch (error) {
    return {
      error:
        error instanceof Error
          ? `Tavily search failed: ${error.message}`
          : `Tavily search failed: ${String(error)}`,
    }
  }
}

/** Tinyfish Search (free, 30 req/min; key via agent.tinyfish.ai/api-keys). */
async function searchTinyfish(
  query: string,
  depth: 'standard' | 'deep',
  signal: AbortSignal,
  apiKey: string | undefined,
): Promise<WebSearchOutcome> {
  if (!apiKey) {
    return { error: 'Tinyfish needs an API key' }
  }
  const limit = resultLimit(depth)
  try {
    const searchUrl = `https://api.search.tinyfish.ai/?query=${encodeURIComponent(query)}`
    const { response } = await fetchPublicWebUrl({
      url: searchUrl,
      headers: {
        ...REQUEST_HEADERS,
        'X-API-Key': apiKey,
      },
      signal,
    })
    if (!response.ok) {
      // Surface provider error codes (e.g. RATE_LIMIT_EXCEEDED) when present.
      const { text } = await readResponseTextWithLimit({ response })
      let detail = ''
      try {
        const parsed = JSON.parse(text) as Record<string, unknown>
        const err = parsed.error as Record<string, unknown> | undefined
        const code = typeof err?.code === 'string' ? err.code : ''
        const message = typeof err?.message === 'string' ? err.message : ''
        detail = [code, message].filter(Boolean).join(' — ')
      } catch {
        // non-JSON error body — fall back to the HTTP status line
      }
      return {
        error: `Tinyfish search failed: ${detail || `HTTP ${response.status} ${response.statusText}`}`,
        status: response.status,
      }
    }
    const { text } = await readResponseTextWithLimit({ response })
    const payload = JSON.parse(text) as Record<string, unknown>
    const results: WebSearchResult[] = []
    if (Array.isArray(payload.results)) {
      for (const raw of payload.results) {
        if (!raw || typeof raw !== 'object') continue
        const m = raw as Record<string, unknown>
        const item = toResult(
          m.title,
          m.url,
          firstNonEmptyText(m.snippet, m.description),
        )
        if (!item) continue
        results.push(item)
        if (results.length >= limit) break
      }
    }
    return { results }
  } catch (error) {
    return {
      error:
        error instanceof Error
          ? `Tinyfish search failed: ${error.message}`
          : `Tinyfish search failed: ${String(error)}`,
    }
  }
}

/** Fallback priority when the primary provider fails. */
const FALLBACK_ORDER: WebSearchProviderId[] = [
  'firecrawl',
  'anysearch',
  'exa-mcp',
  'brave',
  'tavily',
  'tinyfish',
]

/** Whether a provider can serve a request right now (key-gated ones need a key). */
function isProviderAvailable(
  id: WebSearchProviderId,
  keys: WebSearchProviderKeys,
): boolean {
  if (KEY_REQUIRED.has(id)) return apiKeyFor(keys, id) !== undefined
  // firecrawl / anysearch / exa-mcp all work keyless (lower limits).
  return true
}

/**
 * Build the ordered attempt chain: primary first, then usable fallbacks.
 * A provider that is not usable right now (e.g. Brave without a key) is
 * excluded from the chain entirely — including when it is the primary — so
 * the request skips straight to the next usable provider.
 */
function buildAttemptChain(
  primary: WebSearchProviderId,
  keys: WebSearchProviderKeys,
): WebSearchProviderId[] {
  const usable = FALLBACK_ORDER.filter((id) => isProviderAvailable(id, keys))
  return usable.sort((a, b) => {
    // Primary always first; the rest follow FALLBACK_ORDER.
    if (a === primary) return -1
    if (b === primary) return 1
    return FALLBACK_ORDER.indexOf(a) - FALLBACK_ORDER.indexOf(b)
  })
}

function runProvider(
  id: WebSearchProviderId,
  query: string,
  depth: 'standard' | 'deep',
  signal: AbortSignal,
  keys: WebSearchProviderKeys,
): Promise<WebSearchOutcome> {
  const apiKey = apiKeyFor(keys, id)
  switch (id) {
    case 'firecrawl':
      return searchFirecrawl(query, depth, signal, apiKey)
    case 'anysearch':
      return searchAnySearch(query, depth, signal, apiKey)
    case 'exa-mcp':
      return searchExaMcp(query, depth, signal, apiKey)
    case 'brave':
      return searchBrave(query, depth, signal, apiKey)
    case 'tavily':
      return searchTavily(query, depth, signal, apiKey)
    case 'tinyfish':
      return searchTinyfish(query, depth, signal, apiKey)
  }
}

/**
 * Execute a bounded, abortable web search through the configured provider.
 * Backwards compatible: no opts → Firecrawl (the keyless default, ADR-17).
 *
 * When the primary provider fails (rate-limited HTTP 403/429, a missing key,
 * network error, empty results), we automatically try the next usable provider
 * in priority order (Firecrawl → AnySearch → Exa MCP → Brave → Tavily →
 * Tinyfish). Key-gated providers are only ever attempted when a key is
 * configured — they are skipped from the chain when keyless. The first
 * successful provider wins, and a `[anybuff-websearch]` notice explains the
 * switch. If every usable provider fails, the error aggregates the attempts.
 */
export async function executeWebSearch(
  query: string,
  depth: 'standard' | 'deep' = 'standard',
  signal: AbortSignal = new AbortController().signal,
  opts: {
    provider?: WebSearchProviderId
    keys?: WebSearchProviderKeys
  } = {},
): Promise<WebSearchOutcome> {
  const primary = opts.provider ?? 'firecrawl'
  const keys = opts.keys

  // If the primary provider is unusable right now (Brave/Tavily/Tinyfish
  // without a key), skip it entirely and remember why for the notice.
  const primarySkippedReason = isProviderAvailable(primary, keys)
    ? null
    : `${PROVIDER_LABEL[primary]} needs an API key (add one in Settings → Web Search, ${KEY_HELP[primary]})`
  const chain = buildAttemptChain(primary, keys)

  // Each searchXxx already prefixes its errors with the provider label, so
  // aggregation stays readable (no "Tavily: Tavily …" doubling).
  const failures: string[] = []
  for (const id of chain) {
    // Each attempt gets its own fresh timeout budget combined with the
    // caller's abort signal — a slow primary must not starve the fallbacks.
    const attemptSignal = AbortSignal.any([
      signal,
      AbortSignal.timeout(WEBSEARCH_TIMEOUT_MS),
    ])
    const outcome = await runProvider(id, query, depth, attemptSignal, keys)

    if ('error' in outcome) {
      failures.push(outcome.error)
      continue
    }

    if (outcome.results.length === 0) {
      failures.push(
        `${PROVIDER_LABEL[id]} returned no results for "${query}"`,
      )
      continue
    }

    // Success on the primary provider — return as-is (backwards compatible).
    if (id === primary) return outcome

    // Success via a fallback — explain the switch. Prefer the "primary was
    // skipped" reason (missing key); otherwise list every failure so the user
    // sees why the earlier providers were passed over.
    const failureSummary =
      primarySkippedReason ??
      (failures.length > 0
        ? failures.join('; ')
        : `${PROVIDER_LABEL[primary]} failed`)
    const mode =
      !KEY_REQUIRED.has(id) && apiKeyFor(keys, id) === undefined
        ? ' (keyless)'
        : ''
    return {
      results: outcome.results,
      notice: `[anybuff-websearch] ${failureSummary}; automatically switched to ${PROVIDER_LABEL[id]}${mode}. Consider changing the default provider in Settings → Web Search.`,
    }
  }

  // Every usable provider failed.
  const allErrors = [
    ...(primarySkippedReason ? [primarySkippedReason] : []),
    ...failures,
  ]
  return {
    error: `Web search failed on all providers: ${allErrors.join(' | ')}`,
  }
}
