/**
 * Provider session-attribution contracts.
 *
 * OpenCode and Command Code reject inference requests without a stable
 * per-conversation session header. These tests pin the host matching rules,
 * candidate priority/validation, deterministic fallback, Command Code endpoint
 * filtering, and the SDK fetch-wrapper wiring (conversation id -> header).
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { generateText } from 'ai'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { clearProviderConfigCacheForTest } from '../../provider-config'
import { getModelForRequest, mergeProviderSessionHeaders } from '../model-provider'
import {
  COMMAND_CODE_SESSION_HEADER,
  OPENCODE_CLIENT_HEADER,
  OPENCODE_CLIENT_ID,
  OPENCODE_SESSION_HEADER,
  commandCodeModelSupportsEndpoint,
  commandCodeSessionHeaders,
  isCommandCodeBaseUrl,
  isOpenCodeBaseUrl,
  oauthStableUuid,
  openCodeSessionHeaders,
  providerSessionHeaders,
  resolveCommandCodeSessionId,
  resolveOpenCodeSessionId,
} from '../provider-session-headers'
import { withRunOverrides } from '../run-overrides'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

async function withConfig(
  config: Record<string, unknown>,
  scenario: () => Promise<void>,
): Promise<void> {
  const priorConfigEnv = process.env.ANYBUFF_PROVIDER_CONFIG
  const dataDir = mkdtempSync(join(tmpdir(), 'sdk-provider-session-'))
  const configPath = join(dataDir, 'anybuff.json')
  process.env.ANYBUFF_PROVIDER_CONFIG = configPath
  try {
    writeFileSync(configPath, JSON.stringify(config))
    clearProviderConfigCacheForTest()
    await scenario()
  } finally {
    clearProviderConfigCacheForTest()
    if (priorConfigEnv === undefined) {
      delete process.env.ANYBUFF_PROVIDER_CONFIG
    } else {
      process.env.ANYBUFF_PROVIDER_CONFIG = priorConfigEnv
    }
    try {
      rmSync(dataDir, { recursive: true, force: true })
    } catch {
      // best-effort
    }
  }
}

function providerConfig(
  providerId: string,
  baseURL: string,
  model = 'test-model',
): Record<string, unknown> {
  return {
    defaultModel: `${providerId}/${model}`,
    providers: {
      [providerId]: {
        type: 'openai-compatible',
        baseURL,
        models: [model],
      },
    },
  }
}

function chatCompletionResponse(model: string): Response {
  return new Response(
    JSON.stringify({
      id: 'chatcmpl-session',
      object: 'chat.completion',
      created: 1,
      model,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'ok' },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )
}

async function requestHeadersFor(
  modelId: string,
  extraHeaders?: Record<string, string>,
): Promise<Headers> {
  let captured: Headers | undefined
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    captured = new Headers(init?.headers)
    return chatCompletionResponse(modelId)
  }) as typeof fetch
  const { model } = await getModelForRequest({
    model: modelId,
    preferModelParam: true,
  } as never)
  const result = await generateText({
    model,
    prompt: 'hello',
    maxRetries: 0,
    ...(extraHeaders ? { headers: extraHeaders } : {}),
  })
  expect(result.text).toBe('ok')
  if (!captured) throw new Error('fetch was not called')
  return captured
}

describe('provider session host matching', () => {
  test('OpenCode matches only the exact opencode.ai host', () => {
    expect(isOpenCodeBaseUrl('https://opencode.ai/zen/go/v1')).toBe(true)
    expect(isOpenCodeBaseUrl('https://opencode.ai/zen/v1')).toBe(true)
    expect(isOpenCodeBaseUrl('opencode.ai/zen/v1')).toBe(true)
    expect(isOpenCodeBaseUrl('  HTTPS://OPENCODE.AI/zen/v1  ')).toBe(true)
    expect(isOpenCodeBaseUrl('https://opencode.ai.example.com/v1')).toBe(false)
    expect(isOpenCodeBaseUrl('https://fakeopencode.ai/v1')).toBe(false)
    expect(isOpenCodeBaseUrl('https://openrouter.ai/api/v1')).toBe(false)
    expect(isOpenCodeBaseUrl('')).toBe(false)
  })

  test('Command Code matches only the exact api.commandcode.ai host', () => {
    expect(isCommandCodeBaseUrl('https://api.commandcode.ai/provider/v1')).toBe(true)
    expect(isCommandCodeBaseUrl('api.commandcode.ai/provider/v1')).toBe(true)
    expect(isCommandCodeBaseUrl('https://api.commandcode.ai.example.com/v1')).toBe(false)
    expect(isCommandCodeBaseUrl('https://fakeapi.commandcode.ai/v1')).toBe(false)
    expect(isCommandCodeBaseUrl('https://commandcode.ai/provider/v1')).toBe(false)
    expect(isCommandCodeBaseUrl('')).toBe(false)
  })
})

describe('oauthStableUuid', () => {
  test('is deterministic, version-5 shaped, and matches the OmniChat derivation', () => {
    const seed = 'opencode:my-opencode:https://opencode.ai/zen/go/v1'
    const first = oauthStableUuid(seed)
    expect(first).toBe(oauthStableUuid(seed))
    expect(first).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    )
    expect(first).toBe('9c5292ce-c963-512b-b565-4579a076af42')
    expect(
      oauthStableUuid('commandcode:my-cc:https://api.commandcode.ai/provider/v1'),
    ).toBe('974a76ad-5674-523b-84bf-4340d06aff4c')
    expect(oauthStableUuid('other-seed')).not.toBe(first)
  })
})

describe('OpenCode session headers', () => {
  const baseURL = 'https://opencode.ai/zen/go/v1'

  test('priority is conversation id -> session id -> request id -> deterministic fallback', () => {
    expect(
      resolveOpenCodeSessionId({
        providerId: 'oc',
        baseURL,
        conversationId: ' conv-1 ',
        sessionId: 'session-1',
        requestId: 'req-1',
      }),
    ).toBe('conv-1')
    expect(
      resolveOpenCodeSessionId({
        providerId: 'oc',
        baseURL,
        conversationId: '   ',
        sessionId: 'session-1',
        requestId: 'req-1',
      }),
    ).toBe('session-1')
    expect(
      resolveOpenCodeSessionId({
        providerId: 'oc',
        baseURL,
        requestId: 'req-1',
      }),
    ).toBe('req-1')
    expect(resolveOpenCodeSessionId({ providerId: 'oc', baseURL })).toBe(
      oauthStableUuid(`opencode:oc:${baseURL}`),
    )
  })

  test('identifies AnyBuff as the client without impersonating the official app', () => {
    expect(OPENCODE_CLIENT_ID).toBe('anybuff')
    expect(
      openCodeSessionHeaders({
        providerId: 'oc',
        baseURL,
        conversationId: 'conv-1',
      }),
    ).toEqual({
      [OPENCODE_SESSION_HEADER]: 'conv-1',
      [OPENCODE_CLIENT_HEADER]: 'anybuff',
    })
  })
})

describe('Command Code session headers', () => {
  const baseURL = 'https://api.commandcode.ai/provider/v1'

  test('skips rejected candidates and falls back deterministically', () => {
    expect(
      resolveCommandCodeSessionId({
        providerId: 'cc',
        baseURL,
        conversationId: 'null',
        sessionId: 'undefined',
        requestId: 'req-ok',
      }),
    ).toBe('req-ok')
    expect(
      resolveCommandCodeSessionId({
        providerId: 'cc',
        baseURL,
        conversationId: 'bad\u0001id',
        sessionId: 'é',
      }),
    ).toBe(oauthStableUuid(`commandcode:cc:${baseURL}`))
    expect(
      resolveCommandCodeSessionId({
        providerId: 'cc',
        baseURL,
        conversationId: 'x'.repeat(257),
        sessionId: 'valid-id',
      }),
    ).toBe('valid-id')
    expect(
      resolveCommandCodeSessionId({
        providerId: 'cc',
        baseURL,
        conversationId: 'x'.repeat(256),
      }),
    ).toBe('x'.repeat(256))
    expect(
      commandCodeSessionHeaders({
        providerId: 'cc',
        baseURL,
        conversationId: ' conv-1 ',
      }),
    ).toEqual({ [COMMAND_CODE_SESSION_HEADER]: 'conv-1' })
  })

  test('providerSessionHeaders dispatches by exact host and ignores other hosts', () => {
    expect(
      providerSessionHeaders({
        providerId: 'p',
        baseURL: 'https://opencode.ai/zen/go/v1',
        conversationId: 'conv-1',
      }),
    ).toEqual({
      [OPENCODE_SESSION_HEADER]: 'conv-1',
      [OPENCODE_CLIENT_HEADER]: 'anybuff',
    })
    expect(
      providerSessionHeaders({
        providerId: 'p',
        baseURL: 'api.commandcode.ai/provider/v1',
        conversationId: 'conv-2',
      }),
    ).toEqual({ [COMMAND_CODE_SESSION_HEADER]: 'conv-2' })
    expect(
      providerSessionHeaders({
        providerId: 'p',
        baseURL: 'https://api.openai.com/v1',
        conversationId: 'conv-3',
      }),
    ).toEqual({})
  })
})

describe('Command Code supported_endpoints filtering', () => {
  test('filters rows by advertised endpoint and fails open on missing/invalid data', () => {
    expect(
      commandCodeModelSupportsEndpoint(
        { supported_endpoints: ['/chat/completions'] },
        '/chat/completions',
      ),
    ).toBe(true)
    expect(
      commandCodeModelSupportsEndpoint(
        { supported_endpoints: ['/messages'] },
        '/chat/completions',
      ),
    ).toBe(false)
    expect(
      commandCodeModelSupportsEndpoint(
        {
          supported_endpoints: [
            'https://api.commandcode.ai/provider/v1/chat/completions/',
          ],
        },
        '/chat/completions',
      ),
    ).toBe(true)
    expect(
      commandCodeModelSupportsEndpoint(
        { supported_endpoints: ['CHAT/COMPLETIONS'] },
        '/chat/completions',
      ),
    ).toBe(true)
    expect(
      commandCodeModelSupportsEndpoint(
        { supported_endpoints: ['/responses', '/chat/completions'] },
        '/chat/completions',
      ),
    ).toBe(true)
    // Missing, non-array, empty, or all-invalid entries fail open.
    expect(commandCodeModelSupportsEndpoint({}, '/chat/completions')).toBe(true)
    expect(
      commandCodeModelSupportsEndpoint(
        { supported_endpoints: '/messages' },
        '/chat/completions',
      ),
    ).toBe(true)
    expect(
      commandCodeModelSupportsEndpoint(
        { supported_endpoints: [] },
        '/chat/completions',
      ),
    ).toBe(true)
    expect(
      commandCodeModelSupportsEndpoint(
        { supported_endpoints: [42, '', '   '] },
        '/chat/completions',
      ),
    ).toBe(true)
  })

  test('matches OmniChat URI normalization for absolute and relative references', () => {
    expect(
      commandCodeModelSupportsEndpoint(
        {
          supported_endpoints: [
            'https://api.commandcode.ai/provider/v1/chat/completions?version=1#fragment',
          ],
        },
        '/chat/completions',
      ),
    ).toBe(true)
    // OmniChat only consults Uri.path for absolute URIs with a host; relative
    // references retain their query/fragment in both implementations.
    expect(
      commandCodeModelSupportsEndpoint(
        { supported_endpoints: ['/chat/completions?version=1'] },
        '/chat/completions',
      ),
    ).toBe(false)
    expect(
      commandCodeModelSupportsEndpoint(
        { supported_endpoints: ['/chat/completions#fragment'] },
        '/chat/completions',
      ),
    ).toBe(false)
  })
})

describe('configured provider fetch header injection', () => {
  test('injects the conversation id into OpenCode requests', async () => {
    await withConfig(
      providerConfig('oc-test', 'https://opencode.ai/zen/go/v1', 'kimi-k3'),
      async () => {
        await withRunOverrides({ conversationId: 'conv-run-1' }, async () => {
          const headers = await requestHeadersFor('oc-test/kimi-k3')
          expect(headers.get(OPENCODE_SESSION_HEADER)).toBe('conv-run-1')
          expect(headers.get(OPENCODE_CLIENT_HEADER)).toBe('anybuff')
          expect(headers.get('content-type')).toContain('application/json')
        })
      },
    )
  })

  test('uses the deterministic fallback without a conversation id (never random)', async () => {
    const baseURL = 'https://api.commandcode.ai/provider/v1'
    await withConfig(providerConfig('cc-test', baseURL, 'deepseek/deepseek-v4.1-flash'), async () => {
      const first = await requestHeadersFor('cc-test/deepseek/deepseek-v4.1-flash')
      const second = await requestHeadersFor('cc-test/deepseek/deepseek-v4.1-flash')
      const expected = oauthStableUuid(`commandcode:cc-test:${baseURL}`)
      expect(first.get(COMMAND_CODE_SESSION_HEADER)).toBe(expected)
      expect(second.get(COMMAND_CODE_SESSION_HEADER)).toBe(expected)
    })
  })

  test('keeps existing request headers and lets a caller override the session header', async () => {
    await withConfig(
      providerConfig('oc-test', 'https://opencode.ai/zen/go/v1', 'kimi-k3'),
      async () => {
        await withRunOverrides({ conversationId: 'conv-run-1' }, async () => {
          const headers = await requestHeadersFor('oc-test/kimi-k3', {
            'x-opencode-session': 'caller-session',
            'x-custom': 'keep-me',
          })
          expect(headers.get(OPENCODE_SESSION_HEADER)).toBe('caller-session')
          expect(headers.get(OPENCODE_CLIENT_HEADER)).toBe('anybuff')
          expect(headers.get('x-custom')).toBe('keep-me')
          expect(headers.get('content-type')).toContain('application/json')
        })
      },
    )
  })

  test('leaves unrelated provider hosts untouched', async () => {
    await withConfig(providerConfig('other', 'https://api.openai.com/v1'), async () => {
      await withRunOverrides({ conversationId: 'conv-run-1' }, async () => {
        const headers = await requestHeadersFor('other/test-model')
        expect(headers.get(OPENCODE_SESSION_HEADER)).toBeNull()
        expect(headers.get(OPENCODE_CLIENT_HEADER)).toBeNull()
        expect(headers.get(COMMAND_CODE_SESSION_HEADER)).toBeNull()
      })
    })
  })
})

describe('provider session Request header merging', () => {
  test('preserves Request headers when init headers are absent', () => {
    const request = new Request('https://opencode.ai/zen/go/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-opencode-session': 'request-session',
        'x-request-only': 'keep-me',
      },
    })

    const headers = mergeProviderSessionHeaders(request, undefined, {
      [OPENCODE_SESSION_HEADER]: 'automatic-session',
      [OPENCODE_CLIENT_HEADER]: OPENCODE_CLIENT_ID,
    })

    expect(headers.get(OPENCODE_SESSION_HEADER)).toBe('request-session')
    expect(headers.get(OPENCODE_CLIENT_HEADER)).toBe('anybuff')
    expect(headers.get('x-request-only')).toBe('keep-me')
    expect(headers.get('content-type')).toBe('application/json')
  })
})
