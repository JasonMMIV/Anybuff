/**
 * Per-project task metadata cap (ADR-41 follow-up).
 *
 * The cap bounds the settings records that feed the sidebar and the `@conv:`
 * mention menu. Transcript files are unaffected. A project that receives many
 * sidebar moves must obey the same cap.
 */

import { afterAll, describe, expect, test } from 'bun:test'

import { installHostEnv } from '../index'
import {
  MAX_TASKS_PER_PROJECT,
  ensureProjectTask,
  loadSettings,
  moveTaskToProject,
  saveSettings,
  type TaskRecord,
} from '../index'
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

const PROJECT = '/tmp/task-cap-project'
const DEST = '/tmp/task-cap-destination'
const SOURCE = '/tmp/task-cap-source'

/** Newest-first, exactly how ensureProjectTask / listProjects keep the list. */
function records(count: number, prefix: string): TaskRecord[] {
  return Array.from({ length: count }, (_, i) => {
    const age = count - i
    return {
      id: `${prefix}-${age - 1}`,
      prompt: `${prefix} ${age - 1}`,
      createdAt: age,
      updatedAt: age,
    }
  })
}

describe('MAX_TASKS_PER_PROJECT', () => {
  test('is a named, non-trivial limit', () => {
    expect(MAX_TASKS_PER_PROJECT).toBe(500)
  })

  test('ensureProjectTask keeps the newest records and drops the oldest', () => {
    const settings = loadSettings()
    settings.projects = [
      { path: PROJECT, name: 'task-cap-project', tasks: records(MAX_TASKS_PER_PROJECT, 'old') },
    ]
    saveSettings(settings)

    const created = ensureProjectTask(PROJECT, 'the newest conversation')
    const project = (loadSettings().projects ?? []).find((p) => p.path === PROJECT)
    if (!project) throw new Error('expected the project to exist')
    expect(project.tasks.length).toBe(MAX_TASKS_PER_PROJECT)
    expect(project.tasks[0]?.id).toBe(created.id)
    // The oldest record was trimmed, not the newest.
    expect(project.tasks.some((task) => task.id === 'old-0')).toBe(false)
    expect(project.tasks.some((task) => task.id === `old-${MAX_TASKS_PER_PROJECT - 1}`)).toBe(true)
  })

  test('moveTaskToProject trims the destination to the cap (newest first)', () => {
    const settings = loadSettings()
    settings.projects = [
      { path: DEST, name: 'task-cap-destination', tasks: records(MAX_TASKS_PER_PROJECT, 'dest') },
      {
        path: SOURCE,
        name: 'task-cap-source',
        tasks: [{ id: 'move-me', prompt: 'move me', createdAt: 1 }],
      },
    ]
    saveSettings(settings)

    const result = moveTaskToProject('move-me', DEST)
    expect(result.ok).toBe(true)
    const destination = (loadSettings().projects ?? []).find((p) => p.path === DEST)
    if (!destination) throw new Error('expected the destination to exist')
    expect(destination.tasks.length).toBe(MAX_TASKS_PER_PROJECT)
    expect(destination.tasks[0]?.id).toBe('move-me')
    // The oldest destination record was trimmed.
    expect(destination.tasks.some((task) => task.id === 'dest-0')).toBe(false)
    expect(
      destination.tasks.some((task) => task.id === `dest-${MAX_TASKS_PER_PROJECT - 1}`),
    ).toBe(true)
  })
})
