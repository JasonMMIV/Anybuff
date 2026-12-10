/**
 * ADR-41 mount contract: `read_conversation` reaches the model only when the
 * root's `toolNames` lists it. Build/Plan/Chat roots get it; sub-agents never
 * do; the shared bundled definitions are never mutated in place.
 */

import { afterAll, describe, expect, test } from 'bun:test'

import { installHostEnv } from '../index'
import { attachReadConversationTool, type ConversationRef } from '../index'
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

const ref: ConversationRef = {
  taskId: 'mount-ref',
  title: 'Mount test',
  projectPath: '/tmp/mount',
  projectName: 'mount',
  updatedAt: 1,
}

function roots(): Record<string, any> {
  return {
    base2: { toolNames: ['write_file'] },
    'base2-plan': { toolNames: ['read_files'] },
    'base-chat': { toolNames: ['web_search'] },
    'code-reviewer': { toolNames: ['read_files'] },
  }
}

describe('attachReadConversationTool', () => {
  test('patches the three selectable roots and returns the tool', () => {
    const definitions = roots()
    const tool = attachReadConversationTool(definitions, [ref])
    expect(tool?.toolName).toBe('read_conversation')
    expect(definitions.base2.toolNames).toEqual(['write_file', 'read_conversation'])
    expect(definitions['base2-plan'].toolNames).toEqual(['read_files', 'read_conversation'])
    expect(definitions['base-chat'].toolNames).toEqual(['web_search', 'read_conversation'])
  })

  test('never widens a sub-agent’s tool surface', () => {
    const definitions = roots()
    attachReadConversationTool(definitions, [ref])
    expect(definitions['code-reviewer'].toolNames).toEqual(['read_files'])
  })

  test('replaces the root entry instead of mutating the shared object', () => {
    const definitions = roots()
    const original = definitions.base2
    attachReadConversationTool(definitions, [ref])
    expect(original.toolNames).toEqual(['write_file'])
    expect(definitions.base2).not.toBe(original)
  })

  test('is idempotent (no duplicate tool name on a retried/continued run)', () => {
    const definitions = roots()
    attachReadConversationTool(definitions, [ref])
    attachReadConversationTool(definitions, [ref])
    expect(definitions.base2.toolNames).toEqual(['write_file', 'read_conversation'])
  })

  test('does nothing without a resolved allowlist', () => {
    const definitions = roots()
    expect(attachReadConversationTool(definitions, [])).toBeNull()
    expect(definitions.base2.toolNames).toEqual(['write_file'])
    expect(definitions['base-chat'].toolNames).toEqual(['web_search'])
  })

  test('skips a root whose definition has no toolNames array', () => {
    const definitions = roots()
    definitions['base2-plan'] = { prompt: 'no tools here' }
    const tool = attachReadConversationTool(definitions, [ref])
    expect(tool).not.toBeNull()
    expect(definitions['base2-plan']).toEqual({ prompt: 'no tools here' })
    expect(definitions.base2.toolNames).toContain('read_conversation')
  })
})
