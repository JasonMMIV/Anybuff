import { describe, expect, test } from 'bun:test'

import {
  moveTaskBetweenProjects,
  retargetQueuedCwd,
  retargetTabProjectPath,
} from '../src/renderer/src/utils/move-conversation'

const PROJECTS = [
  {
    path: '/work/alpha',
    name: 'alpha',
    tasks: [
      { id: 't1', prompt: 'Move me please', createdAt: 1 },
      { id: 't2', prompt: 'Stays here', createdAt: 2 },
    ],
  },
  {
    path: '/work/beta',
    name: 'beta',
    tasks: [{ id: 't3', prompt: 'Other chat', createdAt: 1 }],
  },
]

describe('moveTaskBetweenProjects', () => {
  test('moves the conversation to the top of the destination only', () => {
    const next = moveTaskBetweenProjects(PROJECTS, 't1', '/work/beta')
    const alpha = next.find((p) => p.path === '/work/alpha')!
    const beta = next.find((p) => p.path === '/work/beta')!
    expect(alpha.tasks.map((t) => t.id)).toEqual(['t2'])
    expect(beta.tasks.map((t) => t.id)).toEqual(['t1', 't3'])
    expect(typeof beta.tasks[0].updatedAt).toBe('number')
    // Source list is never mutated.
    expect(PROJECTS[0].tasks.map((t) => t.id)).toEqual(['t1', 't2'])
  })

  test('returns the same reference for impossible moves', () => {
    expect(moveTaskBetweenProjects(PROJECTS, 't1', '/work/alpha')).toBe(PROJECTS)
    expect(moveTaskBetweenProjects(PROJECTS, 't1', '/work/nowhere')).toBe(PROJECTS)
    expect(moveTaskBetweenProjects(PROJECTS, 'missing', '/work/beta')).toBe(PROJECTS)
  })
})

describe('retargetTabProjectPath', () => {
  test('updates only the moved conversation’s tab', () => {
    const tabs = [
      { id: 'a', taskId: 't1', projectPath: '/work/alpha' },
      { id: 'b', taskId: 't9', projectPath: '/work/alpha' },
    ]
    const next = retargetTabProjectPath(tabs, 't1', '/work/beta')
    expect(next[0].projectPath).toBe('/work/beta')
    expect(next[1].projectPath).toBe('/work/alpha')
    expect(tabs[0].projectPath).toBe('/work/alpha')
  })

  test('returns the same reference when nothing changes', () => {
    const tabs = [{ id: 'a', taskId: 't9', projectPath: '/work/alpha' }]
    expect(retargetTabProjectPath(tabs, 't1', '/work/beta')).toBe(tabs)
  })
})

describe('retargetQueuedCwd', () => {
  test('carries parked prompts of the moved conversation only', () => {
    const queued = [
      { id: 'm1', taskId: 't1', cwd: '/work/alpha' },
      { id: 'm2', taskId: 't9', cwd: '/work/alpha' },
      { id: 'm3', taskId: null, cwd: '/work/alpha' },
    ]
    const next = retargetQueuedCwd(queued, 't1', '/work/beta')
    expect(next.map((m) => m.cwd)).toEqual(['/work/beta', '/work/alpha', '/work/alpha'])
    expect(queued[0].cwd).toBe('/work/alpha')
  })
})
