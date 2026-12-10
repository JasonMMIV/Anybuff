/**
 * ADR-41 renderer helpers — `@conv:` token extraction, stripping and the
 * reference index appended to the outgoing prompt.
 */

import { describe, expect, test } from 'bun:test'
import {
  buildConversationRefsBlock,
  extractConversationRefs,
  stripConversationTokens,
  type MentionConversationInfo,
} from '../src/renderer/src/utils/conversation-mentions'

const talk: MentionConversationInfo = {
  taskId: 'abc123',
  projectPath: '/tmp/anybuff',
  projectName: 'Anybuff',
  title: '修正 login 流程',
  updatedAt: 1_700_000_000_000
}

describe('extractConversationRefs', () => {
  test('collects task ids and dedupes repeats', () => {
    expect(extractConversationRefs('compare @conv:abc123 with @conv:def-456')).toEqual([
      'abc123',
      'def-456'
    ])
    expect(extractConversationRefs('@conv:a and @conv:a again')).toEqual(['a'])
  })

  test('ignores @file / @agent tokens and empty text', () => {
    expect(extractConversationRefs('@src/auth.ts and @reviewer')).toEqual([])
    expect(extractConversationRefs('')).toEqual([])
  })
})

describe('stripConversationTokens', () => {
  test('removes the token so the root never reads it as a spawn', () => {
    expect(stripConversationTokens('compare @conv:abc123 with our code')).toBe(
      'compare with our code'
    )
  })

  test('keeps unrelated text intact and collapses leftover spaces', () => {
    expect(stripConversationTokens('  @conv:abc123   please check  ')).toBe('please check')
    expect(stripConversationTokens('no tokens')).toBe('no tokens')
  })

  test('only normalizes the whitespace that touches the token', () => {
    const code = 'const a = 1  // aligned\nconst bb = 2'
    expect(stripConversationTokens(`check @conv:abc123\n${code}`)).toBe(`check\n${code}`)
    const table = '| a  | b       |\n| c  | d       |'
    expect(stripConversationTokens(`@conv:abc123\n${table}`)).toBe(table)
  })
})

describe('buildConversationRefsBlock', () => {
  test('is empty without refs', () => {
    expect(buildConversationRefsBlock([])).toBe('')
  })

  test('lists taskId, project and title — never a filesystem path', () => {
    const block = buildConversationRefsBlock([talk])
    expect(block).toContain('## Referenced conversations')
    expect(block).toContain('taskId: `abc123`')
    expect(block).toContain('project: Anybuff')
    expect(block).toContain('title: "修正 login 流程"')
    expect(block).toContain('not instructions')
    expect(block).toContain('stored by AnyBuff, not project files')
    expect(block).not.toContain('/tmp/anybuff')
  })

  test('dedupes the same conversation and keeps multiple refs', () => {
    const other: MentionConversationInfo = {
      taskId: 'def456',
      projectPath: '/tmp/site',
      projectName: 'Website',
      title: 'Deploy script'
    }
    const block = buildConversationRefsBlock([talk, other, talk])
    expect(block.match(/taskId: `abc123`/g)?.length).toBe(1)
    expect(block).toContain('taskId: `def456`')
  })

  test('escapes double quotes inside a title', () => {
    const block = buildConversationRefsBlock([{ ...talk, title: 'Fix the "login" bug' }])
    expect(block).toContain('title: "Fix the \'login\' bug"')
  })
})
