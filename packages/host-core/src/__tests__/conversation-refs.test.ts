/**
 * Conversation references (ADR-41) — token parsing, the sticky allowlist and
 * cross-project resolution.
 *
 * The sticky set is the security boundary: only ids the USER wrote in this
 * task can ever reach the `read_conversation` schema. An id written by the
 * assistant must never grant itself access.
 */

import { afterAll, describe, expect, test } from 'bun:test'

import { installHostEnv } from '../index'
import {
  MAX_CONVERSATION_REFS,
  collectStickyRefs,
  extractConversationTokens,
  resolveConversationRefs,
} from '../conversations'
import {
  applyEvent,
  beginUserTurn,
  dropSession,
  finishRun,
  getOrCreateSession,
} from '../sessions/session-store'
import { loadSettings, saveSettings, type TaskRecord } from '../settings/settings'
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

const PROJECT_A = '/tmp/conv-refs-project-a'
const PROJECT_B = '/tmp/conv-refs-project-b'

describe('extractConversationTokens', () => {
  test('parses @conv:<taskId> tokens and ignores everything else', () => {
    expect(extractConversationTokens('see @conv:abc123 and @conv:def-4_5 please')).toEqual([
      'abc123',
      'def-4_5',
    ])
    expect(extractConversationTokens('@conv:')).toEqual([])
    expect(extractConversationTokens('email me at a@conv:x.com')).toEqual([])
  })

  test('dedupes repeated ids and tolerates empty input', () => {
    expect(extractConversationTokens('@conv:a @conv:a @conv:b')).toEqual(['a', 'b'])
    expect(extractConversationTokens('')).toEqual([])
    expect(extractConversationTokens(undefined)).toEqual([])
  })
})

describe('collectStickyRefs', () => {
  test('trusts the supplied ids over the display text (title tokens)', () => {
    getOrCreateSession(PROJECT_A, 'Sticky one', 'sticky-one')
    beginUserTurn('sticky-one', 'no tokens here')
    // A current client resolves ids before sending and its draft carries the
    // conversation TITLE — scanning `@conv:Deploy script` would invent the id
    // `Deploy`, so the text is only a fallback.
    expect(collectStickyRefs('sticky-one', ['payload-id'], 'also @conv:Deploy script')).toEqual([
      'payload-id',
    ])
  })

  test('falls back to the display text when no ids were supplied (older client)', () => {
    getOrCreateSession(PROJECT_A, 'Sticky one b', 'sticky-one-b')
    beginUserTurn('sticky-one-b', 'no tokens here')
    expect(collectStickyRefs('sticky-one-b', undefined, 'also @conv:text-id')).toEqual([
      'text-id',
    ])
  })

  test('scans USER transcript messages so a follow-up needs no new @', () => {
    getOrCreateSession(PROJECT_A, 'Sticky two', 'sticky-two')
    beginUserTurn('sticky-two', 'compare with @conv:earlier-task')
    beginUserTurn('sticky-two', 'and what about its second point?')
    expect(collectStickyRefs('sticky-two', undefined, 'and what about its second point?')).toEqual([
      'earlier-task',
    ])
  })

  test('restores the sticky set from disk after an app restart', () => {
    getOrCreateSession(PROJECT_A, 'Restart me', 'sticky-disc')
    beginUserTurn('sticky-disc', 'see @conv:from-disk')
    applyEvent('sticky-disc', { type: 'stream', text: 'noted' })
    applyEvent('sticky-disc', { type: 'finish' })
    finishRun('sticky-disc', null, { interrupted: false })
    // Simulate a restart: the in-memory session is gone.
    dropSession('sticky-disc')

    expect(collectStickyRefs('sticky-disc', undefined, 'follow-up question')).toEqual([
      'from-disk',
    ])
  })

  test('never collects ids written by the assistant (no self-authorization)', () => {
    getOrCreateSession(PROJECT_A, 'Sticky three', 'sticky-three')
    beginUserTurn('sticky-three', 'plain question')
    applyEvent('sticky-three', { type: 'stream', text: 'Try reading @conv:secret-task' })
    expect(collectStickyRefs('sticky-three', undefined, 'plain question')).toEqual([])
  })

  test('keeps the ids of a title-form reference (ADR-41 metadata)', () => {
    getOrCreateSession(PROJECT_A, 'Sticky title', 'sticky-title')
    // The composer writes the conversation TITLE into displayText, so the ids
    // only exist on the transcript row.
    beginUserTurn('sticky-title', 'compare @conv:修正 login 流程 with ours', ['abc123'])
    expect(collectStickyRefs('sticky-title', undefined, 'and its second point?')).toEqual([
      'abc123',
    ])
  })

  test('keeps those ids across a restart (disk transcript)', () => {
    getOrCreateSession(PROJECT_A, 'Sticky title disk', 'sticky-title-disk')
    beginUserTurn('sticky-title-disk', 'see @conv:Deploy script', ['disk-id'])
    applyEvent('sticky-title-disk', { type: 'stream', text: 'noted' })
    applyEvent('sticky-title-disk', { type: 'finish' })
    finishRun('sticky-title-disk', null, { interrupted: false })
    dropSession('sticky-title-disk')

    expect(collectStickyRefs('sticky-title-disk', undefined, 'follow-up')).toEqual(['disk-id'])
  })
})

describe('resolveConversationRefs', () => {
  test('resolves ids across projects and reports unknown ids', () => {
    getOrCreateSession(PROJECT_A, 'Fix login flow', 'conv-a')
    getOrCreateSession(PROJECT_B, 'Deploy script', 'conv-b')

    const res = resolveConversationRefs(['conv-a', 'conv-b', 'conv-missing'])
    expect(res.refs.map((ref) => ref.taskId).sort()).toEqual(['conv-a', 'conv-b'])
    expect(res.refs.find((ref) => ref.taskId === 'conv-b')?.projectName).toBe(
      'conv-refs-project-b',
    )
    expect(res.refs.find((ref) => ref.taskId === 'conv-a')?.title).toBe('Fix login flow')
    expect(res.unknown).toEqual(['conv-missing'])
    expect(res.duplicates).toEqual([])
  })

  test('drops a task id that exists in two projects (fail-loud, never guessed)', () => {
    const settings = loadSettings()
    settings.projects = settings.projects ?? []
    settings.projects.push({
      path: '/tmp/conv-refs-dup-one',
      name: 'dup-one',
      tasks: [{ id: 'conv-dup', prompt: 'first owner', createdAt: 1 }],
    })
    settings.projects.push({
      path: '/tmp/conv-refs-dup-two',
      name: 'dup-two',
      tasks: [{ id: 'conv-dup', prompt: 'second owner', createdAt: 2 }],
    })
    saveSettings(settings)

    const res = resolveConversationRefs(['conv-dup'])
    expect(res.refs).toEqual([])
    expect(res.duplicates).toEqual(['conv-dup'])
  })

  test('caps the allowlist at MAX_CONVERSATION_REFS', () => {
    const ids: string[] = []
    for (let i = 0; i < MAX_CONVERSATION_REFS + 5; i += 1) {
      const taskId = `cap-task-${i}`
      getOrCreateSession(PROJECT_A, `Cap ${i}`, taskId)
      ids.push(taskId)
    }
    const res = resolveConversationRefs(ids)
    expect(res.refs.length).toBe(MAX_CONVERSATION_REFS)
    expect(res.unknown).toEqual([])
  })

  test('sorts the resolved refs by newest activity first', () => {
    const settings = loadSettings()
    settings.projects = settings.projects ?? []
    settings.projects.push({
      path: '/tmp/conv-refs-order',
      name: 'order',
      tasks: [
        { id: 'order-old', prompt: 'old', createdAt: 1, updatedAt: 100 },
        { id: 'order-new', prompt: 'new', createdAt: 2, updatedAt: 900 },
      ],
    })
    saveSettings(settings)

    const res = resolveConversationRefs(['order-old', 'order-new'])
    expect(res.refs.map((ref) => ref.taskId)).toEqual(['order-new', 'order-old'])
  })

  test('keeps this turn\'s ids even when older than the cap', () => {
    const settings = loadSettings()
    settings.projects = settings.projects ?? []
    const tasks: TaskRecord[] = []
    for (let i = 0; i < MAX_CONVERSATION_REFS + 5; i += 1) {
      tasks.push({
        id: `prio-new-${i}`,
        prompt: `new ${i}`,
        createdAt: i + 2,
        updatedAt: 10_000 + i,
      })
    }
    tasks.push({ id: 'prio-old', prompt: 'old but referenced now', createdAt: 1, updatedAt: 1 })
    settings.projects.push({ path: '/tmp/conv-refs-priority', name: 'priority', tasks })
    saveSettings(settings)

    const ids = tasks.map((task) => task.id)
    // The oldest id is normally the first one dropped by the cap.
    expect(resolveConversationRefs(ids).refs.map((ref) => ref.taskId)).not.toContain('prio-old')
    // A current-turn reference must survive.
    const res = resolveConversationRefs(ids, ['prio-old'])
    expect(res.refs.length).toBe(MAX_CONVERSATION_REFS)
    expect(res.refs.map((ref) => ref.taskId)).toContain('prio-old')
  })
})
