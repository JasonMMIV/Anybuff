import { describe, expect, test } from 'bun:test'

import {
  buildChatMap,
  oneLinePreview,
  resolveWaypoint,
  stepWaypoint,
  userWaypoints,
  type ChatMapRow,
} from '../src/renderer/src/utils/chat-nav'

interface Item {
  kind: string
  text?: string
  reasoning?: string
  ts?: number
}

const user = (text: string, ts?: number): Item => ({ kind: 'user', text, ts })
const assistant = (text: string, reasoning?: string, ts?: number): Item => ({
  kind: 'assistant',
  text,
  reasoning,
  ts,
})
const tool = (): Item => ({ kind: 'tool' })

describe('oneLinePreview', () => {
  test('collapses newlines and runs of whitespace', () => {
    expect(oneLinePreview('  hello\n\n   world\t!  ')).toBe('hello world !')
  })

  test('drops leaked think tags so reasoning never reaches the map', () => {
    expect(oneLinePreview('before <think>secret plan</think> after')).toBe('before after')
  })

  test('drops the injected run-parameter metadata block (ADR-24)', () => {
    expect(
      oneLinePreview(
        'Fix the bug\n<system>Structured run parameters (metadata — not spoken by the user):\n{"maxContextLength":700000}</system>'
      )
    ).toBe('Fix the bug')
  })

  test('drops inline media/file markers', () => {
    expect(oneLinePreview('[image:img_1] look [file:src/a.ts] here')).toBe('look here')
  })

  test('drops code-fence rows but keeps the code text inline', () => {
    expect(oneLinePreview('```ts\nconst a = 1\n```')).toBe('const a = 1')
  })

  test('truncates long bodies with an ellipsis', () => {
    const out = oneLinePreview('x'.repeat(500), 20)
    expect(out).toHaveLength(20)
    expect(out.endsWith('…')).toBe(true)
  })
})

describe('buildChatMap', () => {
  const asPreview = (rows: ChatMapRow[]) => rows.map((r) => [r.userText, r.assistantText])

  test('pairs one user question with the turn’s final answer', () => {
    const items = [
      user('first question'),
      assistant('Let me look at the file…'),
      tool(),
      assistant('final answer'),
      user('second question'),
      assistant('second answer'),
    ]
    const rows = buildChatMap(items)
    expect(asPreview(rows)).toEqual([
      ['first question', 'final answer'],
      ['second question', 'second answer'],
    ])
    expect(rows[0]).toMatchObject({ userIndex: 0, assistantIndex: 3 })
    expect(rows[1]).toMatchObject({ userIndex: 4, assistantIndex: 5 })
  })

  test('keeps consecutive user messages as their own rows', () => {
    const rows = buildChatMap([user('one'), user('two'), assistant('reply')])
    expect(asPreview(rows)).toEqual([
      ['one', ''],
      ['two', 'reply'],
    ])
  })

  test('keeps a trailing unanswered question', () => {
    const rows = buildChatMap([user('only'), assistant('')])
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ userText: 'only', assistantText: '' })
  })

  test('keeps an attachment-only question in the map', () => {
    const rows = buildChatMap([user('[image:img_1]'), assistant('looks good')])
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ userText: 'Attachment', assistantText: 'looks good' })
  })

  test('keeps orphan assistant prose so nothing disappears from the map', () => {
    const rows = buildChatMap([assistant('resumed answer'), user('next')])
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ userText: '', assistantText: 'resumed answer' })
    expect(rows[0].userIndex).toBeUndefined()
  })

  test('ignores tool / system / file-change / compaction rows', () => {
    const rows = buildChatMap([
      { kind: 'system', text: 'spawned' },
      { kind: 'compaction', text: 'compacted' },
      { kind: 'file-changes' },
      user('q'),
      tool(),
      assistant('a'),
    ])
    expect(asPreview(rows)).toEqual([['q', 'a']])
  })

  test('skips reasoning-only assistant items (no visible body)', () => {
    const rows = buildChatMap([user('q'), assistant('', 'long private reasoning'), assistant('ok')])
    expect(rows[0].assistantText).toBe('ok')
    expect(rows[0]).toMatchObject({ assistantIndex: 2 })
  })

  test('previews a plan-only reply from its plan body', () => {
    const rows = buildChatMap([user('plan this'), assistant('<PLAN>step one\nstep two</PLAN>')])
    expect(rows[0].assistantText).toBe('step one step two')
  })
})

describe('userWaypoints', () => {
  test('returns the indices of every user row', () => {
    expect(userWaypoints([assistant('a'), user('q1'), tool(), user('q2')])).toEqual([1, 3])
  })

  test('is empty when the transcript has no user rows', () => {
    expect(userWaypoints([assistant('a')])).toEqual([])
  })
})

describe('stepWaypoint', () => {
  test('steps forwards and backwards inside the list', () => {
    expect(stepWaypoint(1, 1, 3)).toBe(2)
    expect(stepWaypoint(1, -1, 3)).toBe(0)
  })

  test('returns null when the step runs past either end', () => {
    expect(stepWaypoint(0, -1, 3)).toBeNull()
    expect(stepWaypoint(2, 1, 3)).toBeNull()
  })

  test('returns null for an empty list', () => {
    expect(stepWaypoint(0, 1, 0)).toBeNull()
  })
})

describe('resolveWaypoint', () => {
  test('anchors on the last question starting at or above the reading line', () => {
    expect(resolveWaypoint([-400, -80, 120, 600], 32)).toBe(1)
  })

  test('falls back to the first waypoint when everything is below the line', () => {
    expect(resolveWaypoint([140, 700], 32)).toBe(0)
  })

  test('ignores unmounted rows', () => {
    expect(resolveWaypoint([null, -50, null, 400], 32)).toBe(1)
  })

  test('returns 0 for an empty list', () => {
    expect(resolveWaypoint([], 32)).toBe(0)
  })
})
