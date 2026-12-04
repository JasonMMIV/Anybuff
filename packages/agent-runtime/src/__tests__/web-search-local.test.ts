import { describe, expect, test } from 'bun:test'

import { handleWebSearch } from '../tools/handlers/tool/web-search'
import { extractSubagentContextParams } from '../tools/handlers/tool/spawn-agent-utils'

/** Mock fetch that routes by URL (and optionally request body) and captures calls. */
function mockFetchByUrl(
  routes: Array<{
    match: (url: string, init?: RequestInit) => boolean
    respond: (init?: RequestInit) => Response | Promise<Response>
  }>,
): { captured: { url: string; init?: RequestInit }[]; restore: () => void } {
  const originalFetch = globalThis.fetch
  const captured: { url: string; init?: RequestInit }[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url
    captured.push({ url, init })
    for (const route of routes) {
      if (route.match(url, init)) return route.respond(init)
    }
    throw new Error(`No mock route for ${url}`)
  }) as unknown as typeof fetch
  return {
    captured,
    restore: () => {
      globalThis.fetch = originalFetch
    },
  }
}

const jsonResponse = (body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    headers: { 'content-type': 'application/json', ...headers },
  })

const logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

const makeParams = (
  input: Record<string, unknown>,
  overrides: Partial<Parameters<typeof handleWebSearch>[0]> = {},
) => ({
  previousToolCallFinished: Promise.resolve(),
  toolCall: {
    toolCallId: 't1',
    toolName: 'web_search' as const,
    input,
  } as any,
  logger: logger as any,
  signal: new AbortController().signal,
  agentStepId: 'step-1',
  clientSessionId: 'session-1',
  fingerprintId: 'fp-1',
  repoId: undefined,
  userInputId: 'input-1',
  userId: undefined,
  ...overrides,
})

const FIRECRAWL_OK = () =>
  jsonResponse({
    success: true,
    data: {
      web: [
        { url: 'https://example.com/a', title: 'A', description: 'desc a' },
      ],
    },
  })

const ANYSEARCH_OK = () =>
  jsonResponse({
    code: 0,
    message: 'success',
    request_id: 'req-1',
    data: {
      results: [
        {
          title: 'AS One',
          url: 'https://example.com/as1',
          snippet: 'any search one',
        },
      ],
    },
  })

const EXA_TEXT = `
Title: Exa Result One
URL: https://example.com/exa1
Published: 2026-01-01
Author: Someone
Highlights:
A highlight about the result.
---
Title: Exa Result Two
URL: https://example.com/exa2
Published: N/A
Author: N/A
Text:
Second body text.
`.trim()

/** Routes an Exa MCP session: initialize, initialized notification, tools/call. */
function exaMcpRoute(toolCallResponse: (init?: RequestInit) => Response) {
  return {
    match: (url: string) => url.includes('mcp.exa.ai'),
    respond: (init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body ?? '{}')) as {
        method?: string
      }
      if (payload.method === 'initialize') {
        return jsonResponse(
          {
            jsonrpc: '2.0',
            id: 1,
            result: {
              protocolVersion: '2025-06-18',
              capabilities: {},
              serverInfo: { name: 'exa', version: '1.0.0' },
            },
          },
          { 'mcp-session-id': 'sess-1' },
        )
      }
      if (payload.method === 'notifications/initialized') {
        return new Response(null, { status: 202 })
      }
      return toolCallResponse(init)
    },
  }
}

describe('web_search (fetch + guards)', () => {
  test('url branch refuses private/loopback targets (SSRF guard)', async () => {
    const { output } = await handleWebSearch(
      makeParams({ url: 'http://127.0.0.1:8080/secret' }),
    )
    const value = (output[0] as any).value
    expect(String(value.errorMessage)).toMatch(/non-public/i)
  })

  test('requires query or url', async () => {
    const { output } = await handleWebSearch(makeParams({}))
    const value = (output[0] as any).value
    expect(String(value.errorMessage)).toMatch(/query or url/i)
  })
})

describe('web_search providers', () => {
  test('no webSearch option defaults to keyless Firecrawl', async () => {
    const m = mockFetchByUrl([
      { match: (url) => url.includes('api.firecrawl.dev'), respond: FIRECRAWL_OK },
    ])
    try {
      const { output } = await handleWebSearch(makeParams({ query: 'test' }))
      const value = (output[0] as any).value
      expect(value.result).toContain('1. A')
      expect(value.result).toContain('Source: https://example.com/a')
      expect(value.notice).toBeUndefined()
      expect(m.captured[0].url).toContain('api.firecrawl.dev')
      expect(m.captured[0].init?.headers).not.toHaveProperty('Authorization')
    } finally {
      m.restore()
    }
  })

  test('firecrawl sends Bearer header when a key is configured', async () => {
    const m = mockFetchByUrl([
      { match: (url) => url.includes('api.firecrawl.dev'), respond: FIRECRAWL_OK },
    ])
    try {
      const { output } = await handleWebSearch(
        makeParams(
          { query: 'test' },
          { webSearch: { provider: 'firecrawl', keys: { firecrawl: 'fc-test' } } },
        ),
      )
      expect((output[0] as any).value.result).toContain('1. A')
      expect(
        (m.captured[0].init?.headers as Record<string, string>).Authorization,
      ).toBe('Bearer fc-test')
    } finally {
      m.restore()
    }
  })

  test('firecrawl parses web results first, then news as top-up', async () => {
    const m = mockFetchByUrl([
      {
        match: (url) => url.includes('api.firecrawl.dev'),
        respond: () =>
          jsonResponse({
            success: true,
            data: {
              web: [{ url: 'https://example.com/w1', title: 'W1', description: 'web one' }],
              news: [{ url: 'https://example.com/n1', title: 'N1', snippet: 'news one' }],
            },
          }),
      },
    ])
    try {
      const { output } = await handleWebSearch(
        makeParams({ query: 'test', depth: 'deep' }, { webSearch: { provider: 'firecrawl' } }),
      )
      const value = (output[0] as any).value
      expect(value.result).toContain('1. W1')
      expect(value.result).toContain('2. N1')
      expect(value.result).toContain('news one')
      // deep → limit 10
      expect(JSON.parse(String(m.captured[0].init?.body)).limit).toBe(10)
    } finally {
      m.restore()
    }
  })

  test('anysearch posts keyless and parses the data.results envelope', async () => {
    const m = mockFetchByUrl([
      { match: (url) => url.includes('api.anysearch.com'), respond: ANYSEARCH_OK },
    ])
    try {
      const { output } = await handleWebSearch(
        makeParams({ query: 'test' }, { webSearch: { provider: 'anysearch' } }),
      )
      const value = (output[0] as any).value
      expect(value.result).toContain('1. AS One')
      expect(value.result).toContain('Source: https://example.com/as1')
      expect(value.result).toContain('any search one')
      const call = m.captured[0]
      expect(call.init?.method).toBe('POST')
      expect(call.init?.headers).not.toHaveProperty('Authorization')
      expect(JSON.parse(String(call.init?.body))).toEqual({
        query: 'test',
        max_results: 5,
        format: 'json',
      })
    } finally {
      m.restore()
    }
  })

  test('anysearch sends Bearer when a key is configured', async () => {
    const m = mockFetchByUrl([
      { match: (url) => url.includes('api.anysearch.com'), respond: ANYSEARCH_OK },
    ])
    try {
      await handleWebSearch(
        makeParams(
          { query: 'test' },
          { webSearch: { provider: 'anysearch', keys: { anysearch: 'as-key' } } },
        ),
      )
      expect(
        (m.captured[0].init?.headers as Record<string, string>).Authorization,
      ).toBe('Bearer as-key')
    } finally {
      m.restore()
    }
  })

  test('anysearch prefers non-empty content over snippet and ignores null/blank content', async () => {
    const m = mockFetchByUrl([
      {
        match: (url) => url.includes('api.anysearch.com'),
        respond: () =>
          jsonResponse({
            code: 0,
            message: 'success',
            data: {
              results: [
                {
                  title: 'Prefer Content',
                  url: 'https://example.com/c1',
                  snippet: 'short snippet',
                  content: 'fuller content text',
                },
                {
                  title: 'Blank Content',
                  url: 'https://example.com/c2',
                  snippet: 'fallback two',
                  content: '   ',
                },
                {
                  title: 'Missing Content A',
                  url: 'https://example.com/c3',
                  snippet: 'fallback three',
                  content: null,
                },
                {
                  title: 'Missing Content B',
                  url: 'https://example.com/c4',
                  snippet: 'fallback four',
                },
              ],
            },
          }),
      },
    ])
    try {
      const { output } = await handleWebSearch(
        makeParams({ query: 'test' }, { webSearch: { provider: 'anysearch' } }),
      )
      const value = (output[0] as any).value
      expect(value.result).toContain('fuller content text')
      expect(value.result).not.toContain('short snippet')
      expect(value.result).toContain('fallback two')
      expect(value.result).toContain('fallback three')
      expect(value.result).toContain('fallback four')
      expect(value.result).not.toContain('null')
      expect(value.result).not.toContain('undefined')
    } finally {
      m.restore()
    }
  })

  test('description cap preserves 2,500 chars and clips 2,501 chars', async () => {
    const exact = 'a'.repeat(2500)
    const over = 'b'.repeat(2501)
    const m = mockFetchByUrl([
      {
        match: (url) => url.includes('api.firecrawl.dev'),
        respond: () =>
          jsonResponse({
            success: true,
            data: {
              web: [
                { url: 'https://example.com/exact', title: 'Exact', description: exact },
                { url: 'https://example.com/over', title: 'Over', description: over },
              ],
            },
          }),
      },
    ])
    try {
      const { output } = await handleWebSearch(
        makeParams({ query: 'test' }, { webSearch: { provider: 'firecrawl' } }),
      )
      const value = (output[0] as any).value
      expect(value.result).toContain(exact)
      expect(value.result).not.toContain(`${exact}…`)
      expect(value.result).toContain(`${'b'.repeat(2500)}…`)
      expect(value.result).not.toContain(over)
    } finally {
      m.restore()
    }
  })

  test('anysearch surfaces a non-zero code as an error', async () => {
    const m = mockFetchByUrl([
      {
        match: (url) => url.includes('api.anysearch.com'),
        respond: () =>
          jsonResponse({ code: -1, message: 'quota exceeded', request_id: 'r-9' }),
      },
      {
        match: (url) => url.includes('api.firecrawl.dev'),
        respond: () => new Response('', { status: 500, statusText: 'Server Error' }),
      },
    ])
    try {
      const { output } = await handleWebSearch(
        makeParams({ query: 'test' }, { webSearch: { provider: 'anysearch' } }),
      )
      const value = (output[0] as any).value
      expect(String(value.errorMessage)).toMatch(/failed on all providers/)
      expect(String(value.errorMessage)).toContain('AnySearch search failed: quota exceeded')
    } finally {
      m.restore()
    }
  })

  test('exa-mcp runs the Streamable HTTP handshake and parses result blocks (JSON reply)', async () => {
    const m = mockFetchByUrl([
      exaMcpRoute(() =>
        jsonResponse({
          jsonrpc: '2.0',
          id: 2,
          result: { content: [{ type: 'text', text: EXA_TEXT }] },
        }),
      ),
    ])
    try {
      const { output } = await handleWebSearch(
        makeParams({ query: 'test' }, { webSearch: { provider: 'exa-mcp' } }),
      )
      const value = (output[0] as any).value
      expect(value.result).toContain('1. Exa Result One')
      expect(value.result).toContain('Source: https://example.com/exa1')
      expect(value.result).toContain('2. Exa Result Two')
      expect(value.result).toContain('A highlight about the result.')
      // initialize → initialized → tools/call, all on the hosted endpoint
      expect(m.captured.length).toBe(3)
      const toolCall = m.captured[2]
      const payload = JSON.parse(String(toolCall.init?.body))
      expect(payload.method).toBe('tools/call')
      expect(payload.params).toEqual({
        name: 'web_search_exa',
        arguments: { query: 'test', numResults: 5 },
      })
      expect(
        (toolCall.init?.headers as Record<string, string>)['Mcp-Session-Id'],
      ).toBe('sess-1')
      expect(toolCall.init?.headers).not.toHaveProperty('x-api-key')
    } finally {
      m.restore()
    }
  })

  test('exa-mcp parses an SSE tool response and sends the optional x-api-key', async () => {
    const sse = `event: message\ndata: ${JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      result: { content: [{ type: 'text', text: EXA_TEXT }] },
    })}\n\n`
    const m = mockFetchByUrl([
      exaMcpRoute(
        () =>
          new Response(sse, { headers: { 'content-type': 'text/event-stream' } }),
      ),
    ])
    try {
      const { output } = await handleWebSearch(
        makeParams(
          { query: 'test' },
          { webSearch: { provider: 'exa-mcp', keys: { 'exa-mcp': 'exa-key' } } },
        ),
      )
      expect((output[0] as any).value.result).toContain('1. Exa Result One')
      expect(
        (m.captured[0].init?.headers as Record<string, string>)['x-api-key'],
      ).toBe('exa-key')
    } finally {
      m.restore()
    }
  })

  test('exa-mcp surfaces quota text that has no result metadata', async () => {
    const m = mockFetchByUrl([
      exaMcpRoute(() =>
        jsonResponse({
          jsonrpc: '2.0',
          id: 2,
          result: { content: [{ type: 'text', text: 'Rate limit exceeded for anonymous access' }] },
        }),
      ),
      {
        match: (url) => url.includes('api.firecrawl.dev'),
        respond: () => new Response('', { status: 500, statusText: 'Server Error' }),
      },
    ])
    try {
      const { output } = await handleWebSearch(
        makeParams({ query: 'test' }, { webSearch: { provider: 'exa-mcp' } }),
      )
      const value = (output[0] as any).value
      expect(String(value.errorMessage)).toContain(
        'Exa MCP search failed: Rate limit exceeded for anonymous access',
      )
    } finally {
      m.restore()
    }
  })

  test('exa-mcp surfaces a JSON-RPC error from initialize', async () => {
    const m = mockFetchByUrl([
      {
        match: (url) => url.includes('mcp.exa.ai'),
        respond: () =>
          jsonResponse({
            jsonrpc: '2.0',
            id: 1,
            error: { message: 'invalid api key' },
          }),
      },
    ])
    try {
      const { output } = await handleWebSearch(
        makeParams({ query: 'test' }, { webSearch: { provider: 'exa-mcp' } }),
      )
      const value = (output[0] as any).value
      expect(String(value.errorMessage)).toContain(
        'Exa MCP search failed: invalid api key',
      )
      // initialize failed → no tools/call is ever sent (Firecrawl/AnySearch
      // fallbacks still run, but they are not Exa MCP calls).
      const exaCalls = m.captured.filter((c) =>
        JSON.parse(String(c.init?.body ?? '{}')).method === 'tools/call',
      )
      expect(exaCalls).toHaveLength(0)
    } finally {
      m.restore()
    }
  })

  test('brave sends X-Subscription-Token and parses web.results', async () => {
    const m = mockFetchByUrl([
      {
        match: (url) => url.includes('api.search.brave.com'),
        respond: () =>
          jsonResponse({
            web: {
              results: [
                {
                  title: 'B1',
                  url: 'https://example.com/b1',
                  description: 'brave <strong>one</strong>',
                },
                { title: 'Bad', url: 'javascript:alert(1)', description: 'x' },
              ],
            },
          }),
      },
    ])
    try {
      const { output } = await handleWebSearch(
        makeParams(
          { query: 'test' },
          { webSearch: { provider: 'brave', keys: { brave: 'brave-key' } } },
        ),
      )
      const value = (output[0] as any).value
      expect(value.result).toContain('1. B1')
      // <strong> decoration must be stripped for the model, and the
      // non-http(s) result must never reach `links`.
      expect(value.result).toContain('brave one')
      expect(value.result).not.toContain('<strong>')
      expect(value.result).not.toContain('javascript:')
      expect(value.links).toHaveLength(1)
      expect(value.links[0].href).toBe('https://example.com/b1')
      const call = m.captured[0]
      expect(call.url).toContain('q=test')
      expect(call.url).toContain('count=5')
      expect(
        (call.init?.headers as Record<string, string>)['X-Subscription-Token'],
      ).toBe('brave-key')
    } finally {
      m.restore()
    }
  })

  test('brave merges extra_snippets, strips HTML, and deduplicates', async () => {
    const m = mockFetchByUrl([
      {
        match: (url) => url.includes('api.search.brave.com'),
        respond: () =>
          jsonResponse({
            web: {
              results: [
                {
                  title: 'B Extra',
                  url: 'https://example.com/be',
                  description: 'Primary <strong>summary</strong> text',
                  extra_snippets: [
                    'Primary summary text',
                    'summary',
                    'Second <strong>excerpt</strong> here',
                    'Second excerpt here',
                    '   ',
                    null,
                    'Third excerpt',
                  ],
                },
              ],
            },
          }),
      },
    ])
    try {
      const { output } = await handleWebSearch(
        makeParams(
          { query: 'test' },
          { webSearch: { provider: 'brave', keys: { brave: 'brave-key' } } },
        ),
      )
      const value = (output[0] as any).value
      expect(value.result).toContain(
        'Primary summary text\nSecond excerpt here\nThird excerpt',
      )
      expect(value.result).not.toContain('<strong>')
    } finally {
      m.restore()
    }
  })

  test('brave without a key is skipped and the next usable provider serves it', async () => {
    const m = mockFetchByUrl([
      { match: (url) => url.includes('api.firecrawl.dev'), respond: FIRECRAWL_OK },
    ])
    try {
      const { output } = await handleWebSearch(
        makeParams({ query: 'test' }, { webSearch: { provider: 'brave' } }),
      )
      const value = (output[0] as any).value
      expect(value.result).toContain('[anybuff-websearch]')
      expect(value.result).toContain('Brave Search needs an API key')
      expect(value.result).toContain('automatically switched to Firecrawl')
      expect(value.result).toContain('1. A')
      expect(m.captured.some((c) => c.url.includes('api.search.brave.com'))).toBe(false)
    } finally {
      m.restore()
    }
  })

  test('tavily posts a Bearer search and parses results[].content', async () => {
    const m = mockFetchByUrl([
      {
        match: (url) => url.includes('api.tavily.com'),
        respond: () =>
          jsonResponse({
            results: [
              { title: 'T1', url: 'https://example.com/t1', content: 'tavily one' },
            ],
          }),
      },
    ])
    try {
      const { output } = await handleWebSearch(
        makeParams(
          { query: 'test' },
          { webSearch: { provider: 'tavily', keys: { tavily: 'tv-key' } } },
        ),
      )
      const value = (output[0] as any).value
      expect(value.result).toContain('1. T1')
      expect(value.result).toContain('tavily one')
      const call = m.captured[0]
      expect(call.init?.method).toBe('POST')
      expect(JSON.parse(String(call.init?.body))).toEqual({
        query: 'test',
        max_results: 5,
        search_depth: 'basic',
      })
      expect(
        (call.init?.headers as Record<string, string>).Authorization,
      ).toBe('Bearer tv-key')
    } finally {
      m.restore()
    }
  })

  test('tavily preserves 2,400-char content under the 2,500-char cap', async () => {
    const longContent = 't'.repeat(2400)
    const m = mockFetchByUrl([
      {
        match: (url) => url.includes('api.tavily.com'),
        respond: () =>
          jsonResponse({
            results: [
              { title: 'T Long', url: 'https://example.com/tl', content: longContent },
            ],
          }),
      },
    ])
    try {
      const { output } = await handleWebSearch(
        makeParams(
          { query: 'test', depth: 'deep' },
          { webSearch: { provider: 'tavily', keys: { tavily: 'tv-key' } } },
        ),
      )
      const value = (output[0] as any).value
      expect(value.result).toContain(longContent)
      expect(value.result).not.toContain(`${longContent}…`)
    } finally {
      m.restore()
    }
  })

  test('tinyfish sends X-API-Key and parses results[].snippet', async () => {
    const m = mockFetchByUrl([
      {
        match: (url) => url.includes('api.search.tinyfish.ai'),
        respond: () =>
          jsonResponse({
            results: [
              {
                url: 'https://example.com/tf1',
                title: 'TF1',
                snippet: 'tiny one',
              },
            ],
          }),
      },
    ])
    try {
      const { output } = await handleWebSearch(
        makeParams(
          { query: 'test' },
          { webSearch: { provider: 'tinyfish', keys: { tinyfish: 'tf-key' } } },
        ),
      )
      const value = (output[0] as any).value
      expect(value.result).toContain('1. TF1')
      expect(value.result).toContain('tiny one')
      const call = m.captured[0]
      expect(call.url).toContain('api.search.tinyfish.ai')
      expect(
        (call.init?.headers as Record<string, string>)['X-API-Key'],
      ).toBe('tf-key')
    } finally {
      m.restore()
    }
  })

  test('firecrawl rate-limited falls back to AnySearch with a notice', async () => {
    const m = mockFetchByUrl([
      {
        match: (url) => url.includes('api.firecrawl.dev'),
        respond: () => new Response('', { status: 429, statusText: 'Too Many Requests' }),
      },
      { match: (url) => url.includes('api.anysearch.com'), respond: ANYSEARCH_OK },
    ])
    try {
      const { output } = await handleWebSearch(
        makeParams({ query: 'test' }, { webSearch: { provider: 'firecrawl' } }),
      )
      const value = (output[0] as any).value
      expect(value.result).toContain('[anybuff-websearch]')
      expect(value.result).toContain('Firecrawl search failed: HTTP 429')
      expect(value.result).toContain('automatically switched to AnySearch (keyless)')
      expect(value.result).toContain('1. AS One')
      expect(value.links[0].href).toBe('https://example.com/as1')
    } finally {
      m.restore()
    }
  })

  test('all usable providers failing aggregates the errors', async () => {
    const m = mockFetchByUrl([
      {
        match: (url) => url.includes('api.firecrawl.dev'),
        respond: () => new Response('', { status: 500, statusText: 'Server Error' }),
      },
      {
        match: (url) => url.includes('api.anysearch.com'),
        respond: () => new Response('', { status: 503, statusText: 'Unavailable' }),
      },
      {
        match: (url) => url.includes('mcp.exa.ai'),
        respond: () => new Response('', { status: 502, statusText: 'Bad Gateway' }),
      },
    ])
    try {
      // No webSearch option → Firecrawl default. Chain is the keyless set
      // (Firecrawl → AnySearch → Exa MCP); Brave/Tavily/Tinyfish need keys.
      const { output } = await handleWebSearch(makeParams({ query: 'test' }))
      const value = (output[0] as any).value
      expect(String(value.errorMessage)).toMatch(/failed on all providers/)
      expect(String(value.errorMessage)).toMatch(/Firecrawl search failed/)
      expect(String(value.errorMessage)).toMatch(/AnySearch search failed/)
      expect(String(value.errorMessage)).toMatch(/Exa MCP search failed/)
    } finally {
      m.restore()
    }
  })
})

describe('web_search subagent context', () => {
  test('extractSubagentContextParams forwards webSearch to subagents', () => {
    const webSearch = { provider: 'brave' as const, keys: { brave: 'k' } }
    const out = extractSubagentContextParams({
      clientEnv: {},
      ciEnv: {},
      getUserInfoFromApiKey: async () => null,
      fetchAgentFromDatabase: async () => null,
      startAgentRun: async () => ({}),
      finishAgentRun: async () => {},
      addAgentStep: async () => {},
      consumeCreditsWithFallback: async () => ({}),
      promptAiSdkStream: async () => {},
      promptAiSdk: async () => {},
      promptAiSdkStructured: async () => {},
      databaseAgentCache: new Map(),
      trackEvent: () => {},
      logger,
      fetch: globalThis.fetch,
      webSearch,
      handleStepsLogChunk: () => {},
      requestToolCall: async () => ({ output: [] }),
      requestMcpData: async () => [],
      requestFiles: async () => ({}),
      requestOptionalFile: async () => null,
      sendAction: async () => {},
      sendSubagentChunk: () => {},
      apiKey: 'k',
      clientSessionId: 's',
      costMode: 'normal',
      extraCodebuffMetadata: {},
      fileContext: {} as any,
      localAgentTemplates: {},
      repoId: undefined,
      repoUrl: undefined,
      signal: new AbortController().signal,
      userId: undefined,
    } as any)
    expect(out.webSearch).toEqual(webSearch)
  })
})
