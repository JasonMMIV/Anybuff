import { afterEach, describe, expect, it, mock } from 'bun:test'

import {
  __resetMCPClientStateForTest,
  __setMCPClientForTest,
  disconnectMCPClient,
  listMCPTools,
  mapMCPContentToToolResultOutputs,
} from '../client'

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'

describe('mapMCPContentToToolResultOutputs', () => {
  it('maps text blocks to json results', () => {
    const outputs = mapMCPContentToToolResultOutputs([
      { type: 'text', text: 'hello' },
    ])

    expect(outputs).toEqual([{ type: 'json', value: 'hello' }])
  })

  it('maps image blocks to media results', () => {
    const outputs = mapMCPContentToToolResultOutputs([
      { type: 'image', data: 'AAAA', mimeType: 'image/png' },
    ])

    expect(outputs).toEqual([
      { type: 'media', data: 'AAAA', mediaType: 'image/png' },
    ])
  })

  it('maps text resources to json, not media', () => {
    const outputs = mapMCPContentToToolResultOutputs([
      {
        type: 'resource',
        resource: {
          uri: 'file:///notes.txt',
          text: 'resource text',
          mimeType: 'text/plain',
        },
      },
    ])

    expect(outputs).toEqual([{ type: 'json', value: 'resource text' }])
  })

  it('summarizes binary non-image resources instead of treating them as media', () => {
    const outputs = mapMCPContentToToolResultOutputs([
      {
        type: 'resource',
        resource: {
          uri: 'file:///archive.bin',
          blob: 'AAAA',
          mimeType: 'application/octet-stream',
        },
      },
    ])

    expect(outputs).toHaveLength(1)
    const [output] = outputs
    expect(output.type).toBe('json')
    if (output.type === 'json') {
      expect(output.value).toContain('[Binary resource file:///archive.bin')
      expect(output.value).toContain('application/octet-stream')
      expect(output.value).toContain('not displayable')
    }
  })

  it('maps binary image resources to media', () => {
    const outputs = mapMCPContentToToolResultOutputs([
      {
        type: 'resource',
        resource: {
          uri: 'file:///shot.png',
          blob: 'AAAA',
          mimeType: 'image/png',
        },
      },
    ])

    expect(outputs).toEqual([
      { type: 'media', data: 'AAAA', mediaType: 'image/png' },
    ])
  })
})

describe('listMCPTools', () => {
  afterEach(() => {
    __resetMCPClientStateForTest()
  })

  function mockClient(listTools: any, close = mock(async () => {})) {
    return {
      listTools,
      callTool: async () => ({ content: [] }) as CallToolResult,
      close,
    }
  }

  it('clears the failed listing, evicts a never-successful client and closes it', async () => {
    const close = mock(async () => {})
    __setMCPClientForTest(
      'dead',
      mockClient(async () => {
        throw new Error('boom')
      }, close),
    )

    let error: unknown
    try {
      await listMCPTools('dead')
    } catch (caught) {
      error = caught
    }
    expect((error as Error).message).toBe('boom')

    // Let the rejection handler (registered on the same promise) run.
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(close).toHaveBeenCalledTimes(1)
    // The dead client is gone, so a retry spawns a fresh server instead of
    // retrying a corpse through the cached promise.
    expect(() => listMCPTools('dead')).toThrow(
      'listTools: client not found with id: dead',
    )
  })

  it('allows a fresh client to succeed after a failure', async () => {
    __setMCPClientForTest(
      'retry',
      mockClient(async () => {
        throw new Error('first attempt failed')
      }),
    )
    try {
      await listMCPTools('retry')
    } catch {
      // expected
    }
    await new Promise((resolve) => setTimeout(resolve, 0))

    __setMCPClientForTest('retry', mockClient(async () => ({ tools: [] })))

    await expect(listMCPTools('retry')).resolves.toEqual({ tools: [] })
  })

  it('disconnectMCPClient closes the client and drops its cache/listed state', async () => {
    const close = mock(async () => {})
    __setMCPClientForTest('probe', mockClient(async () => ({ tools: [] }), close))
    await listMCPTools('probe')

    await disconnectMCPClient('probe')

    expect(close).toHaveBeenCalledTimes(1)
    expect(() => listMCPTools('probe')).toThrow(
      'listTools: client not found with id: probe',
    )
  })

  it('does not let a disconnected client shield its replacement from eviction', async () => {
    let resolveListing: (value: { tools: never[] }) => void = () => {}
    const lateListing = new Promise<{ tools: never[] }>((resolve) => {
      resolveListing = resolve
    })
    __setMCPClientForTest('shared', mockClient(() => lateListing))
    const pendingOld = listMCPTools('shared')

    await disconnectMCPClient('shared')

    const close = mock(async () => {})
    const replacementListing = new Promise((_, reject) => {
      setTimeout(() => reject(new Error('replacement failed')), 5)
    })
    __setMCPClientForTest(
      'shared',
      mockClient(() => replacementListing, close),
    )
    const pendingNew = listMCPTools('shared')

    // The old client's listing resolves after the replacement registered. Its
    // success must not mark the replacement as "already listed".
    resolveListing({ tools: [] })
    await pendingOld
    await pendingNew.catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(close).toHaveBeenCalledTimes(1)
    expect(() => listMCPTools('shared')).toThrow(
      'listTools: client not found with id: shared',
    )
  })

  it('keeps a client that already listed tools and reuses its cached listing', async () => {
    const listTools = mock(async () => ({ tools: [] }))
    __setMCPClientForTest('live', mockClient(listTools))

    await expect(listMCPTools('live')).resolves.toEqual({ tools: [] })
    await expect(listMCPTools('live')).resolves.toEqual({ tools: [] })

    // The successful listing is cached for the lifetime of the client.
    expect(listTools).toHaveBeenCalledTimes(1)
  })
})
