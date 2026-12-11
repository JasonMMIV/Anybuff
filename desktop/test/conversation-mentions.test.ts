/**
 * ADR-41 renderer helpers — `@conv:` token extraction, stripping and the
 * reference index appended to the outgoing prompt.
 */

import { describe, expect, test } from 'bun:test'
import {
  buildConversationMenu,
  buildConversationRefsBlock,
  conversationToken,
  defaultExpandedProject,
  extractConversationRefs,
  filterConversations,
  groupConversationsByProject,
  isCompleteConversationToken,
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

describe('title tokens (ADR-41)', () => {
  const other: MentionConversationInfo = {
    taskId: 'def456',
    projectPath: '/tmp/site',
    projectName: 'Website',
    title: 'Deploy script',
    updatedAt: 1_700_000_100_000
  }
  const known = [talk, other]

  test('the composer inserts the conversation title, never the id', () => {
    expect(conversationToken(talk.title)).toBe('@conv:修正 login 流程')
    expect(conversationToken('  deploy   script  ')).toBe('@conv:deploy script')
  })

  test('resolves a title token back to its task id at send time', () => {
    expect(extractConversationRefs('compare with @conv:修正 login 流程 please', known)).toEqual([
      'abc123'
    ])
    expect(extractConversationRefs(`see ${conversationToken('Deploy script')}`, known)).toEqual([
      'def456'
    ])
  })

  test('keeps legacy task-id tokens working when the id is real', () => {
    expect(extractConversationRefs('@conv:abc123 and @conv:Deploy script', known)).toEqual([
      'abc123',
      'def456'
    ])
    // An id that no longer exists is not a reference (and is left in the text).
    expect(extractConversationRefs('@conv:deleted-id', known)).toEqual([])
  })

  test('strips the title token so the root never reads it as a spawn', () => {
    expect(stripConversationTokens('compare @conv:修正 login 流程 with ours', known)).toBe(
      'compare with ours'
    )
    expect(stripConversationTokens('@conv:Deploy script', known)).toBe('')
  })

  test('leaves unknown titles untouched', () => {
    expect(stripConversationTokens('@conv:Some other chat', known)).toBe('@conv:Some other chat')
  })

  test('a bare marker left by an escaped menu never reaches the prompt', () => {
    expect(stripConversationTokens('ask @conv: about it', known)).toBe('ask about it')
    expect(stripConversationTokens('@conv:', known)).toBe('')
  })

  test('a finished reference followed by prose does not re-open the menu', () => {
    expect(isCompleteConversationToken('修正 login 流程', known)).toBe(true)
    expect(isCompleteConversationToken('修正 login 流程 ', known)).toBe(true)
    expect(isCompleteConversationToken('修正 login 流程 這個做法', known)).toBe(true)
    expect(isCompleteConversationToken('修正 logi', known)).toBe(false)
    expect(isCompleteConversationToken('login', known)).toBe(false)
  })

  test('a title that prefixes a longer one keeps the menu open until a pick', () => {
    const prefixed: MentionConversationInfo[] = [
      { ...talk, taskId: 'short', title: 'Fix bug' },
      { ...talk, taskId: 'long', title: 'Fix bug now' }
    ]
    expect(isCompleteConversationToken('Fix bug', prefixed)).toBe(false)
    expect(isCompleteConversationToken('Fix bug ', prefixed)).toBe(true)
    expect(isCompleteConversationToken('Fix bug now', prefixed)).toBe(true)
  })
})

describe('menu grouping (ADR-41)', () => {
  test('groups by project — current project first, newest first inside a group', () => {
    const list: MentionConversationInfo[] = [
      { taskId: 'b1', projectPath: '/b', projectName: 'B', title: 'b-old', updatedAt: 10 },
      { taskId: 'a1', projectPath: '/a', projectName: 'A', title: 'a-new', updatedAt: 30 },
      { taskId: 'b2', projectPath: '/b', projectName: 'B', title: 'b-new', updatedAt: 40 },
      { taskId: 'a2', projectPath: '/a', projectName: 'A', title: 'a-old', updatedAt: 20 }
    ]
    const groups = groupConversationsByProject(list, '/a')
    expect(groups.map((group) => group.projectName)).toEqual(['A', 'B'])
    expect(groups[0].items.map((item) => item.title)).toEqual(['a-new', 'a-old'])
    expect(groups[1].items.map((item) => item.title)).toEqual(['b-new', 'b-old'])
  })

  test('filters by title, project name and task id', () => {
    const list: MentionConversationInfo[] = [
      { taskId: 'abc123', projectPath: '/a', projectName: 'Alpha', title: 'Fix login', updatedAt: 1 },
      { taskId: 'def456', projectPath: '/b', projectName: 'Beta', title: 'Deploy', updatedAt: 2 }
    ]
    expect(filterConversations(list, 'LOGIN').map((item) => item.taskId)).toEqual(['abc123'])
    expect(filterConversations(list, 'beta').map((item) => item.taskId)).toEqual(['def456'])
    expect(filterConversations(list, 'def').map((item) => item.taskId)).toEqual(['def456'])
    expect(filterConversations(list, '')).toHaveLength(2)
  })
})

describe('menu accordion (ADR-41)', () => {
  const list: MentionConversationInfo[] = [
    { taskId: 'a1', projectPath: '/a', projectName: 'A', title: 'a-new', updatedAt: 30 },
    { taskId: 'b1', projectPath: '/b', projectName: 'B', title: 'b-new', updatedAt: 40 }
  ]

  test('defaults to the project on screen, else the most recent one', () => {
    const currentFirst = groupConversationsByProject(list, '/a')
    expect(defaultExpandedProject(currentFirst, '/a')).toBe('/a')
    // No project on screen → the groups' first entry is the most recent project.
    expect(defaultExpandedProject(groupConversationsByProject(list))).toBe('/b')
    expect(defaultExpandedProject([], '/a')).toBeNull()
  })

  test('a project keyed by its name (empty projectPath) still resolves', () => {
    const unnamed = groupConversationsByProject([
      { taskId: 'x1', projectPath: '', projectName: 'Scratch', title: 'x', updatedAt: 5 }
    ])
    expect(defaultExpandedProject(unnamed, '/elsewhere')).toBe('Scratch')
  })
})

describe('conversation menu model (ADR-41 accordion)', () => {
  const groups = groupConversationsByProject(
    [
      { taskId: 'a1', projectPath: '/a', projectName: 'A', title: 'a-new', updatedAt: 30 },
      { taskId: 'b1', projectPath: '/b', projectName: 'B', title: 'b-new', updatedAt: 40 }
    ],
    '/a'
  )

  test('browse: every project gets a toggle; only the expanded one lists conversations', () => {
    const { sections, rows } = buildConversationMenu(groups, {
      searchMode: false,
      expandedKey: '/a',
      currentProjectPath: '/a'
    })
    expect(sections.map((section) => section.projectName)).toEqual(['A', 'B'])
    expect(sections[0]).toMatchObject({ open: true, headIndex: 0, isCurrent: true, count: 1 })
    expect(sections[1]).toMatchObject({ open: false, headIndex: 2, isCurrent: false })
    // Keyboard walk == render order: A toggle, a1, B toggle.
    expect(
      rows.map((row) => (row.kind === 'project' ? `P:${row.key}` : `C:${row.conversation.taskId}`))
    ).toEqual(['P:/a', 'C:a1', 'P:/b'])
  })

  test('row indices line up with the keyboard list in both modes', () => {
    for (const searchMode of [false, true]) {
      const { sections, rows } = buildConversationMenu(groups, {
        searchMode,
        expandedKey: '/a',
        currentProjectPath: '/a'
      })
      for (const section of sections) {
        if (section.headIndex !== null) {
          expect(rows[section.headIndex]).toMatchObject({ kind: 'project', key: section.key })
        }
        for (const item of section.items) {
          expect(rows[item.index]).toMatchObject({
            kind: 'conversation',
            conversation: { taskId: item.conversation.taskId }
          })
        }
      }
    }
  })

  test('search: matches only, grouped under plain labels (no toggles in the walk)', () => {
    const matches = groupConversationsByProject(
      [{ taskId: 'b1', projectPath: '/b', projectName: 'B', title: 'b-new', updatedAt: 40 }],
      '/a'
    )
    const { sections, rows } = buildConversationMenu(matches, {
      searchMode: true,
      expandedKey: '/a',
      currentProjectPath: '/a'
    })
    expect(sections).toHaveLength(1)
    expect(sections[0]).toMatchObject({ open: true, headIndex: null, projectName: 'B' })
    expect(
      rows.map((row) => (row.kind === 'conversation' ? row.conversation.taskId : 'project'))
    ).toEqual(['b1'])
  })

  test('collapsing everything (expandedKey null) leaves only toggles', () => {
    const { sections, rows } = buildConversationMenu(groups, {
      searchMode: false,
      expandedKey: null,
      currentProjectPath: '/a'
    })
    expect(sections.every((section) => !section.open && section.items.length === 0)).toBe(true)
    expect(rows.every((row) => row.kind === 'project')).toBe(true)
  })
})
