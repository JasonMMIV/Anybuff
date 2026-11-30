import { describe, expect, it } from 'bun:test'

import { readUrl, type ReadUrlRenderPage } from '../tools/read-url'

import { buildMinimalPdf } from './helpers/pdf-fixture'

import type { WebFetchOptions } from '../tools/web-fetch-providers'
import type { WebSearchProviderId } from '../../../common/src/types/contracts/agent-runtime'

const SPA_SHELL = `<!doctype html>
<html>
  <head>
    <title>Client App</title>
    <script src="/static/chunk-one.js"></script>
    <script src="/static/chunk-two.js"></script>
  </head>
  <body><div id="root"></div></body>
</html>`

const RENDERED_PAGE = `<html><body><article><h1>Rendered Answer</h1>${'<p>Client-side rendered paragraph with the real answer.</p>'.repeat(
  40,
)}</article></body></html>`

async function readValue({
  body,
  contentType,
  webFetch,
  renderPage,
  escalate,
}: {
  body: string | Uint8Array
  contentType: string
  webFetch?: WebFetchOptions
  renderPage?: ReadUrlRenderPage
  escalate?: Parameters<typeof readUrl>[0]['escalate']
}) {
  const result = await readUrl({
    url: 'https://example.com/page',
    fetch: async () =>
      new Response(body, {
        status: 200,
        headers: { 'content-type': contentType },
      }),
    renderPage:
      renderPage ?? (async () => ({ error: 'headless disabled in tests' })),
    escalate:
      escalate ?? (async () => ({ error: 'escalation disabled in tests' })),
    ...(webFetch ? { webFetch } : {}),
  })
  return result[0].value
}

describe('readUrl PDF support', () => {
  it('extracts text from a PDF served as application/pdf', async () => {
    const value = await readValue({
      body: buildMinimalPdf('AnyBuff reads PDF sources'),
      contentType: 'application/pdf',
    })

    expect('errorMessage' in value).toBe(false)
    if ('errorMessage' in value) return
    expect(value.via).toBe('pdf')
    expect(value.pages).toBe(1)
    expect(value.text).toContain('AnyBuff reads PDF sources')
  })

  it('detects PDFs by magic bytes when the content type lies', async () => {
    const value = await readValue({
      body: buildMinimalPdf('Mislabelled PDF body'),
      contentType: 'application/octet-stream',
    })

    expect('errorMessage' in value).toBe(false)
    if ('errorMessage' in value) return
    expect(value.via).toBe('pdf')
    expect(value.text).toContain('Mislabelled PDF body')
  })

  it('does not send PDFs to keyless providers', async () => {
    let escalated = false
    const value = await readValue({
      body: new TextEncoder().encode('%PDF-1.4 not a real document'),
      contentType: 'application/pdf',
      escalate: async () => {
        escalated = true
        return { text: 'provider text', via: 'firecrawl' }
      },
    })

    expect(escalated).toBe(false)
    expect('errorMessage' in value).toBe(true)
    if (!('errorMessage' in value)) return
    expect(value.errorMessage).toContain('Settings → Web Search')
  })

  it('falls back to a keyed provider when local PDF parsing fails', async () => {
    const value = await readValue({
      body: new TextEncoder().encode('%PDF-1.4 not a real document'),
      contentType: 'application/pdf',
      webFetch: { provider: 'firecrawl', keys: { firecrawl: 'fc-test' } },
      escalate: async () => ({
        text: 'OCR text from provider',
        via: 'firecrawl',
      }),
    })

    expect('errorMessage' in value).toBe(false)
    if ('errorMessage' in value) return
    expect(value.via).toBe('firecrawl')
    expect(value.text).toContain('OCR text from provider')
  })
})

describe('readUrl binary handling', () => {
  it('explains unsupported binaries instead of failing generically', async () => {
    const value = await readValue({
      body: new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]),
      contentType: 'application/zip',
    })

    expect('errorMessage' in value).toBe(true)
    if (!('errorMessage' in value)) return
    expect(value.errorMessage).toContain('Unsupported content type')
    expect(value.errorMessage).toContain('PDF')
  })

  it('never sends non-PDF binaries to a provider, key or not', async () => {
    let escalated = false
    const value = await readValue({
      body: new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
      contentType: 'application/zip',
      webFetch: { keys: { firecrawl: 'fc-test' } },
      escalate: async () => {
        escalated = true
        return { error: 'should not run' }
      },
    })

    expect(escalated).toBe(false)
    expect('errorMessage' in value).toBe(true)
  })
})

describe('readUrl client-rendered pages', () => {
  it('re-renders an obvious SPA shell with the local browser', async () => {
    const value = await readValue({
      body: SPA_SHELL,
      contentType: 'text/html',
      renderPage: async () => ({ html: RENDERED_PAGE, truncated: false }),
    })

    expect('errorMessage' in value).toBe(false)
    if ('errorMessage' in value) return
    expect(value.via).toBe('headless')
    expect(value.text).toContain('Client-side rendered paragraph')
  })

  it('escalates to a keyed provider when no browser can render', async () => {
    const calls: Array<{
      allowKeyless: boolean
      provider?: WebSearchProviderId
    }> = []
    const value = await readValue({
      body: SPA_SHELL,
      contentType: 'text/html',
      webFetch: { provider: 'firecrawl', keys: { firecrawl: 'fc-test' } },
      escalate: async (params) => {
        calls.push({
          allowKeyless: params.allowKeyless,
          provider: params.preferred,
        })
        return { text: 'Provider-rendered answer', via: 'firecrawl' }
      },
    })

    expect('errorMessage' in value).toBe(false)
    if ('errorMessage' in value) return
    expect(calls).toHaveLength(1)
    expect(calls[0]?.allowKeyless).toBe(true)
    expect(calls[0]?.provider).toBe('firecrawl')
    expect(value.via).toBe('firecrawl')
    expect(value.text).toContain('Provider-rendered answer')
  })

  it('leaves static short pages alone even when keys are configured', async () => {
    let escalated = false
    const value = await readValue({
      body: '<html><body><p>A short but complete static page.</p></body></html>',
      contentType: 'text/html',
      webFetch: { keys: { firecrawl: 'fc-test' } },
      escalate: async () => {
        escalated = true
        return { text: 'should not run', via: 'firecrawl' }
      },
    })

    expect(escalated).toBe(false)
    expect('errorMessage' in value).toBe(false)
    if ('errorMessage' in value) return
    expect(value.via).toBe('http')
  })
})
