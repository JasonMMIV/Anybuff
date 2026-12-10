/**
 * read_conversation custom tool (ADR-41) — the z.enum fence and the json
 * output shape. `ToolResultOutput` in this fork has only json/media.
 */

import { afterAll, describe, expect, test } from 'bun:test'

import { installHostEnv } from '../index'
import { buildReadConversationTool, type ConversationRef } from '../conversations'
import { applyEvent, beginUserTurn, getOrCreateSession } from '../sessions/session-store'
import { makeTestEnv, noEncryptionSecrets } from './helpers'

const env = makeTestEnv()

installHostEnv({
  paths: {
    dataDir: env.dataDir,
    appDataDir: env.dataDir,
    homeDir: env.dataDir,
  },
  secrets: noEncryptionSecrets(),
})

afterAll(() => {
  env.cleanup()
})

const PROJECT = '/tmp/read-conversation-tool-project'

function ref(taskId: string): ConversationRef {
  return {
    taskId,
    title: 'Referenced talk',
    projectPath: PROJECT,
    projectName: 'tool-project',
    updatedAt: 1_700_000_000_000,
  }
}

describe('buildReadConversationTool', () => {
  test('is not mounted without a resolved allowlist', () => {
    expect(buildReadConversationTool([])).toBeNull()
  })

  test('the z.enum rejects any task id the user did not reference', () => {
    const tool = buildReadConversationTool([ref('tool-a')])
    expect(tool).not.toBeNull()
    if (!tool) return

    expect(tool.inputSchema.safeParse({ taskId: 'tool-a' }).success).toBe(true)
    expect(tool.inputSchema.safeParse({ taskId: 'tool-b' }).success).toBe(false)
    expect(tool.inputSchema.safeParse({ taskId: 'tool-a', limit: 51 }).success).toBe(false)
    expect(tool.inputSchema.safeParse({ taskId: 'tool-a', offset: -1 }).success).toBe(false)
  })

  test('executes against the local store and returns a json part', async () => {
    getOrCreateSession(PROJECT, 'Tool target', 'tool-a')
    beginUserTurn('tool-a', 'What did we decide?')
    applyEvent('tool-a', { type: 'stream', text: 'We chose the blue theme.' })
    applyEvent('tool-a', { type: 'finish' })

    const tool = buildReadConversationTool([ref('tool-a')])
    expect(tool).not.toBeNull()
    if (!tool) return
    expect(tool.toolName).toBe('read_conversation')
    expect(tool.endsAgentStep).toBe(false)

    const output = await tool.execute({ taskId: 'tool-a' })
    expect(output.length).toBe(1)
    expect(output[0].type).toBe('json')
    const value = (output[0] as { type: 'json'; value: Record<string, unknown> }).value
    expect(value.taskId).toBe('tool-a')
    expect(value.title).toBe('Tool target')
    expect(value.projectName).toBe('read-conversation-tool-project')
    expect(value.nextOffset).toBeNull()
    expect(value.truncated).toBe(false)
    expect(String(value.content)).toContain('We chose the blue theme.')
  })

  test('returns a structured error for a conversation that disappeared', async () => {
    const tool = buildReadConversationTool([ref('tool-gone')])
    expect(tool).not.toBeNull()
    if (!tool) return

    const output = await tool.execute({ taskId: 'tool-gone' })
    expect(output[0].type).toBe('json')
    const value = (output[0] as { type: 'json'; value: Record<string, unknown> }).value
    expect(value.error).toBe('conversation-unavailable')
  })
})
