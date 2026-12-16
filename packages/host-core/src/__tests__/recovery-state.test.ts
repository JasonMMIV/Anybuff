import { afterAll, describe, expect, test } from 'bun:test'
import { readdirSync, statSync, utimesSync } from 'fs'
import { join } from 'path'
import { installHostEnv } from '../index'
import { buildResumableState, runStateHasUserPrompt } from '../sessions/session-store'
import { saveTaskCheckpoint, saveTaskRunState } from '../settings/settings'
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

/** Force deterministic file mtimes — mtimeMs resolution is too coarse to rely on. */
function stampRecoveryFiles(taskId: string, runStateAt: number | null, checkpointAt: number | null) {
  const tasksDir = join(env.dataDir, 'tasks')
  for (const file of readdirSync(tasksDir)) {
    if (!file.startsWith(taskId)) continue
    const at = file.endsWith('.checkpoint.json')
      ? checkpointAt
      : file.includes('runstate')
        ? runStateAt
        : null
    if (at !== null) utimesSync(join(tasksDir, file), new Date(at), new Date(at))
  }
}

function userPromptMessage(prompt: string) {
  return {
    role: 'user',
    tags: ['USER_PROMPT'],
    content: [{ type: 'text', text: prompt }],
  }
}

describe('ADR-45 runStateHasUserPrompt', () => {
  test('matches the turn prompt inside an already-appended USER_PROMPT message', () => {
    const state = {
      sessionState: {
        mainAgentState: {
          messageHistory: [userPromptMessage('Fix the reconnect bug\n\n<system>Structured run parameters…</system>')],
        },
      },
    }
    expect(runStateHasUserPrompt(state, 'Fix the reconnect bug')).toBe(true)
  })

  test('returns false when the history does not carry the prompt', () => {
    expect(
      runStateHasUserPrompt(
        { sessionState: { mainAgentState: { messageHistory: [userPromptMessage('a different prompt')] } } },
        'Fix the reconnect bug',
      ),
    ).toBe(false)
    expect(runStateHasUserPrompt({ sessionState: { mainAgentState: { messageHistory: [] } } }, 'x')).toBe(false)
    expect(runStateHasUserPrompt(undefined, 'x')).toBe(false)
  })

  test('short prompts do not substring-match unrelated history (prefix anchor)', () => {
    const state = {
      sessionState: {
        mainAgentState: { messageHistory: [userPromptMessage('look at this build output')] },
      },
    }
    expect(runStateHasUserPrompt(state, 'ok')).toBe(false)
  })

  test('blank prompts never match (nothing to dedupe)', () => {
    expect(runStateHasUserPrompt({ sessionState: { mainAgentState: { messageHistory: [userPromptMessage('x')] } } }, '   ')).toBe(false)
  })

  test('non-USER_PROMPT user messages are ignored (steering echoes etc.)', () => {
    const state = {
      sessionState: {
        mainAgentState: {
          messageHistory: [{ role: 'user', tags: [], content: [{ type: 'text', text: 'Fix the reconnect bug' }] }],
        },
      },
    }
    expect(runStateHasUserPrompt(state, 'Fix the reconnect bug')).toBe(false)
  })
})

describe('ADR-45 buildResumableState checkpoint priority', () => {
  test('returns null with no recovery files', () => {
    expect(buildResumableState('recovery-none')).toBeNull()
  })

  test('prefers the disk runstate when no checkpoint exists', () => {
    const state = { sessionState: { mainAgentState: { messageHistory: [userPromptMessage('turn one')] } } }
    expect(saveTaskRunState('recovery-rs', state)).toBe(true)
    stampRecoveryFiles('recovery-rs', 1000, null)
    const res = buildResumableState('recovery-rs')
    expect(res?.source).toBe('runstate')
    expect(res?.previousRun).toEqual(state)
  })

  test('a fresher checkpoint beats the stale runstate (crash recovery first)', () => {
    const stale = { sessionState: { mainAgentState: { messageHistory: [userPromptMessage('old turn')] } } }
    const snapshot = {
      sessionState: { mainAgentState: { messageHistory: [userPromptMessage('old turn'), userPromptMessage('mid-turn prompt')] } },
    }
    expect(saveTaskRunState('recovery-crash', stale)).toBe(true)
    expect(saveTaskCheckpoint('recovery-crash', snapshot)).toBe(true)
    stampRecoveryFiles('recovery-crash', 1000, 2000)
    const res = buildResumableState('recovery-crash')
    expect(res?.source).toBe('checkpoint')
    expect(res?.previousRun).toEqual(snapshot)
  })

  test('a stale checkpoint does NOT override the runstate', () => {
    const fresh = { sessionState: { mainAgentState: { messageHistory: [userPromptMessage('completed turn')] } } }
    expect(saveTaskRunState('recovery-stale-cp', fresh)).toBe(true)
    expect(saveTaskCheckpoint('recovery-stale-cp', { sessionState: { mainAgentState: { messageHistory: [] } } })).toBe(true)
    stampRecoveryFiles('recovery-stale-cp', 2000, 1000)
    const res = buildResumableState('recovery-stale-cp')
    expect(res?.source).toBe('runstate')
    expect(res?.previousRun).toEqual(fresh)
  })

  test('a first-round crash (checkpoint only, no runstate) still resumes', () => {
    const snapshot = { sessionState: { mainAgentState: { messageHistory: [userPromptMessage('first turn prompt')] } } }
    expect(saveTaskCheckpoint('recovery-first', snapshot)).toBe(true)
    stampRecoveryFiles('recovery-first', null, 1000)
    const res = buildResumableState('recovery-first')
    expect(res?.source).toBe('checkpoint')
    expect(res?.previousRun).toEqual(snapshot)
  })

  test('recovery stamping targets real files (self-contained guard)', () => {
    // Guard against the stamp helper silently matching nothing (which would
    // make the ordering tests vacuous). Writes its own files so the check
    // does not depend on test ordering.
    expect(saveTaskRunState('recovery-guard', { sessionState: {} })).toBe(true)
    expect(saveTaskCheckpoint('recovery-guard', { sessionState: {} })).toBe(true)
    const tasksDir = join(env.dataDir, 'tasks')
    const files = readdirSync(tasksDir).filter((f) => f.startsWith('recovery-guard'))
    expect(files.some((f) => f.includes('runstate'))).toBe(true)
    expect(files.some((f) => f.endsWith('.checkpoint.json'))).toBe(true)
    for (const file of files) {
      expect(Number.isFinite(statSync(join(tasksDir, file)).mtimeMs)).toBe(true)
    }
  })
})
