/**
 * Conversation fork (branch) contract.
 *
 * The renderer's assistant footer offers Fork; the host must copy the
 * transcript up to that message into a NEW task under the same project, and
 * truncate the SDK run state at the same turn so the fork keeps the model's
 * context instead of starting blank. The source conversation must never be
 * touched.
 */

import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'

import { installHostEnv } from '../index'
import { forkTask } from '../channels/handlers-projects'
import {
  applyEvent,
  beginUserTurn,
  dropSession,
  finishRun,
  forkSession,
  forkTaskTitle,
  getOrCreateSession,
  getSession,
  markRunning,
} from '../sessions/session-store'
import { getTaskSelection, listProjects, updateTaskSelection } from '../settings/settings'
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

const PROJECT = '/tmp/fork-task-project'

const HISTORY_AFTER_TURN_ONE = [
  { role: 'user', content: 'First question' },
  { role: 'assistant', content: 'First answer' },
]

const HISTORY_AFTER_TURN_TWO = [
  ...HISTORY_AFTER_TURN_ONE,
  { role: 'user', content: 'Second question' },
  { role: 'assistant', content: 'Second answer' },
]

function runState(history: unknown[], contextTokenCount: number): unknown {
  return {
    sessionState: { mainAgentState: { messageHistory: history, contextTokenCount } },
    output: { type: 'lastMessage', value: [] },
    traceSessionId: 'trace-1',
  }
}

/**
 * Turn 1: one question / answer → [user, assistant].
 * Turn 2: question → write_file tool card → answer → file-changes summary.
 * Transcript (mirrors the live event pipeline, incl. beginUserTurn's empty
 * assistant placeholder and the `finish` event that appends the file summary):
 * [user, assistant, user, assistant(empty), tool, assistant, file-changes]
 */
function seedConversation(taskId: string): string[] {
  getOrCreateSession(PROJECT, 'Fork me please', taskId)

  beginUserTurn(taskId, 'First question')
  applyEvent(taskId, { type: 'stream', text: 'First answer' })
  applyEvent(taskId, { type: 'finish' })
  finishRun(taskId, runState(HISTORY_AFTER_TURN_ONE, 500), { interrupted: false })

  beginUserTurn(taskId, 'Second question')
  applyEvent(taskId, {
    type: 'tool_call',
    toolName: 'write_file',
    toolCallId: 'tool-1',
    toolInput: { path: 'src/a.ts' },
    changedFiles: [{ path: 'src/a.ts', action: 'modify' }],
  })
  applyEvent(taskId, {
    type: 'tool_result',
    toolName: 'write_file',
    toolCallId: 'tool-1',
    message: 'ok',
  })
  applyEvent(taskId, { type: 'stream', text: 'Second answer' })
  applyEvent(taskId, { type: 'finish' })
  finishRun(taskId, runState(HISTORY_AFTER_TURN_TWO, 900), { interrupted: false })

  return getSession(taskId)!.transcript.map((item) => (item.kind === 'user' ? `user:${item.text}` : item.kind))
}

function taskPrompt(taskId: string): string | undefined {
  for (const project of listProjects()) {
    const task = project.tasks.find((t) => t.id === taskId)
    if (task) return task.prompt
  }
  return undefined
}

function taskTitleOf(taskId: string): string | undefined {
  for (const project of listProjects()) {
    const task = project.tasks.find((t) => t.id === taskId)
    if (task) return task.title
  }
  return undefined
}

describe('forkSession', () => {
  test('clones the transcript through the clicked assistant turn', () => {
    const taskId = 'fork-source-1'
    const before = seedConversation(taskId)
    expect(before).toEqual([
      'user:First question',
      'assistant',
      'user:Second question',
      'assistant',
      'tool',
      'assistant',
      'file-changes',
    ])

    const res = forkSession(taskId, 1)
    expect(res.ok).toBe(true)
    if (!res.ok) return

    // Source is untouched.
    expect(getSession(taskId)!.transcript.length).toBe(7)

    // Fork keeps the clicked turn only (plus nothing after it — the next row
    // is the second user prompt).
    const forked = getSession(res.taskId)!
    expect(forked.transcript.length).toBe(2)
    expect(forked.transcript[0]).toMatchObject({ kind: 'user', text: 'First question' })
    expect(forked.transcript[1]).toMatchObject({ kind: 'assistant', text: 'First answer' })

    // New task lives under the same project, titled as a fork.
    const project = listProjects().find((p) => p.path === PROJECT)
    expect(project?.tasks.some((t) => t.id === res.taskId)).toBe(true)
    expect(taskPrompt(res.taskId)).toBe('Fork me please (fork)')
    expect(taskTitleOf(res.taskId)).toBe('Fork me please (fork)')
  })

  test('prunes image-manifest entries created after the fork point', () => {
    const taskId = 'fork-source-image-prune'
    seedConversation(taskId)
    const sourceDir = join(env.dataDir, 'images', taskId)
    mkdirSync(sourceDir, { recursive: true })
    writeFileSync(
      join(sourceDir, 'manifest.json'),
      JSON.stringify({
        version: 1,
        images: {
          img_keep: { source: 'generated' },
          img_source: { source: 'edited', sourceImageIds: ['img_keep'] },
          img_drop: { source: 'generated' },
          img_attachment: { source: 'attachment' },
        },
      }),
    )
    const source = getSession(taskId)!
    source.transcript[1] = {
      ...source.transcript[1]!,
      tool: {
        toolName: 'generate_image',
        status: 'done',
        image: {
          image_id: 'img_source',
          path: join(sourceDir, 'img_source.png'),
          mimeType: 'image/png',
          width: 1024,
          height: 1024,
          editedFrom: ['img_keep'],
        },
      },
    }

    const res = forkSession(taskId, 1)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    const manifest = JSON.parse(
      readFileSync(join(env.dataDir, 'images', res.taskId, 'manifest.json'), 'utf8'),
    ) as { images: Record<string, unknown> }
    expect(Object.keys(manifest.images).sort()).toEqual([
      'img_attachment',
      'img_keep',
      'img_source',
    ])
  })

  test('keeps the turn’s trailing file-changes row but never the next turn', () => {
    const taskId = 'fork-source-2'
    seedConversation(taskId)

    const res = forkSession(taskId, 5)
    expect(res.ok).toBe(true)
    if (!res.ok) return

    const forked = getSession(res.taskId)!
    expect(forked.transcript.map((item) => item.kind)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
      'tool',
      'assistant',
      'file-changes',
    ])
  })

  test('truncates the SDK run state at the forked turn (context is kept)', () => {
    const taskId = 'fork-source-3'
    seedConversation(taskId)

    const res = forkSession(taskId, 1)
    expect(res.ok).toBe(true)
    if (!res.ok) return

    const state = getSession(res.taskId)!.runState as {
      sessionState: { mainAgentState: { messageHistory: unknown[]; contextTokenCount?: number } }
      output: { type: string }
    }
    expect(state.sessionState.mainAgentState.messageHistory).toEqual(HISTORY_AFTER_TURN_ONE)
    // The count described the whole source history — dropped, not guessed.
    expect(state.sessionState.mainAgentState.contextTokenCount).toBeUndefined()
    // Never inherit an error output (the fork must not open as "interrupted").
    expect(state.output.type).toBe('lastMessage')
  })

  test('forking the last turn keeps the full run state', () => {
    const taskId = 'fork-source-4'
    seedConversation(taskId)

    const res = forkSession(taskId, 5)
    expect(res.ok).toBe(true)
    if (!res.ok) return

    const state = getSession(res.taskId)!.runState as {
      sessionState: { mainAgentState: { messageHistory: unknown[] } }
    }
    expect(state.sessionState.mainAgentState.messageHistory).toEqual(HISTORY_AFTER_TURN_TWO)
  })

  test('inherits the source task’s mode/model/reasoning selection', () => {
    const taskId = 'fork-source-5'
    seedConversation(taskId)
    updateTaskSelection(taskId, {
      mode: 'plan',
      model: 'demo/model-a',
      reasoningEffort: 'low',
    })

    const res = forkSession(taskId, 5)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(getTaskSelection(res.taskId)).toEqual({
      mode: 'plan',
      model: 'demo/model-a',
      reasoningEffort: 'low',
    })
  })

  test('rejects user rows, out-of-range indexes and unknown tasks', () => {
    const taskId = 'fork-source-6'
    seedConversation(taskId)

    const userRow = forkSession(taskId, 0)
    expect(userRow.ok).toBe(false)
    if (!userRow.ok) expect(userRow.error).toContain('assistant')

    expect(forkSession(taskId, 99).ok).toBe(false)
    expect(forkSession(taskId, -1).ok).toBe(false)
    expect(forkSession('missing-task', 0).ok).toBe(false)
  })

  test('anchor text re-resolves the row when the renderer index drifted', () => {
    const taskId = 'fork-source-8'
    seedConversation(taskId)

    // Renderer-only rows (`!command` echoes) can push the visible index past
    // the persisted transcript; the text anchor must still land on turn 1.
    const res = forkSession(taskId, 8, 'First answer')
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(getSession(res.taskId)!.transcript.map((item) => item.kind)).toEqual([
      'user',
      'assistant',
    ])
  })

  test('a stale anchor that matches nothing is rejected', () => {
    const taskId = 'fork-source-9'
    seedConversation(taskId)
    expect(forkSession(taskId, 99, 'text that never existed').ok).toBe(false)
  })

  test('repeated prompts cut at the clicked turn, not the later duplicate', () => {
    const taskId = 'fork-source-10'
    getOrCreateSession(PROJECT, 'Repeat me', taskId)
    beginUserTurn(taskId, 'continue')
    applyEvent(taskId, { type: 'stream', text: 'First pass' })
    applyEvent(taskId, { type: 'finish' })
    finishRun(
      taskId,
      runState(
        [
          { role: 'user', content: 'continue' },
          { role: 'assistant', content: 'First pass' },
        ],
        100,
      ),
      { interrupted: false },
    )
    beginUserTurn(taskId, 'continue')
    applyEvent(taskId, { type: 'stream', text: 'Second pass' })
    applyEvent(taskId, { type: 'finish' })
    finishRun(
      taskId,
      runState(
        [
          { role: 'user', content: 'continue' },
          { role: 'assistant', content: 'First pass' },
          { role: 'user', content: 'continue' },
          { role: 'assistant', content: 'Second pass' },
        ],
        200,
      ),
      { interrupted: false },
    )

    const res = forkSession(taskId, 1)
    expect(res.ok).toBe(true)
    if (!res.ok) return

    const state = getSession(res.taskId)!.runState as {
      sessionState: { mainAgentState: { messageHistory: unknown[] } }
    }
    expect(state.sessionState.mainAgentState.messageHistory).toEqual([
      { role: 'user', content: 'continue' },
      { role: 'assistant', content: 'First pass' },
    ])
  })

  test('forks from disk when the session is not in memory (app restart)', () => {
    const taskId = 'fork-source-12'
    seedConversation(taskId)
    dropSession(taskId)

    const res = forkSession(taskId, 1)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    const forked = getSession(res.taskId)!
    expect(forked.transcript.map((item) => item.kind)).toEqual(['user', 'assistant'])
    const state = forked.runState as {
      sessionState: { mainAgentState: { messageHistory: unknown[] } }
    }
    expect(state.sessionState.mainAgentState.messageHistory).toEqual(HISTORY_AFTER_TURN_ONE)
  })

  test('a short anchor never prefix-matches a different answer', () => {
    const taskId = 'fork-source-14'
    getOrCreateSession(PROJECT, 'Short answers', taskId)
    beginUserTurn(taskId, 'Question one')
    applyEvent(taskId, { type: 'stream', text: 'Ok' })
    applyEvent(taskId, { type: 'finish' })
    finishRun(
      taskId,
      runState(
        [
          { role: 'user', content: 'Question one' },
          { role: 'assistant', content: 'Ok' },
        ],
        50,
      ),
      { interrupted: false },
    )
    beginUserTurn(taskId, 'Question two')
    applyEvent(taskId, { type: 'stream', text: 'Ok, here is a much longer answer to question two.' })
    applyEvent(taskId, { type: 'finish' })
    finishRun(
      taskId,
      runState(
        [
          { role: 'user', content: 'Question one' },
          { role: 'assistant', content: 'Ok' },
          { role: 'user', content: 'Question two' },
          { role: 'assistant', content: 'Ok, here is a much longer answer to question two.' },
        ],
        120,
      ),
      { interrupted: false },
    )

    // Drifted index + 2-char anchor: must land on the exact "Ok" turn, not the
    // later answer that merely starts with "Ok".
    const res = forkSession(taskId, 99, 'Ok')
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(getSession(res.taskId)!.transcript.map((item) => item.kind)).toEqual([
      'user',
      'assistant',
    ])
    expect((getSession(res.taskId)!.transcript[1] as { text?: string }).text).toBe('Ok')
  })

  test('forkTask refuses while the source task is running', () => {
    const taskId = 'fork-source-13'
    seedConversation(taskId)
    markRunning(taskId)
    try {
      const res = forkTask({ taskId, messageIndex: 1 }) as { ok: boolean; error?: string }
      expect(res.ok).toBe(false)
      expect(res.error).toContain('running')
    } finally {
      // Clears the running set (interrupted without an error note).
      finishRun(taskId, null, { interrupted: true })
    }
  })

  test('falls back to a transcript-only fork when the run state cannot be anchored', () => {
    const taskId = 'fork-source-7'
    getOrCreateSession(PROJECT, 'No anchor', taskId)
    beginUserTurn(taskId, 'Question without history')
    applyEvent(taskId, { type: 'stream', text: 'Answer without history' })
    finishRun(
      taskId,
      runState([{ role: 'user', content: 'some unrelated prompt' }], 42),
      { interrupted: false },
    )

    const res = forkSession(taskId, 1)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(getSession(res.taskId)!.transcript.map((item) => item.kind)).toEqual([
      'user',
      'assistant',
    ])
    expect(getSession(res.taskId)!.runState).toBeNull()
  })
})

describe('forkTaskTitle', () => {
  test('numbers nested forks', () => {
    expect(forkTaskTitle('Fix the guard')).toBe('Fix the guard (fork)')
    expect(forkTaskTitle('Fix the guard (fork)')).toBe('Fix the guard (fork 2)')
    expect(forkTaskTitle('Fix the guard (fork 2)')).toBe('Fix the guard (fork 3)')
  })

  test('falls back to a readable title for empty prompts', () => {
    expect(forkTaskTitle('   ')).toBe('Conversation (fork)')
  })
})
