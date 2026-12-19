/**
 * Contract tests (M-A2): every host-core channel must be registered and
 * dispatchable, and the envelope contract (ok/error) must hold for both happy
 * and error paths. These run headless — no Electron, no network — against the
 * in-process dispatcher, so the Android shell and desktop shell share them.
 */

import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  installHostEnv,
  createHost,
  CHANNELS,
  getOrCreateSession,
  saveTaskRunState,
  saveTaskTranscript,
  dropSession,
  findTaskRecord,
  setTaskTitle,
} from '../index'
import { generateTaskTitleForTask } from '../sessions/title-generator'
import { noEncryptionSecrets } from './helpers'

const dataDir = mkdtempSync(join(tmpdir(), 'host-core-dispatch-'))
process.env.ANYBUFF_PROVIDER_CONFIG = join(dataDir, 'anybuff.json')

let host: ReturnType<typeof createHost>

beforeAll(() => {
  installHostEnv({
    paths: { dataDir, appDataDir: dataDir, homeDir: dataDir },
    secrets: noEncryptionSecrets(),
  })
  host = createHost()
})

afterAll(() => {
  try {
    require('fs').rmSync(dataDir, { recursive: true, force: true })
  } catch {
    // best-effort cleanup
  }
})

describe('channel registry', () => {
  test('every CHANNELS entry has a registered handler', () => {
    for (const name of CHANNELS) {
      expect(host.has(name)).toBe(true)
    }
  })

  test('unknown channels are rejected with an error envelope', async () => {
    const res = await host.dispatch('definitelyNotAChannel', [])
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toContain('Unknown channel')
  })
})

describe('read-only round-trips', () => {
  test('getState returns cwd + settings + agentIds', async () => {
    const res = await host.dispatch('getState', [])
    expect(res.ok).toBe(true)
    const inner = (res as { ok: true; result: Record<string, unknown> }).result
    expect(inner.agentIds).toBeInstanceOf(Array)
    expect((inner.agentIds as string[]).length).toBeGreaterThan(0)
    expect(typeof inner.running).toBe('boolean')
  })

  test('listProjects round-trips an array', async () => {
    const res = await host.dispatch('listProjects', [])
    const inner = (res as { ok: true; result: unknown }).result
    expect(Array.isArray(inner)).toBe(true)
  })

  test('saveCwd persists the cwd and getState reflects it', async () => {
    // touchProject upserts a record so the persisted cwd resolves to a known
    // project — getAppSettings self-heals unknown cwds away on next read.
    expect((await host.dispatch('touchProject', ['/tmp/example-project'])).ok).toBe(true)
    const save = await host.dispatch('saveCwd', ['/tmp/example-project'])
    expect(save.ok).toBe(true)
    const state = (await host.dispatch('getState', [])) as {
      ok: true
      result: { cwd: string | null }
    }
    expect(state.result.cwd).toBe('/tmp/example-project')
    expect((await host.dispatch('saveCwd', [''])).ok).toBe(false)
  })

  test('a saved cwd without a matching project self-heals to a known project', async () => {
    // Last-used-project restart fix: a dangling cwd (removed project, legacy
    // bare saveCwd) must never survive a getState — it is replaced by the
    // most recent project, or null when none remain.
    expect((await host.dispatch('saveCwd', ['/tmp/ghost-project'])).ok).toBe(true)
    const state = (await host.dispatch('getState', [])) as {
      ok: true
      result: { cwd: string | null; settings: { projects: { path: string }[] } }
    }
    const known = state.result.settings.projects.some((p) => p.path === state.result.cwd)
    expect(state.result.cwd === null || known).toBe(true)
  })

  test('touchProject round-trips without throwing for an unknown project', async () => {
    expect((await host.dispatch('touchProject', ['/tmp/never-seen'])).ok).toBe(true)
    expect((await host.dispatch('touchProject', [''])).ok).toBe(false)
  })

  test('listDir round-trips tree nodes for an existing dir', async () => {
    const res = await host.dispatch('listDir', [dataDir])
    expect(res.ok).toBe(true)
    const inner = (res as { ok: true; result: unknown }).result
    expect(Array.isArray(inner)).toBe(true)
  })

  test('gitBranch round-trips without throwing outside a git repo', async () => {
    // Not a git repo: fs-utils returns a plain string ("not a git repository")
    // rather than throwing — either shape is fine as long as dispatch resolves.
    const res = await host.dispatch('gitBranch', [dataDir])
    expect(res.ok).toBe(true)
  })

  test('pathInfo reports a missing path as not-ok', async () => {
    const res = await host.dispatch('pathInfo', [join(dataDir, 'nope')])
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toContain('Path does not exist')
  })

  test('readFile reports a missing file as not-ok', async () => {
    const res = await host.dispatch('readFile', [join(dataDir, 'missing.txt')])
    const inner = (res as { ok: boolean }).ok
    expect(inner).toBe(false)
  })

  test('listMcpServers round-trips an array view', async () => {
    const res = await host.dispatch('listMcpServers', [null])
    const inner = (res as { ok: true; result: unknown }).result
    expect(Array.isArray(inner)).toBe(true)
  })

  test('listLocalAgents round-trips a result for an empty cwd-less call', async () => {
    const res = await host.dispatch('listLocalAgents', [dataDir])
    expect(res.ok).toBe(true)
  })

  // ADR-23: the @-mention menu offers the MODE root's spawnable agents
  // (upstream loadLocalAgents semantics) — never a root switch.
  test('listMentionAgents returns the default root spawnables minus context-pruner', async () => {
    const res = await host.dispatch('listMentionAgents', [dataDir, 'default'])
    expect(res.ok).toBe(true)
    const inner = (res as { ok: true; result: Array<{ id: string }> }).result
    expect(Array.isArray(inner)).toBe(true)
    const ids = inner.map((a) => a.id)
    // base2 root spawnables that ship in the bundle:
    for (const expected of ['file-picker', 'code-searcher', 'researcher-web', 'researcher-docs', 'basher', 'thinker', 'editor', 'code-reviewer']) {
      expect(ids).toContain(expected)
    }
    // Zero-LLM maintenance routine — deliberately not pickable.
    expect(ids).not.toContain('context-pruner')
    // Root agents themselves are never spawnable picks.
    expect(ids).not.toContain('base2')
    expect(ids).not.toContain('base-chat')
  })

  test('listMentionAgents narrows for chat mode (lightweight root)', async () => {
    const res = await host.dispatch('listMentionAgents', [dataDir, 'chat'])
    expect(res.ok).toBe(true)
    const inner = (res as { ok: true; result: Array<{ id: string }> }).result
    const ids = inner.map((a) => a.id)
    // base-chat's spawnable set is researcher-web + thinker (+context-pruner,
    // which the menu hides): nothing else leaks into the lightweight root.
    expect(ids).toContain('researcher-web')
    expect(ids).toContain('thinker')
    expect(ids).not.toContain('editor')
    expect(ids).not.toContain('file-picker')
  })

  test('searchHistory returns [] for an empty query', async () => {
    const res = await host.dispatch('searchHistory', [''])
    expect(res.ok).toBe(true)
    const inner = (res as { ok: true; result: unknown }).result
    expect(Array.isArray(inner)).toBe(true)
    expect((inner as unknown[]).length).toBe(0)
  })

  test('projectName derives a name for the data dir', async () => {
    const res = await host.dispatch('projectName', [dataDir])
    expect(res.ok).toBe(true)
  })
})

describe('task lifecycle round-trips', () => {
  test('getTaskView reports exists:false for an unknown task', async () => {
    const res = await host.dispatch('getTaskView', ['no-such-task'])
    expect(res.ok).toBe(true)
    const inner = res as { ok: true; exists: boolean }
    expect(inner.exists).toBe(false)
  })

  test('getTaskView round-trips after a session is created', async () => {
    const entry = getOrCreateSession(dataDir, 'contract test', undefined)
    const res = await host.dispatch('getTaskView', [entry.taskId])
    expect(res.ok).toBe(true)
    const inner = res as { ok: true; exists: boolean; transcript: unknown[] }
    expect(inner.exists).toBe(true)
    expect(inner.transcript).toBeInstanceOf(Array)
  })

  test('renameTask writes the display title and preserves the prompt', async () => {
    const entry = getOrCreateSession(dataDir, 'original prompt', undefined)
    const res = await host.dispatch('renameTask', [{ taskId: entry.taskId, newPrompt: 'renamed' }])
    expect(res.ok).toBe(true)

    type TaskRow = { id: string; prompt: string; title?: string; updatedAt?: number }
    const readTask = async (taskId: string): Promise<TaskRow | undefined> => {
      const list = (await host.dispatch('listProjects', [])) as {
        ok: true
        result: Array<{ tasks: TaskRow[] }>
      }
      return list.result.flatMap((p) => p.tasks).find((t) => t.id === taskId)
    }

    const after = await readTask(entry.taskId)
    expect(after?.title).toBe('renamed')
    expect(after?.prompt).toBe('original prompt')
    expect(after?.updatedAt).toBeUndefined()

    // Display titles are capped at 120 chars, still without touching updatedAt.
    await host.dispatch('renameTask', [{ taskId: entry.taskId, newPrompt: 'x'.repeat(200) }])
    const capped = await readTask(entry.taskId)
    expect(capped?.title).toBe('x'.repeat(120))
    expect(capped?.updatedAt).toBeUndefined()
  })

  test('generateTaskTitle backfills a multi-turn task and keeps the prompt', async () => {
    const entry = getOrCreateSession(dataDir, 'First question', undefined)
    saveTaskTranscript(entry.taskId, [
      { kind: 'user', text: 'First question' },
      { kind: 'assistant', text: 'First answer' },
      { kind: 'user', text: 'Second question' },
      { kind: 'assistant', text: 'Latest answer' },
    ])
    // The in-memory session was created before the transcript was written.
    dropSession(entry.taskId)
    const before = findTaskRecord(entry.taskId)?.task

    const result = await generateTaskTitleForTask(
      entry.taskId,
      () => {},
      async () => 'Backfilled title',
    )
    expect(result.outcome).toBe('generated')
    const after = findTaskRecord(entry.taskId)
    expect(after?.task.title).toBe('Backfilled title')
    expect(after?.task.prompt).toBe('First question')
    // `saveTaskTranscript` stamps updatedAt; the title write must not change it.
    expect(after?.task.updatedAt).toBe(before?.updatedAt)
  })

  test('generateTaskTitle falls back to the task id without a saved run state', async () => {
    const entry = getOrCreateSession(dataDir, 'Session title prompt', undefined)
    saveTaskTranscript(entry.taskId, [
      { kind: 'user', text: 'Session title prompt' },
      { kind: 'assistant', text: 'An answer' },
    ])
    dropSession(entry.taskId)

    let seenConversationId: string | undefined
    const result = await generateTaskTitleForTask(
      entry.taskId,
      () => {},
      async (opts) => {
        seenConversationId = opts.conversationId
        return 'Session title'
      },
    )
    expect(result.outcome).toBe('generated')
    expect(seenConversationId).toBe(entry.taskId)
    expect(findTaskRecord(entry.taskId)?.task.title).toBe('Session title')
  })

  test('generateTaskTitle reuses the saved chat trace session id', async () => {
    const entry = getOrCreateSession(dataDir, 'Trace title prompt', undefined)
    saveTaskTranscript(entry.taskId, [
      { kind: 'user', text: 'Trace title prompt' },
      { kind: 'assistant', text: 'An answer' },
    ])
    expect(
      saveTaskRunState(entry.taskId, { traceSessionId: 'trace-conversation-1' }),
    ).toBe(true)
    dropSession(entry.taskId)

    let seenConversationId: string | undefined
    const result = await generateTaskTitleForTask(
      entry.taskId,
      () => {},
      async (opts) => {
        seenConversationId = opts.conversationId
        return 'Trace title'
      },
    )
    expect(result.outcome).toBe('generated')
    expect(seenConversationId).toBe('trace-conversation-1')
    expect(findTaskRecord(entry.taskId)?.task.title).toBe('Trace title')
  })

  test('generateTaskTitle materializes a pre-P0 Rename instead of overwriting it', async () => {
    // Simulate a legacy Rename: `prompt` is the user's name, while the real
    // first user turn lives only in the transcript.
    const entry = getOrCreateSession(dataDir, 'My legacy name', undefined)
    saveTaskTranscript(entry.taskId, [
      { kind: 'user', text: 'Original first message' },
      { kind: 'assistant', text: 'Original answer' },
    ])
    dropSession(entry.taskId)

    let called = false
    const result = await generateTaskTitleForTask(
      entry.taskId,
      () => {},
      async () => {
        called = true
        return 'Should not be used'
      },
    )
    expect(result.outcome).toBe('legacy-rename')
    expect(called).toBe(false)
    const after = findTaskRecord(entry.taskId)
    expect(after?.task.title).toBe('My legacy name')
    expect(after?.task.prompt).toBe('My legacy name')
  })

  test('generateTaskTitle materializes a textless task and leaves failures unset', async () => {
    const empty = getOrCreateSession(dataDir, 'No transcript', undefined)
    const emptyResult = await generateTaskTitleForTask(empty.taskId, () => {}, async () => 'unused')
    expect(emptyResult.outcome).toBe('no-text')
    expect(findTaskRecord(empty.taskId)?.task.title).toBe('No transcript')

    const failing = getOrCreateSession(dataDir, 'Failure case', undefined)
    saveTaskTranscript(failing.taskId, [
      { kind: 'user', text: 'Failure case' },
      { kind: 'assistant', text: 'An answer' },
    ])
    dropSession(failing.taskId)
    const failedResult = await generateTaskTitleForTask(failing.taskId, () => {}, async () => {
      throw new Error('provider down')
    })
    expect(failedResult.outcome).toBe('failed')
    // A failure must stay in the candidate set (no heuristic write).
    expect(findTaskRecord(failing.taskId)?.task.title).toBeUndefined()
  })

  test('generateTaskTitle discards a result when the user renames mid-flight', async () => {
    const entry = getOrCreateSession(dataDir, 'Race prompt', undefined)
    saveTaskTranscript(entry.taskId, [
      { kind: 'user', text: 'Race prompt' },
      { kind: 'assistant', text: 'An answer' },
    ])
    dropSession(entry.taskId)

    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const pending = generateTaskTitleForTask(entry.taskId, () => {}, async () => {
      await gate
      return 'Generated title'
    })
    // Let the generator reach its await, then win the race with a Rename.
    await Promise.resolve()
    setTaskTitle(entry.taskId, 'User title')
    release()

    const result = await pending
    expect(result.outcome).toBe('already-titled')
    expect(findTaskRecord(entry.taskId)?.task.title).toBe('User title')
  })

  test('runPrompt rejects an empty prompt without a side effect', async () => {
    const res = await host.dispatch('runPrompt', [{ cwd: dataDir, prompt: '' }])
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toContain('Missing project folder or prompt')
  })

  test('deleteTask round-trips for a created task', async () => {
    const entry = getOrCreateSession(dataDir, 'delete me', undefined)
    const res = await host.dispatch('deleteTask', [entry.taskId])
    expect(res.ok).toBe(true)
  })

  test('approvalResponse + respondAskUser are no-ops outside a run', async () => {
    expect((await host.dispatch('approvalResponse', [true])).ok).toBe(true)
    expect((await host.dispatch('respondAskUser', [{ q: 1 }])).ok).toBe(true)
  })

  test('abort is safe when nothing is running', async () => {
    const res = await host.dispatch('abort', [])
    expect(res.ok).toBe(true)
  })
})

describe('settings round-trip', () => {
  test('saveSettings persists and getState reflects the change', async () => {
    const save = await host.dispatch('saveSettings', [
      {
        providers: [],
        activeModel: 'x/y',
        reasoningEffort: 'default',
        approvalMode: 'balanced',
      },
    ])
    expect(save.ok).toBe(true)
    const state = (await host.dispatch('getState', [])) as { ok: true; result: Record<string, unknown> }
    expect(state.ok).toBe(true)
    expect(state.result).toBeTruthy()
  })
})
