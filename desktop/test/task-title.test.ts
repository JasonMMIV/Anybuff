import { describe, expect, test } from 'bun:test'
import {
  capTaskTitle,
  collectTitleBackfillCandidates,
  taskTitle,
} from '../src/renderer/src/utils/task-title'

describe('taskTitle', () => {
  test('prefers the stored display title', () => {
    expect(taskTitle({ title: 'LLM title', prompt: 'raw prompt' })).toBe('LLM title')
  })

  test('falls back to the original prompt when the title is absent or blank', () => {
    expect(taskTitle({ prompt: 'raw prompt' })).toBe('raw prompt')
    expect(taskTitle({ title: '   ', prompt: 'raw prompt' })).toBe('raw prompt')
  })

  test('caps optimistic renames at the host limit', () => {
    expect(capTaskTitle('  ' + 'x'.repeat(200))).toHaveLength(120)
  })
})

describe('collectTitleBackfillCandidates', () => {
  test('collects title-less tasks and skips running ones', () => {
    const projects = [
      {
        tasks: [
          { id: 'a', title: 'named' },
          { id: 'b' },
          { id: 'c', title: '   ' },
        ],
      },
      { tasks: [{ id: 'd' }] },
    ]
    expect(collectTitleBackfillCandidates(projects, new Set(['d']))).toEqual(['b', 'c'])
  })

  test('returns an empty list when every task already has a title', () => {
    expect(
      collectTitleBackfillCandidates(
        [{ tasks: [{ id: 'a', title: 'named' }] }],
        new Set(),
      ),
    ).toEqual([])
  })
})
