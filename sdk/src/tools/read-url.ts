import {
  renderWithHeadlessBrowser,
  type HeadlessRenderResult,
} from './headless-browser'
import { extractPdfText, hasPdfMagicBytes, isPdfContentType } from './pdf-text'
import { assertUrlAllowed, type HostLookup } from './ssrf'
import {
  fetchViaProviderChain,
  type WebFetchOptions,
  type WebFetchOutcome,
} from './web-fetch-providers'

import type { CodebuffToolOutput } from '../../../common/src/tools/list'

const DEFAULT_MAX_CHARS = 20_000
const MAX_RESPONSE_BYTES = 2_000_000
/** PDFs are legitimately bigger than a web page: OmniChat uses the same 16 MB. */
const PDF_MAX_RESPONSE_BYTES = 16_000_000
const FETCH_TIMEOUT_MS = 20_000
const MAX_REDIRECTS = 5
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
/** Below this, an HTML page is "thin" enough to suspect client-side rendering. */
const SHELL_TEXT_THRESHOLD = 800
/**
 * A rendered page below this produced essentially nothing (login wall, JS
 * error, or a challenge page), so a provider may still be worth a try.
 * Anything above it is real rendered content and stays local.
 */
const RENDERED_TEXT_THRESHOLD = 50
const USER_AGENT =
  'Mozilla/5.0 (compatible; CodebuffResearchBot/1.0; +https://codebuff.com)'

type ReadUrlOutput = CodebuffToolOutput<'read_url'>
type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>

export type ReadUrlRenderPage = (params: {
  url: string
  signal?: AbortSignal
}) => Promise<HeadlessRenderResult>

export type ReadUrlEscalate = typeof fetchViaProviderChain

function errorResult(
  url: string | undefined,
  errorMessage: string,
): ReadUrlOutput {
  return [{ type: 'json', value: { ...(url ? { url } : {}), errorMessage } }]
}

function getHeader(headers: Headers, name: string): string | undefined {
  return headers.get(name) ?? undefined
}

async function readResponseBytes(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  const contentLength = getHeader(response.headers, 'content-length')
  if (contentLength && Number(contentLength) > maxBytes) {
    throw new Error(`Response is too large (${contentLength} bytes)`)
  }

  if (!response.body) {
    const buffer = await response.arrayBuffer()
    if (buffer.byteLength > maxBytes) {
      throw new Error(`Response is too large (${buffer.byteLength} bytes)`)
    }
    return new Uint8Array(buffer)
  }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue

    totalBytes += value.byteLength
    if (totalBytes > maxBytes) {
      await reader.cancel()
      throw new Error(`Response exceeded ${maxBytes} bytes`)
    }
    chunks.push(value)
  }

  const body = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }

  return body
}

function decodeText(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes)
}

function decodeHtmlEntities(text: string): string {
  const namedEntities: Record<string, string> = {
    amp: '&',
    apos: "'",
    copy: '(c)',
    hellip: '...',
    gt: '>',
    lt: '<',
    mdash: '-',
    middot: '*',
    nbsp: ' ',
    ndash: '-',
    quot: '"',
    rsquo: "'",
  }

  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (entity, body) => {
    if (body[0] === '#') {
      const isHex = body[1]?.toLowerCase() === 'x'
      const value = Number.parseInt(body.slice(isHex ? 2 : 1), isHex ? 16 : 10)
      return Number.isFinite(value) && value >= 0 && value <= 0x10ffff
        ? String.fromCodePoint(value)
        : entity
    }
    return namedEntities[body] ?? entity
  })
}

function normalizeText(text: string): string {
  return text
    .replace(/\r/g, '')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n')
    .trim()
}

function extractFirstMatch(html: string, pattern: RegExp): string | undefined {
  const match = html.match(pattern)
  if (!match?.[1]) return undefined
  return normalizeText(decodeHtmlEntities(stripTags(match[1])))
}

function stripTags(html: string): string {
  return html.replace(/<[^>]*>/g, ' ')
}

function removeElement(html: string, tagName: string): string {
  return html.replace(
    new RegExp(`<${tagName}\\b[^>]*>[\\s\\S]*?<\\/${tagName}>`, 'gi'),
    '\n',
  )
}

function extractElementContents(html: string, tagName: string): string[] {
  const matches = html.matchAll(
    new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'gi'),
  )
  return Array.from(matches, (match) => match[1]).filter(Boolean)
}

function selectReadableHtml(html: string): string {
  const articleCandidates = extractElementContents(html, 'article')
  if (articleCandidates.length > 0) {
    return articleCandidates.reduce((best, candidate) =>
      stripTags(candidate).length > stripTags(best).length ? candidate : best,
    )
  }

  const mainCandidates = extractElementContents(html, 'main')
  if (mainCandidates.length > 0) {
    return mainCandidates.reduce((best, candidate) =>
      stripTags(candidate).length > stripTags(best).length ? candidate : best,
    )
  }

  return html
}

function extractMetaContent(html: string, name: string): string | undefined {
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const patterns = [
    new RegExp(
      `<meta\\b(?=[^>]*(?:name|property)=["']${escapedName}["'])(?=[^>]*content=["']([^"']*)["'])[^>]*>`,
      'i',
    ),
    new RegExp(
      `<meta\\b(?=[^>]*content=["']([^"']*)["'])(?=[^>]*(?:name|property)=["']${escapedName}["'])[^>]*>`,
      'i',
    ),
  ]

  for (const pattern of patterns) {
    const match = html.match(pattern)
    if (match?.[1]) return normalizeText(decodeHtmlEntities(match[1]))
  }
  return undefined
}

function extractHtml(
  html: string,
  { preferReadableRegion = true }: { preferReadableRegion?: boolean } = {},
): {
  title?: string
  description?: string
  text: string
} {
  const title = extractFirstMatch(html, /<title\b[^>]*>([\s\S]*?)<\/title>/i)
  const description =
    extractMetaContent(html, 'description') ??
    extractMetaContent(html, 'og:description')

  let readable = html
    .replace(/<!--[\s\S]*?-->/g, '\n')
    .replace(/<!doctype[^>]*>/gi, '\n')

  for (const tagName of [
    'script',
    'style',
    'svg',
    'canvas',
    'iframe',
    'noscript',
    'nav',
    'header',
    'footer',
    'form',
    'button',
    'select',
  ]) {
    readable = removeElement(readable, tagName)
  }

  if (preferReadableRegion) readable = selectReadableHtml(readable)

  readable = readable
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(
      /<\/(p|div|section|article|main|aside|li|tr|td|th|h[1-6]|blockquote|pre)>/gi,
      '\n',
    )
    .replace(/<(li|tr|h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<[^>]*>/g, '')

  const text = normalizeText(decodeHtmlEntities(readable))
  return { title, description, text }
}

function extractMarkdownFrontmatter(body: string): {
  title?: string
  description?: string
  text: string
} {
  const match = body.match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n?/)
  if (!match) {
    return { text: normalizeText(decodeHtmlEntities(body)) }
  }

  const frontmatter = match[1]
  const getValue = (key: 'title' | 'description') => {
    const valueMatch = frontmatter.match(
      new RegExp(`^${key}:\\s*(?:"([^"]*)"|'([^']*)'|(.+))\\s*$`, 'm'),
    )
    return normalizeText(
      decodeHtmlEntities(
        valueMatch?.[1] ?? valueMatch?.[2] ?? valueMatch?.[3] ?? '',
      ),
    )
  }

  return {
    title: getValue('title') || undefined,
    description: getValue('description') || undefined,
    text: normalizeText(decodeHtmlEntities(body.slice(match[0].length))),
  }
}

function isJsonContentType(contentType: string): boolean {
  return (
    contentType.includes('application/json') || contentType.includes('+json')
  )
}

function isMarkdownContentType(contentType: string): boolean {
  return contentType.includes('text/markdown')
}

function isSupportedContentType(contentType: string): boolean {
  return /^(text\/|application\/(json|[^;\s/]+\+json|xhtml\+xml|xml|rss\+xml|atom\+xml)\b)/i.test(
    contentType,
  )
}

function isHtmlContentType(contentType: string): boolean {
  return (
    contentType.includes('text/html') ||
    contentType.includes('application/xhtml')
  )
}

function extractTextByContentType(
  contentType: string,
  body: string,
): {
  title?: string
  description?: string
  text: string
} {
  const lowerContentType = contentType.toLowerCase()

  if (isHtmlContentType(lowerContentType)) {
    return extractHtml(body)
  }

  if (isJsonContentType(lowerContentType)) {
    try {
      return { text: JSON.stringify(JSON.parse(body), null, 2) }
    } catch {
      return { text: normalizeText(body) }
    }
  }

  if (isMarkdownContentType(lowerContentType)) {
    return extractMarkdownFrontmatter(body)
  }

  return { text: normalizeText(body) }
}

/**
 * Is this HTML just a client-rendered shell?
 *
 * Conservative on purpose: two signals must line up (a script-driven page and
 * a near-empty body) before we spend a browser launch. A short static page
 * with no scripts — the common doc landing page — never matches.
 */
export function looksLikeClientRenderedShell(
  html: string,
  extractedText: string,
): boolean {
  if (extractedText.trim().length >= SHELL_TEXT_THRESHOLD) return false

  const scriptCount = (html.match(/<script\b/gi) ?? []).length
  if (scriptCount < 2) return false

  const hasAppRoot = /id=["'](?:root|app|__next|__nuxt|___gatsby)["']/i.test(
    html,
  )
  const needsJavaScript =
    /<noscript\b[^>]*>[\s\S]{0,400}?(?:enable|turn on|require[sd]?)\s+javascript/i.test(
      html,
    )
  const heavyAppShell = html.length >= 20_000

  return hasAppRoot || needsJavaScript || heavyAppShell
}

function truncateText(
  text: string,
  maxChars: number,
): {
  text: string
  truncated: boolean
} {
  if (text.length <= maxChars) {
    return { text, truncated: false }
  }
  return {
    text: `${text.slice(0, maxChars).trimEnd()}\n\n[Content truncated]`,
    truncated: true,
  }
}

function hasProviderKeys(keys: WebFetchOptions['keys']): boolean {
  return Boolean(keys && Object.keys(keys).length > 0)
}

function describeEscalationFailure(failure: WebFetchOutcome | null): string {
  return failure && 'error' in failure
    ? ` Provider extraction failed: ${failure.error}`
    : ''
}

export async function readUrl({
  url,
  max_chars = DEFAULT_MAX_CHARS,
  fetch: fetchImpl = globalThis.fetch,
  lookupHost,
  resolveDns = fetchImpl === globalThis.fetch,
  signal,
  webFetch,
  renderPage = renderWithHeadlessBrowser,
  escalate = fetchViaProviderChain,
}: {
  url: string
  max_chars?: number
  fetch?: FetchLike
  /** Override hostname resolution (defaults to node:dns). */
  lookupHost?: HostLookup
  /**
   * Whether to DNS-resolve hostnames for SSRF checks. Defaults to true only
   * when using the real global fetch; a caller-supplied fetch (e.g. a test
   * stub) skips resolution but IP-literal hosts are still rejected.
   */
  resolveDns?: boolean
  /** External abort (e.g. user interrupt); cancels the fetch mid-flight. */
  signal?: AbortSignal
  /** Provider config for the extract escalation (ADR-39). */
  webFetch?: WebFetchOptions
  /** Injectable headless renderer (tests). */
  renderPage?: ReadUrlRenderPage
  /** Injectable provider extractor (tests). */
  escalate?: ReadUrlEscalate
}): Promise<ReadUrlOutput> {
  if (signal?.aborted) {
    return errorResult(url, 'Cancelled: the run was aborted by the user.')
  }

  let parsedUrl: URL
  try {
    parsedUrl = new URL(url)
  } catch {
    return errorResult(url, 'Invalid URL')
  }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  const onExternalAbort = () => controller.abort()
  signal?.addEventListener('abort', onExternalAbort, { once: true })

  try {
    // Follow redirects manually so every hop is re-validated against the SSRF
    // policy — a public URL must not be able to 30x its way to an internal one.
    let currentUrl = parsedUrl
    let response: Response
    for (let redirects = 0; ; redirects++) {
      try {
        // NOTE: this resolves the hostname for validation; `fetch` resolves it
        // again independently, so a short-TTL attacker domain could rebind
        // between the two (DNS-rebinding TOCTOU). Fully closing that needs
        // IP-pinning (an undici dispatcher), which Bun's fetch ignores, so it's
        // an accepted residual gap — the common literal/internal-host vectors
        // are still blocked.
        await assertUrlAllowed(currentUrl, { lookupHost, resolveDns })
      } catch (error) {
        return errorResult(
          url,
          error instanceof Error ? error.message : 'Blocked URL',
        )
      }

      response = await fetchImpl(currentUrl.toString(), {
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          accept:
            'text/html,application/xhtml+xml,application/json,text/plain;q=0.9,application/pdf;q=0.8,*/*;q=0.7',
          'accept-language': 'en-US,en;q=0.9',
          'user-agent': USER_AGENT,
        },
      })

      if (!REDIRECT_STATUSES.has(response.status)) {
        break
      }

      const location = getHeader(response.headers, 'location')
      if (!location) {
        break
      }
      if (redirects >= MAX_REDIRECTS) {
        return errorResult(url, `Too many redirects (>${MAX_REDIRECTS})`)
      }
      try {
        currentUrl = new URL(location, currentUrl)
      } catch {
        return errorResult(url, `Invalid redirect location: ${location}`)
      }
    }

    if (!response.ok) {
      return errorResult(
        url,
        `Failed to fetch URL: ${response.status} ${response.statusText}`,
      )
    }

    const contentType = (
      getHeader(response.headers, 'content-type') ?? ''
    ).trim()
    const finalUrl = response.url || currentUrl.toString()
    const keys = webFetch?.keys
    const providerKeys = hasProviderKeys(keys)
    const pdfByHeader = isPdfContentType(contentType)
    const unsupportedType =
      Boolean(contentType) && !isSupportedContentType(contentType)

    // A PDF clearly labelled as such gets the large budget; an unlabelled (or
    // octet-stream) body gets it too because servers routinely mislabel PDFs
    // and the magic byte decides. Everything else stays at the web-page
    // budget so a stray archive is not downloaded in full.
    const bodyCap =
      pdfByHeader || !contentType || contentType === 'application/octet-stream'
        ? PDF_MAX_RESPONSE_BYTES
        : MAX_RESPONSE_BYTES
    const bytes = await readResponseBytes(response, bodyCap)
    const looksPdf = pdfByHeader || hasPdfMagicBytes(bytes)

    let text = ''
    let via = 'http'
    let pages: number | undefined
    let notice: string | undefined
    let title: string | undefined
    let description: string | undefined
    let extractedTruncated = false

    if (looksPdf) {
      const extracted = await extractPdfText(bytes, { maxChars: max_chars })
      if ('text' in extracted) {
        text = extracted.text
        via = 'pdf'
        pages = extracted.pages
        notice = extracted.notice
        extractedTruncated = extracted.truncated
      } else {
        // Scanned/encrypted PDFs only become readable through a provider that
        // can OCR or re-render them; that costs the URL's privacy, so it is
        // gated on a configured key.
        const fallback = providerKeys
          ? await escalate({
              url: finalUrl,
              keys,
              allowKeyless: false,
              preferred: webFetch?.provider,
              maxChars: max_chars,
              signal,
            })
          : null
        if (fallback && 'text' in fallback) {
          text = fallback.text
          via = fallback.via
          notice = fallback.notice ?? extracted.error
        } else {
          return errorResult(
            url,
            `${extracted.error}${describeEscalationFailure(fallback)}${
              providerKeys
                ? ''
                : ' Add a Firecrawl or Jina API key in Settings → Web Search to read PDFs through a provider.'
            }`,
          )
        }
      }
    } else if (unsupportedType) {
      // Non-PDF binaries (archives, images, executables) have no textual
      // representation worth sending to a provider — say so plainly instead
      // of leaking the URL for a result nobody can use.
      return errorResult(
        url,
        `Unsupported content type: ${contentType || 'unknown'} (${bytes.byteLength} bytes). read_url can read HTML, text, JSON, XML, Markdown, and PDF.`,
      )
    } else {
      const body = decodeText(bytes)
      const isHtml =
        isHtmlContentType(contentType) ||
        (!contentType && /<html[\s>]/i.test(body))
      const extracted = isHtml
        ? extractHtml(body)
        : extractTextByContentType(contentType, body)
      title = extracted.title
      description = extracted.description
      text = extracted.text

      if (isHtml && looksLikeClientRenderedShell(body, text)) {
        // Local renderer first: it keeps the URL on the machine. Only when it
        // is missing (Android) or still yields a shell do we consider a
        // provider.
        const rendered = await renderPage({ url: finalUrl, signal })
        if ('html' in rendered) {
          let renderedPage = extractHtml(rendered.html)
          // A canvas/dashboard app often has an empty <main> while the real
          // text lives in sibling toolbars: retry from the whole document
          // before concluding the render failed.
          if (renderedPage.text.length < RENDERED_TEXT_THRESHOLD) {
            const wholePage = extractHtml(rendered.html, {
              preferReadableRegion: false,
            })
            if (wholePage.text.length > renderedPage.text.length) {
              renderedPage = wholePage
            }
          }
          if (renderedPage.text.length > text.length) {
            text = renderedPage.text
            title = renderedPage.title ?? title
            description = renderedPage.description ?? description
            via = 'headless'
            extractedTruncated = extractedTruncated || rendered.truncated
          }
        }

        // Local rendering wins when it produced real content; a provider is
        // only worth the privacy cost when the browser was unavailable or
        // the render itself came back empty.
        const usedHeadless = via === 'headless'
        if (!usedHeadless || text.trim().length < RENDERED_TEXT_THRESHOLD) {
          const fallback = await escalate({
            url: finalUrl,
            keys,
            // The page is an obvious client-rendered shell: this is exactly
            // the case where keyless rendering providers are allowed.
            allowKeyless: true,
            preferred: webFetch?.provider,
            maxChars: max_chars,
            signal,
          })
          if ('text' in fallback) {
            text = fallback.text
            via = fallback.via
            notice = fallback.notice
            extractedTruncated =
              extractedTruncated || Boolean(fallback.truncated)
            if (fallback.title) title = title ?? fallback.title
          } else {
            // Surface why the page is still nearly empty (login wall, JS
            // error, provider outage) instead of returning a silent shell.
            notice = `[anybuff-webfetch] ${fallback.error}`
          }
        }
      }
    }

    const truncated = truncateText(text, max_chars)
    if (!truncated.text) {
      return errorResult(url, 'No readable text found at URL')
    }

    return [
      {
        type: 'json',
        value: {
          url,
          finalUrl,
          status: response.status,
          ...(contentType ? { contentType } : {}),
          ...(title ? { title } : {}),
          ...(description ? { description } : {}),
          text: truncated.text,
          truncated: truncated.truncated || extractedTruncated,
          via,
          ...(pages !== undefined ? { pages } : {}),
          ...(notice ? { notice } : {}),
        },
      },
    ]
  } catch (error) {
    const isAbort = error instanceof Error && error.name === 'AbortError'
    return errorResult(
      url,
      isAbort
        ? signal?.aborted
          ? 'Cancelled: the run was aborted by the user.'
          : `Timed out after ${FETCH_TIMEOUT_MS} ms`
        : error instanceof Error
          ? error.message
          : 'Unknown error',
    )
  } finally {
    clearTimeout(timeout)
    signal?.removeEventListener('abort', onExternalAbort)
  }
}
