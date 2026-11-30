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
  clearModelCatalogHydrationForTest,
  getGatewayModelFacts,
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
})
