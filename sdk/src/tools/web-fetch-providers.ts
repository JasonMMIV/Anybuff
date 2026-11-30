/**
 * Provider page-extraction fallback for `read_url` (ADR-39).
 *
 * A local fetch (plus the local headless browser) covers almost everything,
 * but Android has no Chromium and a bot-walled or scanned page may still be
 * readable through a hosted extract API. This module is the last resort: it
 * re-fetches the URL through the providers the user already configured for
 * `web_search`, in the same spirit as ADR-17's search fallback chain.
 *
 * Policy (ADR-39): providers with a key are always allowed; keyless providers
 * (Firecrawl, Jina Reader, AnySearch) are only used when the caller opts in —
 * `read_url` does that only for obviously client-rendered pages, never for
 * PDFs or other binaries. Keys arrive through the run-options channel
 * (ADR-12) and never touch `process.env`.
 */

import type { WebSearchProviderId } from '../../../common/src/types/contracts/agent-runtime'

/** Per-provider keys, mirrored from `WebSearchOptions.keys`. */
export type WebFetchKeys = Partial<Record<WebSearchProviderId, string>>

/**
 * Providers that can render/extract a page. `jina` is not a search provider
 * (it has no `WebSearchProviderId`): it is a keyless Reader endpoint that
 * only participates in the fetch chain.
 */
export type WebFetchProviderId = WebSearchProviderId | 'jina'

export type WebFetchOptions = {
  /** Preferred provider (usually the active `web_search` provider). */
  provider?: WebSearchProviderId
  keys?: WebFetchKeys
}

export type WebFetchOutcome =
  | {
      text: string
      via: WebFetchProviderId
      title?: string
      notice?: string
      /** True when the provider body was clipped to the caller's budget. */
      truncated?: boolean
    }
  | { error: string }

const PROVIDER_TIMEOUT_MS = 25_000
const MAX_PROVIDER_BYTES = 2_000_000
const MAX_PROVIDER_TEXT_CHARS = 200_000

const USER_AGENT =
  'Mozilla/5.0 (compatible; AnyBuff/1.0; +https://github.com/anybuff)'

const PROVIDER_LABEL: Record<WebFetchProviderId, string> = {
  firecrawl: 'Firecrawl',
  jina: 'Jina Reader',
  anysearch: 'AnySearch',
  'exa-mcp': 'Exa',
  brave: 'Brave Search',
  tavily: 'Tavily',
  tinyfish: 'Tinyfish',
}

/** Attempt order when the preferred provider fails or is unavailable. */
const FETCH_ORDER: WebFetchProviderId[] = [
  'firecrawl',
  'jina',
  'anysearch',
  'exa-mcp',
  'tavily',
]

/** Providers whose extract API rejects anonymous requests. */
const KEY_REQUIRED: ReadonlySet<WebFetchProviderId> = new Set([
  'exa-mcp',
  'tavily',
])

type PageContent = { text: string; title?: string }

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function parseJson(text: string): Record<string, unknown> {
  return asRecord(JSON.parse(text) as unknown) ?? {}
}

function apiKeyFor(
  keys: WebFetchKeys | undefined,
  provider: WebFetchProviderId,
): string | undefined {
  if (provider === 'jina') return undefined
  const value = keys?.[provider]?.trim()
  return value ? value : undefined
}

function isAvailable(
  provider: WebFetchProviderId,
  keys: WebFetchKeys | undefined,
  allowKeyless: boolean,
): boolean {
  if (apiKeyFor(keys, provider)) return true
  if (KEY_REQUIRED.has(provider)) return false
  return allowKeyless
}

function buildChain(
  preferred: WebSearchProviderId | undefined,
  keys: WebFetchKeys | undefined,
  allowKeyless: boolean,
): WebFetchProviderId[] {
  const available = FETCH_ORDER.filter((provider) =>
    isAvailable(provider, keys, allowKeyless),
  )
  if (preferred && available.includes(preferred)) {
    return [
      preferred,
      ...available.filter((provider) => provider !== preferred),
    ]
  }
  return available
}

/** Read at most `maxBytes` of a response body as UTF-8 text. */
async function readLimitedText(
  response: Response,
  maxBytes = MAX_PROVIDER_BYTES,
): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let bytesRead = 0
  let text = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const remaining = maxBytes - bytesRead
      if (remaining <= 0) {
        await reader.cancel()
        break
      }
      const chunk =
        value.byteLength > remaining ? value.subarray(0, remaining) : value
      bytesRead += chunk.byteLength
      text += decoder.decode(chunk, { stream: true })
      if (chunk.byteLength < value.byteLength) {
        await reader.cancel()
        break
      }
    }
    text += decoder.decode()
    return text
  } finally {
    reader.releaseLock()
  }
}

function requestHeaders(apiKey: string | undefined): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'User-Agent': USER_AGENT,
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
  }
}

async function assertOk(response: Response): Promise<void> {
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${response.statusText}`)
  }
}

/** Firecrawl `/v2/scrape` — markdown of the rendered page (keyless capable). */
async function fetchFirecrawl(
  url: string,
  signal: AbortSignal,
  apiKey: string | undefined,
): Promise<PageContent> {
  const response = await fetch('https://api.firecrawl.dev/v2/scrape', {
    method: 'POST',
    signal,
    headers: requestHeaders(apiKey),
    body: JSON.stringify({
      url,
      formats: ['markdown'],
      onlyMainContent: true,
    }),
  })
  await assertOk(response)
  const payload = parseJson(await readLimitedText(response))
  const data = asRecord(payload.data) ?? payload
  const text =
    asString(data.markdown) ??
    asString(data.content) ??
    asString(payload.markdown)
  if (!text) throw new Error('the provider returned an empty page')
  const metadata = asRecord(data.metadata) ?? asRecord(payload.metadata)
  return { text, title: asString(metadata?.title) }
}

/** Jina Reader — `GET https://r.jina.ai/<url>`, keyless, browser rendering. */
async function fetchJina(
  url: string,
  signal: AbortSignal,
): Promise<PageContent> {
  const response = await fetch(`https://r.jina.ai/${url}`, {
    method: 'GET',
    signal,
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'text/plain',
      'X-Respond-With': 'markdown',
    },
  })
  await assertOk(response)
  const text = (await readLimitedText(response)).trim()
  if (!text) throw new Error('the provider returned an empty page')
  return { text }
}

/** AnySearch `/v1/extract` (keyless capable, Bearer key raises the quota). */
async function fetchAnySearch(
  url: string,
  signal: AbortSignal,
  apiKey: string | undefined,
): Promise<PageContent> {
  const response = await fetch('https://api.anysearch.com/v1/extract', {
    method: 'POST',
    signal,
    headers: requestHeaders(apiKey),
    body: JSON.stringify({ url }),
  })
  await assertOk(response)
  const payload = parseJson(await readLimitedText(response))
  if (typeof payload.code === 'number' && payload.code !== 0) {
    const message = String(payload.message ?? 'unknown error')
    const requestId = String(payload.request_id ?? '').trim()
    throw new Error(
      `${message}${requestId ? ` (request_id: ${requestId})` : ''}`,
    )
  }
  const data = asRecord(payload.data) ?? payload
  const text =
    asString(data.content) ?? asString(data.text) ?? asString(payload.content)
  if (!text) throw new Error('the provider returned an empty page')
  return { text, title: asString(data.title) }
}

/** Exa `/contents` — requires an `x-api-key`. */
async function fetchExa(
  url: string,
  signal: AbortSignal,
  apiKey: string | undefined,
): Promise<PageContent> {
  if (!apiKey) throw new Error('needs an API key')
  const response = await fetch('https://api.exa.ai/contents', {
    method: 'POST',
    signal,
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT,
      'x-api-key': apiKey,
    },
    body: JSON.stringify({
      urls: [url],
      text: { maxCharacters: 100_000 },
    }),
  })
  await assertOk(response)
  const payload = parseJson(await readLimitedText(response))
  const results = Array.isArray(payload.results) ? payload.results : []
  const first = asRecord(results[0])
  const text = asString(first?.text) ?? asString(first?.content)
  if (!text) throw new Error('the provider returned an empty page')
  return { text, title: asString(first?.title) }
}

/** Tavily `/extract` — requires a Bearer key. */
async function fetchTavily(
  url: string,
  signal: AbortSignal,
  apiKey: string | undefined,
): Promise<PageContent> {
  if (!apiKey) throw new Error('needs an API key')
  const response = await fetch('https://api.tavily.com/extract', {
    method: 'POST',
    signal,
    headers: requestHeaders(apiKey),
    body: JSON.stringify({ urls: [url], extract_depth: 'basic' }),
  })
  await assertOk(response)
  const payload = parseJson(await readLimitedText(response))
  const results = Array.isArray(payload.results) ? payload.results : []
  const first = asRecord(results[0])
  const text = asString(first?.raw_content) ?? asString(first?.content)
  if (!text) throw new Error('the provider returned an empty page')
  return { text, title: asString(first?.title) }
}

function runProvider(
  provider: WebFetchProviderId,
  url: string,
  signal: AbortSignal,
  apiKey: string | undefined,
): Promise<PageContent> {
  switch (provider) {
    case 'firecrawl':
      return fetchFirecrawl(url, signal, apiKey)
    case 'jina':
      return fetchJina(url, signal)
    case 'anysearch':
      return fetchAnySearch(url, signal, apiKey)
    case 'exa-mcp':
      return fetchExa(url, signal, apiKey)
    case 'tavily':
      return fetchTavily(url, signal, apiKey)
    case 'brave':
    case 'tinyfish':
      return Promise.reject(
        new Error('this provider has no page-extraction API'),
      )
  }
}

function clipText(
  text: string,
  maxChars: number,
): { text: string; truncated: boolean } {
  const bounded =
    text.length > MAX_PROVIDER_TEXT_CHARS
      ? text.slice(0, MAX_PROVIDER_TEXT_CHARS)
      : text
  if (bounded.length <= maxChars) return { text: bounded, truncated: false }
  return {
    text: `${bounded.slice(0, maxChars).trimEnd()}\n\n[Content truncated]`,
    truncated: true,
  }
}

/**
 * Try each usable provider in order and return the first page body.
 *
 * A successful non-primary provider carries a `[anybuff-webfetch]` notice so
 * the model (and the user) can see that the answer came from a fallback.
 */
export async function fetchViaProviderChain({
  url,
  keys,
  allowKeyless,
  preferred,
  maxChars,
  signal,
}: {
  url: string
  keys?: WebFetchKeys
  /** Allow providers that work without a key (SPA fallback only). */
  allowKeyless: boolean
  preferred?: WebSearchProviderId
  maxChars: number
  signal?: AbortSignal
}): Promise<WebFetchOutcome> {
  const chain = buildChain(preferred, keys, allowKeyless)
  if (chain.length === 0) {
    return {
      error:
        'No page-extraction provider is available. Add a Firecrawl, Jina, AnySearch, Exa, or Tavily key in Settings → Web Search.',
    }
  }

  const failures: string[] = []
  for (const [index, provider] of chain.entries()) {
    if (signal?.aborted) {
      return { error: 'Cancelled: the run was aborted by the user.' }
    }
    const attemptSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(PROVIDER_TIMEOUT_MS)])
      : AbortSignal.timeout(PROVIDER_TIMEOUT_MS)
    try {
      const page = await runProvider(
        provider,
        url,
        attemptSignal,
        apiKeyFor(keys, provider),
      )
      const clipped = clipText(page.text, maxChars)
      const title = page.title
      if (index === 0) {
        return { ...clipped, via: provider, ...(title ? { title } : {}) }
      }
      const mode = apiKeyFor(keys, provider) ? '' : ' (keyless)'
      const notice =
        `[anybuff-webfetch] ${failures.join('; ')}; ` +
        `automatically switched to ${PROVIDER_LABEL[provider]}${mode}.`
      console.warn(notice)
      return { ...clipped, via: provider, ...(title ? { title } : {}), notice }
    } catch (error) {
      if (signal?.aborted) {
        return { error: 'Cancelled: the run was aborted by the user.' }
      }
      failures.push(
        `${PROVIDER_LABEL[provider]}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
  }

  return {
    error: `Page extraction failed on all providers: ${failures.join(' | ')}`,
  }
}
