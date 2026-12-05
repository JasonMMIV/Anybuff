/**
 * Titlebar tab helpers — title truncation, draft reuse and close-neighbour
 * selection. Pure functions keep the tab state machine testable without a DOM
 * harness.
 */

import { describe, expect, test } from 'bun:test'
import {
  findDraftTab,
  isPristineDraftTab,
  makeTabId,
  moveWorkspaceTab,
  neighborTabAfterClose,
  neighborTabAfterRemoval,
  projectInitial,
  replaceDraftTabWithTask,
  retargetDraftTab,
  tabTitleFromPrompt,
  type WorkspaceTab,
} from '../src/renderer/src/utils/workspace-tabs'

const tab = (id: string, taskId: string | null, projectPath: string | null = '~/p'): WorkspaceTab => ({
  id,
  taskId,
  projectPath,
  title: taskId ? id : 'New Task',
})

describe('tabTitleFromPrompt', () => {
  test('empty / whitespace-only prompts use the fallback', () => {
    expect(tabTitleFromPrompt(undefined)).toBe('New Task')
    expect(tabTitleFromPrompt('   \n\t ')).toBe('New Task')
    expect(tabTitleFromPrompt('', 'Untitled')).toBe('Untitled')
  })

  test('collapses whitespace into a single line', () => {
    expect(tabTitleFromPrompt('  fix\n the\tbutton  ')).toBe('fix the button')
  })

  test('short prompts are untouched', () => {
    expect(tabTitleFromPrompt('add zero-division handling')).toBe('add zero-division handling')
  })

  test('caps long prompts at 72 characters with an ellipsis', () => {
    const title = tabTitleFromPrompt('a'.repeat(100))
    expect(title).toBe(`${'a'.repeat(71)}…`)
    expect(Array.from(title)).toHaveLength(72)
  })

  test('does not split surrogate pairs at the cap', () => {
    const title = tabTitleFromPrompt('😀'.repeat(80))
    expect(title).toBe(`${'😀'.repeat(71)}…`)
    expect(title.includes('\uFFFD')).toBe(false)
  })
})

describe('findDraftTab', () => {
  test('matches only empty drafts for the requested project', () => {
    const tabs = [tab('a', null), tab('b', 'task-1'), tab('c', null, '~/q')]
    expect(findDraftTab(tabs, '~/p')?.id).toBe('a')
    expect(findDraftTab(tabs, '~/q')?.id).toBe('c')
    expect(findDraftTab(tabs, '~/missing')).toBeUndefined()
  })

  test('a task tab never counts as a reusable draft', () => {
    expect(findDraftTab([tab('a', 'task-1')], '~/p')).toBeUndefined()
  })
})

describe('neighborTabAfterClose', () => {
  test('selects the tab that takes the closed slot', () => {
    const tabs = [tab('a', 't1'), tab('b', 't2'), tab('c', 't3')]
    expect(neighborTabAfterClose(tabs, 'b')?.id).toBe('c')
  })

  test('falls back to the previous tab when closing the last one', () => {
    const tabs = [tab('a', 't1'), tab('b', 't2')]
    expect(neighborTabAfterClose(tabs, 'b')?.id).toBe('a')
  })

  test('returns null when the last remaining tab is closed', () => {
    expect(neighborTabAfterClose([tab('a', 't1')], 'a')).toBeNull()
  })

  test('returns null for an unknown tab id', () => {
    expect(neighborTabAfterClose([tab('a', 't1')], 'missing')).toBeNull()
  })
})

describe('retargetDraftTab', () => {
  test('moves a draft tab to another project in place and leaves the others alone', () => {
    const tabs = [tab('a', null), tab('b', 'task-1')]
    const next = retargetDraftTab(tabs, 'a', '~/q')
    expect(next).not.toBeNull()
    expect(next?.[0]).toMatchObject({ id: 'a', taskId: null, projectPath: '~/q' })
    expect(next?.[1]).toEqual(tabs[1])
    // Pure: the input list is never mutated.
    expect(tabs[0].projectPath).toBe('~/p')
    expect(next).not.toBe(tabs)
  })

  test('refuses a task tab (its host conversation owns the project)', () => {
    expect(retargetDraftTab([tab('b', 'task-1')], 'b', '~/q')).toBeNull()
  })

  test('refuses a missing or absent active tab', () => {
    expect(retargetDraftTab([tab('a', null)], null, '~/q')).toBeNull()
    expect(retargetDraftTab([tab('a', null)], 'missing', '~/q')).toBeNull()
  })

  test('keeps a null project path retargetable (folder not picked yet)', () => {
    const next = retargetDraftTab([tab('a', null, null)], 'a', '~/q')
    expect(next?.[0].projectPath).toBe('~/q')
  })

  test('preserves the draft tab’s per-tab composer selection', () => {
    const selection = { mode: 'plan' as const, model: 'p/m', reasoningEffort: 'high' }
    const tabs = [{ ...tab('a', null), selection }]
    const next = retargetDraftTab(tabs, 'a', '~/q')
    expect(next?.[0].selection).toEqual(selection)
  })
})

describe('isPristineDraftTab', () => {
  const clean = { textEmpty: true, sessionEmpty: true, queueEmpty: true }

  test('an unsent draft with no text, extras or queue is pristine', () => {
    expect(isPristineDraftTab(tab('a', null), clean)).toBe(true)
  })

  test('a task tab is never pristine (it owns a host conversation)', () => {
    expect(isPristineDraftTab(tab('a', 'task-1'), clean)).toBe(false)
  })

  test('any live state — text, composer extras or queued messages — makes it dirty', () => {
    expect(isPristineDraftTab(tab('a', null), { ...clean, textEmpty: false })).toBe(false)
    expect(isPristineDraftTab(tab('a', null), { ...clean, sessionEmpty: false })).toBe(false)
    expect(isPristineDraftTab(tab('a', null), { ...clean, queueEmpty: false })).toBe(false)
  })

  test('a selection-only change still counts as pristine', () => {
    const selected = {
      ...tab('a', null),
      selection: { mode: 'plan' as const, model: 'p/m', reasoningEffort: 'high' },
    }
    expect(isPristineDraftTab(selected, clean)).toBe(true)
  })

  test('a missing tab is never pristine', () => {
    expect(isPristineDraftTab(null, clean)).toBe(false)
    expect(isPristineDraftTab(undefined, clean)).toBe(false)
  })
})

describe('replaceDraftTabWithTask', () => {
  const next = {
    taskId: 'task-9',
    projectPath: '~/q',
    title: 'fix the button',
    selection: { mode: 'plan' as const },
  }

  test('replaces a draft tab in place, keeping its id and strip slot', () => {
    const tabs = [tab('a', 'task-1'), tab('b', null), tab('c', 'task-3')]
    const replaced = replaceDraftTabWithTask(tabs, 'b', next)
    expect(replaced).not.toBeNull()
    expect(replaced?.map((item) => item.id)).toEqual(['a', 'b', 'c'])
    expect(replaced?.[1]).toMatchObject({ id: 'b', ...next })
    expect(replaced?.[0]).toBe(tabs[0])
    expect(replaced?.[2]).toBe(tabs[2])
    // Pure: the input list and the replaced tab are never mutated.
    expect(tabs[1]).toMatchObject({ id: 'b', taskId: null, title: 'New Task' })
    expect(replaced).not.toBe(tabs)
  })

  test('refuses a task tab, a missing id, a null id or an empty task id', () => {
    const tabs = [tab('a', 'task-1'), tab('b', null)]
    expect(replaceDraftTabWithTask(tabs, 'a', next)).toBeNull()
    expect(replaceDraftTabWithTask(tabs, 'missing', next)).toBeNull()
    expect(replaceDraftTabWithTask(tabs, null, next)).toBeNull()
    expect(replaceDraftTabWithTask(tabs, 'b', { ...next, taskId: '' })).toBeNull()
  })
})

describe('neighborTabAfterRemoval', () => {
  test('a single removal behaves like neighborTabAfterClose', () => {
    const tabs = [tab('a', 't1'), tab('b', 't2'), tab('c', 't3')]
    expect(neighborTabAfterRemoval(tabs, 'b', new Set(['b']))?.id).toBe('c')
    expect(neighborTabAfterRemoval(tabs, 'c', new Set(['c']))?.id).toBe('b')
    expect(neighborTabAfterRemoval(tabs, 'a', new Set(['a']))?.id).toBe('b')
  })

  test('skips every removed tab when a project had several open tabs', () => {
    const tabs = [tab('a1', 't1'), tab('a2', 't2'), tab('b1', 't3')]
    expect(
      neighborTabAfterRemoval(tabs, 'a1', new Set(['a1', 'a2']))?.id
    ).toBe('b1')
  })

  test('falls back leftwards when the right side is removed too', () => {
    const tabs = [tab('b1', 't1'), tab('a1', 't2'), tab('a2', 't3')]
    expect(
      neighborTabAfterRemoval(tabs, 'a2', new Set(['a1', 'a2']))?.id
    ).toBe('b1')
  })

  test('falls back to the first survivor for a missing / null active id', () => {
    const tabs = [tab('a1', 't1'), tab('b1', 't2')]
    expect(neighborTabAfterRemoval(tabs, 'missing', new Set(['a1']))?.id).toBe('b1')
    expect(neighborTabAfterRemoval(tabs, null, new Set(['a1']))?.id).toBe('b1')
  })

  test('returns null when every tab is removed', () => {
    const tabs = [tab('a1', 't1'), tab('a2', 't2')]
    expect(neighborTabAfterRemoval(tabs, 'a1', new Set(['a1', 'a2']))).toBeNull()
    expect(neighborTabAfterRemoval([], null, new Set())).toBeNull()
  })
})

describe('makeTabId', () => {
  test('is prefixed, deterministic from its inputs and collision-resistant', () => {
    const a = makeTabId(1_700_000_000_000, 0.123456789)
    const b = makeTabId(1_700_000_000_000, 0.987654321)
    expect(a.startsWith('tab-')).toBe(true)
    expect(a).toBe(makeTabId(1_700_000_000_000, 0.123456789))
    expect(a).not.toBe(b)
  })
})

describe('moveWorkspaceTab', () => {
  const ids = (tabs: readonly WorkspaceTab[] | null) => tabs?.map((item) => item.id)

  test('moves a left tab to the right of its target', () => {
    const tabs = [tab('a', 't1'), tab('b', 't2'), tab('c', 't3')]
    expect(ids(moveWorkspaceTab(tabs, 'a', 'b', 'after'))).toEqual(['b', 'a', 'c'])
  })

  test('moves a right tab to the left of its target', () => {
    const tabs = [tab('a', 't1'), tab('b', 't2'), tab('c', 't3')]
    expect(ids(moveWorkspaceTab(tabs, 'c', 'b', 'before'))).toEqual(['a', 'c', 'b'])
  })

  test('dropping next to itself is a no-op', () => {
    const tabs = [tab('a', 't1'), tab('b', 't2')]
    expect(moveWorkspaceTab(tabs, 'a', 'a', 'after')).toBeNull()
    expect(moveWorkspaceTab(tabs, 'a', 'b', 'before')).toBeNull()
    expect(moveWorkspaceTab(tabs, 'b', 'a', 'after')).toBeNull()
  })

  test('unknown ids are ignored', () => {
    const tabs = [tab('a', 't1')]
    expect(moveWorkspaceTab(tabs, 'missing', 'a', 'after')).toBeNull()
    expect(moveWorkspaceTab(tabs, 'a', 'missing', 'before')).toBeNull()
  })

  test('never mutates the input order', () => {
    const tabs = [tab('a', 't1'), tab('b', 't2'), tab('c', 't3')]
    moveWorkspaceTab(tabs, 'c', 'a', 'before')
    expect(tabs.map((item) => item.id)).toEqual(['a', 'b', 'c'])
  })

  test('keeps the moved tab object (task/project metadata) intact', () => {
    const tabs = [tab('a', 't1'), tab('b', 't2')]
    const moved = moveWorkspaceTab(tabs, 'a', 'b', 'after')
    expect(moved?.[1]).toBe(tabs[0])
    expect(moved?.[1]).toMatchObject({ taskId: 't1', projectPath: '~/p' })
  })
})

describe('projectInitial', () => {
  test('uses the folder name on POSIX and Windows paths', () => {
    expect(projectInitial('/home/me/AnyBuff')).toBe('A')
    expect(projectInitial('C:\\Users\\me\\AnyBuff')).toBe('A')
  })

  test('ignores trailing separators and handles drive roots', () => {
    expect(projectInitial('/home/me/AnyBuff/')).toBe('A')
    expect(projectInitial('C:\\')).toBe('C')
  })

  test('skips leading dots so dotfolders still show a letter', () => {
    expect(projectInitial('/home/me/.config')).toBe('C')
  })

  test('uses a leading digit and falls back for punctuation-only names', () => {
    expect(projectInitial('/work/2024-plans')).toBe('2')
    expect(projectInitial('/work/...')).toBe('?')
  })

  test('handles non-Latin names and a missing project', () => {
    expect(projectInitial('/home/me/專案')).toBe('專')
    expect(projectInitial(null)).toBe('?')
    expect(projectInitial('')).toBe('?')
  })
})
