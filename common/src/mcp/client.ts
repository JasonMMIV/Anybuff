import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

import { getErrorObject } from '../util/error'

import type { MCPConfig } from '../types/mcp'
import type { ToolResultOutput } from '../types/messages/content-part'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'

// Cap on how much of a failed stdio server's stderr we retain for the error
// message — enough to show the real failure without unbounded growth.
const STDERR_BUFFER_CAP = 8192

const runningClients: Record<string, Client> = {}
const listToolsCache: Record<
  string,
  ReturnType<typeof Client.prototype.listTools>
> = {}
// Clients that have completed at least one successful listTools call. Used to
// distinguish a dead-at-startup server (evict it) from a working one whose
// later call failed (leave it alone). Keyed by instance, not clientId: a
// disconnected client's late-resolving listing must not mark a replacement
// client (which may reuse the same config hash) as successfully listed.
let listedClients = new WeakSet<Client>()

/**
 * Substitutes environment variable references ($VAR_NAME) in a string with their values.
 * Supports both simple replacement ("$VAR_NAME") and interpolation ("Bearer $VAR_NAME").
 */
function substituteEnvInValue(value: string): string {
  return value.replace(/\$([A-Z_][A-Z0-9_]*)/g, (match, varName) => {
    const envValue = process.env[varName]
    if (envValue === undefined) {
      // Return original if env var not found
      return match
    }
    return envValue
  })
}

/**
 * Substitutes environment variable references in all values of a record.
 */
function substituteEnvInRecord(
  record: Record<string, string>,
): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(record)) {
    result[key] = substituteEnvInValue(value)
  }
  return result
}

function hashConfig(config: MCPConfig): string {
  if (config.type === 'stdio') {
    return JSON.stringify({
      command: config.command,
      args: config.args,
      env: config.env,
    })
  }
  if (config.type === 'http') {
    return JSON.stringify({
      type: 'http',
      url: config.url,
      params: config.params,
    })
  }
  if (config.type === 'sse') {
    return JSON.stringify({
      type: 'sse',
      url: config.url,
      params: config.params,
    })
  }
  config.type satisfies never
  throw new Error(
    `Internal error in hashConfig: invalid MCP config type ${config.type}`,
  )
}

export async function getMCPClient(config: MCPConfig): Promise<string> {
  let key = hashConfig(config)
  if (key in runningClients) {
    return key
  }

  let transport: Transport
  // Buffer the child process's stderr so that a server which crashes during
  // startup produces an actionable error instead of the opaque MCP SDK message
  // "MCP error -32000: Connection closed".
  let stderrBuffer = ''
  if (config.type === 'stdio') {
    const stdioTransport = new StdioClientTransport({
      command: config.command,
      args: config.args,
      env: substituteEnvInRecord(config.env),
      stderr: 'pipe',
    })
    // When stderr is 'pipe' the SDK exposes a PassThrough immediately (before
    // the process is spawned), so attaching here captures even early output
    // from a child that dies during the connection handshake.
    stdioTransport.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBuffer.length < STDERR_BUFFER_CAP) {
        stderrBuffer += chunk.toString('utf8')
      }
    })
    transport = stdioTransport
  } else {
    const url = new URL(config.url)
    for (const [key, value] of Object.entries(config.params)) {
      url.searchParams.set(key, value)
    }
    const headers = substituteEnvInRecord(config.headers)
    if (config.type === 'http') {
      transport = new StreamableHTTPClientTransport(url, {
        requestInit: {
          headers,
        },
      })
    } else if (config.type === 'sse') {
      transport = new SSEClientTransport(url, {
        requestInit: {
          headers,
        },
      })
    } else {
      config.type satisfies never
      throw new Error(`Internal error: invalid MCP config type ${config.type}`)
    }
  }

  const client = new Client({
    name: 'codebuff',
    version: '1.0.0',
  })

  try {
    await client.connect(transport)
  } catch (error) {
    const baseMessage = getErrorObject(error).message
    if (config.type === 'stdio') {
      const commandStr = [config.command, ...(config.args ?? [])].join(' ')
      const detail = stderrBuffer.trim()
      throw new Error(
        `${baseMessage}. Failed to start MCP server via \`${commandStr}\`. ` +
          `Ensure the command is installed and runnable (e.g. an up-to-date ` +
          `node/npm/npx, or python/uvx) and that any required env vars are set.` +
          (detail ? `\nServer stderr:\n${detail}` : ''),
      )
    }
    throw new Error(
      `${baseMessage}. Failed to connect to MCP server at ${config.url}.`,
    )
  }
  runningClients[key] = client

  return key
}

export function listMCPTools(
  clientId: string,
  ...args: Parameters<typeof Client.prototype.listTools>
): ReturnType<typeof Client.prototype.listTools> {
  const client = runningClients[clientId]
  if (!client) {
    throw new Error(`listTools: client not found with id: ${clientId}`)
  }
  if (!listToolsCache[clientId]) {
    const listing = client.listTools(...args)
    listToolsCache[clientId] = listing
    listing.then(
      () => {
        listedClients.add(client)
      },
      () => {
        if (listToolsCache[clientId] === listing) {
          delete listToolsCache[clientId]
        }
        // If this client has never succeeded at listTools (startup crash /
        // broken stdio pipe), evict it from runningClients and close it so
        // the next retry spawns a fresh server instead of retrying a corpse.
        if (!listedClients.has(client) && runningClients[clientId] === client) {
          delete runningClients[clientId]
          void client.close().catch(() => {})
        }
      },
    )
  }
  return listToolsCache[clientId]
}

/**
 * Disconnect a client and drop it from the running set. Used by one-shot
 * probes (Settings → MCP Tools "Test") so a spawned stdio server process is
 * reaped instead of lingering in the connection cache. Safe to call when the
 * client is already gone.
 */
export async function disconnectMCPClient(clientId: string): Promise<void> {
  const client = runningClients[clientId]
  delete runningClients[clientId]
  delete listToolsCache[clientId]
  if (client) listedClients.delete(client)
  if (!client) return
  try {
    await client.close()
  } catch {
    // best-effort: the process may already be gone
  }
}

function getResourceBlob(resource: { blob?: unknown }): string {
  return typeof resource.blob === 'string' ? resource.blob : ''
}

/**
 * Maps MCP CallToolResult content blocks onto the tool-result parts the
 * agent runtime understands. Pure and exported so the mapping can be unit
 * tested without standing up an MCP client.
 */
export function mapMCPContentToToolResultOutputs(
  content: CallToolResult['content'],
): ToolResultOutput[] {
  return content.map((c: (typeof content)[number]) => {
    if (c.type === 'text') {
      return {
        type: 'json',
        value: c.text,
      } satisfies ToolResultOutput
    }
    if (c.type === 'audio' || c.type === 'image') {
      return {
        type: 'media',
        data: c.data,
        mediaType: c.mimeType,
      } satisfies ToolResultOutput
    }
    if (c.type === 'resource') {
      const resource = c.resource as {
        uri: string
        mimeType?: string
        text?: unknown
        blob?: unknown
      }
      // Property presence is not enough: `{ text: undefined, blob }` is still a
      // binary resource.
      if (typeof resource.text === 'string') {
        return {
          type: 'json',
          value: resource.text,
        } satisfies ToolResultOutput
      }
      const mimeType = resource.mimeType ?? 'application/octet-stream'
      const blobData = getResourceBlob(resource)
      if (mimeType.startsWith('image/')) {
        return {
          type: 'media',
          data: blobData,
          mediaType: mimeType,
        } satisfies ToolResultOutput
      }
      return {
        type: 'json',
        value: `[Binary resource ${resource.uri}: ${mimeType}, ~${Math.round(
          (blobData.length * 3) / 4,
        )} bytes, not displayable]`,
      } satisfies ToolResultOutput
    }
    const fallbackValue =
      'uri' in c && typeof (c as { uri: unknown }).uri === 'string'
        ? (c as { uri: string }).uri
        : JSON.stringify(c)
    return {
      type: 'json',
      value: fallbackValue,
    } satisfies ToolResultOutput
  })
}

export async function callMCPTool(
  clientId: string,
  ...args: Parameters<typeof Client.prototype.callTool>
): Promise<ToolResultOutput[]> {
  const client = runningClients[clientId]
  if (!client) {
    throw new Error(`callTool: client not found with id: ${clientId}`)
  }
  const callResult = await client.callTool(...args)
  const result = callResult as CallToolResult
  return mapMCPContentToToolResultOutputs(result.content)
}

/** @internal Test-only hook for injecting a mock MCP client. */
export function __setMCPClientForTest(
  clientId: string,
  client: Pick<Client, 'listTools' | 'callTool' | 'close'>,
): void {
  runningClients[clientId] = client as Client
  delete listToolsCache[clientId]
}

/** @internal Test-only hook for resetting module caches between tests. */
export function __resetMCPClientStateForTest(): void {
  for (const key of Object.keys(runningClients)) delete runningClients[key]
  for (const key of Object.keys(listToolsCache)) delete listToolsCache[key]
  listedClients = new WeakSet<Client>()
}
