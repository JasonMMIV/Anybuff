/**
 * ADR-31: a provider's own `GET /models` metadata is a provider-scoped,
 * process-memory fallback above models.dev. This pins the host-core wiring:
 * `fetchModels()` must hand the raw response to the SDK recorder, not just
 * extract ids for the picker.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import {
  COMMAND_CODE_SESSION_HEADER,
  OPENCODE_CLIENT_HEADER,
  OPENCODE_SESSION_HEADER,
  clearModelCatalogHydrationForTest,
  getGatewayModelFacts,
  oauthStableUuid,
  setModelCatalogOnline,
} from '@codebuff/sdk'

import { fetchModels } from '../channels/handlers-app'
import { installHostEnv } from '../env'
import { noEncryptionSecrets } from './helpers'

const originalFetch = globalThis.fetch
let dataDir: string | undefined

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'host-fetch-models-'))
  installHostEnv({
    paths: { dataDir, appDataDir: dataDir, homeDir: dataDir },
    secrets: noEncryptionSecrets(),
    keyOverrides: {},
  })
  // Keep the fire-and-forget stale-check offline so this test never depends on
  // how old the bundled snapshot is.
  setModelCatalogOnline(false)
  clearModelCatalogHydrationForTest()
})

afterEach(() => {
  globalThis.fetch = originalFetch
  setModelCatalogOnline(undefined)
  clearModelCatalogHydrationForTest()
  if (dataDir) rmSync(dataDir, { recursive: true, force: true })
  dataDir = undefined
})

describe('fetchModels gateway metadata', () => {
  test('records provider-reported context/output for the model list', async () => {
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input)
      if (url === 'https://gateway.test/v1/models') {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'gateway-model',
                context_length: 262_144,
                max_output_tokens: 32_768,
              },
              { id: 'ids-only' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      // `setModelCatalogOnline(false)` keeps the stale-check offline.
      throw new Error(`unexpected fetch: ${url}`)
    }) as typeof fetch

    const result = await fetchModels({
      baseURL: 'https://gateway.test/v1',
      apiKey: 'test-key',
      providerId: 'gateway-test',
    })

    expect(result).toEqual({
      ok: true,
      models: ['gateway-model', 'ids-only'],
    })
    expect(
      getGatewayModelFacts({
        providerId: 'gateway-test',
        model: 'gateway-model',
      }),
    ).toEqual({ windowTokens: 262_144, outputTokens: 32_768 })
    expect(
      getGatewayModelFacts({
        providerId: 'gateway-test',
        model: 'ids-only',
      }),
    ).toBeUndefined()
  })

  test('sends deterministic OpenCode connection session headers', async () => {
    const baseURL = 'https://opencode.ai/zen/go/v1'
    let captured: Headers | undefined
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(input)
      if (url === `${baseURL}/models`) {
        captured = new Headers(init?.headers)
        return new Response(JSON.stringify({ data: [{ id: 'kimi-k3' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      throw new Error(`unexpected fetch: ${url}`)
    }) as typeof fetch

    const result = await fetchModels({
      baseURL,
      apiKey: 'test-key',
      providerId: 'opencode-test',
    })

    expect(result).toEqual({ ok: true, models: ['kimi-k3'] })
    expect(captured?.get(OPENCODE_SESSION_HEADER)).toBe(
      oauthStableUuid(`opencode-test:${baseURL}:connection`),
    )
    expect(captured?.get(OPENCODE_CLIENT_HEADER)).toBe('anybuff')
    expect(captured?.get('authorization')).toBe('Bearer test-key')
  })

  test('filters Command Code rows by supported_endpoints but still records raw gateway facts', async () => {
    const baseURL = 'https://api.commandcode.ai/provider/v1'
    let captured: Headers | undefined
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(input)
      if (url === `${baseURL}/models`) {
        captured = new Headers(init?.headers)
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'deepseek/deepseek-v4.1-flash',
                supported_endpoints: ['/chat/completions'],
                context_length: 1_000_000,
                max_output_tokens: 384_000,
              },
              {
                id: 'anthropic/claude-sonnet-4',
                supported_endpoints: ['/messages'],
                context_length: 200_000,
                max_output_tokens: 64_000,
              },
              {
                id: 'legacy-model',
                context_length: 128_000,
              },
              null,
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      throw new Error(`unexpected fetch: ${url}`)
    }) as typeof fetch

    const result = await fetchModels({
      baseURL,
      apiKey: 'test-key',
      providerId: 'commandcode-test',
    })

    expect(result).toEqual({
      ok: true,
      models: ['deepseek/deepseek-v4.1-flash', 'legacy-model'],
    })
    expect(captured?.get(COMMAND_CODE_SESSION_HEADER)).toBe(
      oauthStableUuid(`commandcode-test:${baseURL}:connection`),
    )
    // The UI picker is filtered to /chat/completions models, while gateway
    // facts still expose metadata for every raw row the endpoint returned.
    expect(
      getGatewayModelFacts({
        providerId: 'commandcode-test',
        model: 'anthropic/claude-sonnet-4',
      }),
    ).toEqual({ windowTokens: 200_000, outputTokens: 64_000 })
  })

  test('filters Command Code rows by the configured Anthropic transport', async () => {
    const baseURL = 'https://api.commandcode.ai/provider/v1'
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input)
      if (url === `${baseURL}/models`) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'deepseek/deepseek-v4.1-flash',
                supported_endpoints: ['/chat/completions'],
              },
              {
                id: 'anthropic/claude-sonnet-4',
                supported_endpoints: ['/messages'],
              },
              {
                id: 'dual-transport-model',
                supported_endpoints: ['/messages', '/chat/completions'],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      throw new Error(`unexpected fetch: ${url}`)
    }) as typeof fetch

    const result = await fetchModels({
      baseURL,
      apiKey: 'test-key',
      providerId: 'commandcode-anthropic-test',
      providerType: 'anthropic-compatible',
    })

    expect(result).toEqual({
      ok: true,
      models: ['anthropic/claude-sonnet-4', 'dual-transport-model'],
    })
  })

  test('leaves unrelated provider hosts without automatic session headers', async () => {
    let captured: Headers | undefined
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(input)
      if (url === 'https://gateway.test/v1/models') {
        captured = new Headers(init?.headers)
        return new Response(JSON.stringify({ data: [{ id: 'gateway-model' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      throw new Error(`unexpected fetch: ${url}`)
    }) as typeof fetch

    const result = await fetchModels({
      baseURL: 'https://gateway.test/v1',
      apiKey: 'test-key',
      providerId: 'gateway-test',
    })

    expect(result).toEqual({ ok: true, models: ['gateway-model'] })
    expect(captured?.get(OPENCODE_SESSION_HEADER)).toBeNull()
    expect(captured?.get(OPENCODE_CLIENT_HEADER)).toBeNull()
    expect(captured?.get(COMMAND_CODE_SESSION_HEADER)).toBeNull()
  })
})
