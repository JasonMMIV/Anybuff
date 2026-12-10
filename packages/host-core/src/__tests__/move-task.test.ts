/**
 * Sidebar Move contract.
 *
 * A conversation is stored per project only as metadata — transcript and
 * run-state files are keyed by task id — so Move must re-home the record
 * without touching the conversation, update the in-memory session's cwd, and
 * refuse the same hazard as Delete/Fork: an active run.
 */

import { afterAll, describe, expect, test } from 'bun:test'

import { installHostEnv } from '../index'
import { moveTask } from '../channels/handlers-projects'
import {
  beginUserTurn,
  dropSession,
  finishRun,
  getOrCreateSession,
  getSession,
  markRunning,
} from '../sessions/session-store'
import {
  findTaskRecord,
  getTaskSelection,
  listProjects,
  loadTaskTranscript,
  touchProject,
  updateTaskSelection,
} from '../settings/settings'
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

const SOURCE = '/tmp/move-task-source'
const TARGET = '/tmp/move-task-target'

function seed(taskId: string): void {
  getOrCreateSession(SOURCE, 'Move me please', taskId)
  beginUserTurn(taskId, 'First question')
}

function projectFor(taskId: string): string | undefined {
  return listProjects().find((p) => p.tasks.some((t) => t.id === taskId))?.path
}

function taskCount(taskId: string): number {
  return listProjects().reduce(
    (count, project) => count + project.tasks.filter((t) => t.id === taskId).length,
    0,
  )
}

describe('moveTask', () => {
  test('re-homes the record, keeps the transcript and updates the session cwd', () => {
    const taskId = 'move-task-1'
    seed(taskId)
    updateTaskSelection(taskId, { mode: 'plan', model: 'demo/model-a' })
    touchProject(TARGET)
    expect(projectFor(taskId)).toBe(SOURCE)

    const res = moveTask({ taskId, projectPath: TARGET }) as {
      ok: boolean
      task?: { id: string }
      project?: { path: string }
      error?: string
    }
    expect(res.ok).toBe(true)
    expect(res.project?.path).toBe(TARGET)
    expect(res.task?.id).toBe(taskId)

    // Exactly one home, under the destination.
    expect(projectFor(taskId)).toBe(TARGET)
    expect(taskCount(taskId)).toBe(1)

    // Per-task metadata survives the move.
    expect(getTaskSelection(taskId)).toEqual({ mode: 'plan', model: 'demo/model-a' })

    // The source project no longer lists it.
    expect(
      listProjects().find((p) => p.path === SOURCE)?.tasks.some((t) => t.id === taskId),
    ).toBe(false)

    // Conversation files never move or change.
    const transcript = loadTaskTranscript(taskId) ?? []
    expect(transcript[0]).toMatchObject({ kind: 'user', text: 'First question' })

    // The live session follows the move, so the next turn runs in the new folder.
    expect(getSession(taskId)!.cwd).toBe(TARGET)

    // Disk state survives an app restart (in-memory session dropped).
    dropSession(taskId)
    expect(projectFor(taskId)).toBe(TARGET)
  })

  test('moving to the current project is an idempotent no-op', () => {
    const taskId = 'move-task-2'
    seed(taskId)
    touchProject(TARGET)

    expect((moveTask({ taskId, projectPath: TARGET }) as { ok: boolean }).ok).toBe(true)
    const before = findTaskRecord(taskId)!.task
    const projectOrderBefore = listProjects().map((p) => p.path)

    expect((moveTask({ taskId, projectPath: TARGET }) as { ok: boolean }).ok).toBe(true)
    expect(taskCount(taskId)).toBe(1)
    expect(projectFor(taskId)).toBe(TARGET)
    // The early return is a TRUE no-op: no re-stamp and no re-order.
    expect(findTaskRecord(taskId)!.task).toEqual(before)
    expect(listProjects().map((p) => p.path)).toEqual(projectOrderBefore)
  })

  test('refuses an unknown conversation and an unknown project', () => {
    touchProject(TARGET)
    const unknownTask = moveTask({
      taskId: 'no-such-task',
      projectPath: TARGET,
    }) as { ok: boolean; error?: string }
    expect(unknownTask.ok).toBe(false)
    expect(unknownTask.error).toContain('Conversation not found')

    const taskId = 'move-task-3'
    seed(taskId)
    const unknownProject = moveTask({
      taskId,
      projectPath: '/tmp/not-a-known-project',
    }) as { ok: boolean; error?: string }
    expect(unknownProject.ok).toBe(false)
    expect(unknownProject.error).toContain('Project not found')
    expect(projectFor(taskId)).toBe(SOURCE)
  })

  test('refuses while the conversation is running', () => {
    const taskId = 'move-task-4'
    seed(taskId)
    touchProject(TARGET)
    markRunning(taskId)
    try {
      const res = moveTask({ taskId, projectPath: TARGET }) as { ok: boolean; error?: string }
      expect(res.ok).toBe(false)
      expect(res.error).toContain('running')
      expect(projectFor(taskId)).toBe(SOURCE)
    } finally {
      // Clears the running set (interrupted without an error note).
      finishRun(taskId, null, { interrupted: true })
    }
  })
})
