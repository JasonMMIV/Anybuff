/**
 * Regression: creating a new conversation must make it discoverable to the
 * sidebar's immediate listProjects refresh.
 *
 * The renderer dispatches runPrompt and then listProjects without waiting for
 * the run — it relies on the task record existing by the time runPrompt yields
 * (see the comment in handlers-runs.runPrompt). When project-key resolution
 * was awaited before the record was created, that refresh missed the new
 * conversation and it only appeared after an app restart.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installHostEnv } from '../env'
import { abortRunChannel, runPrompt } from '../channels/handlers-runs'
import { listProjects } from '../settings/settings'
import { noEncryptionSecrets } from './helpers'

const dataDir = mkdtempSync(join(tmpdir(), 'host-core-run-visible-'))
const projectDir = mkdtempSync(join(dataDir, 'project-'))
process.env.ANYBUFF_PROVIDER_CONFIG = join(dataDir, 'anybuff.json')

/**
 * The default provider config points at the real vendor endpoints and the SDK
 * falls back to these env vars for credentials. This test intentionally lets
 * runPrompt reach startRun, so a developer with real keys exported would make
 * a billable network request. Missing keys make the run fail fast locally.
 */
const PROVIDER_KEY_ENV_VARS = [
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENROUTER_API_KEY',
] as const
const savedProviderKeyEnv = new Map<string, string | undefined>()

beforeAll(() => {
  installHostEnv({
    paths: { dataDir, appDataDir: dataDir, homeDir: dataDir },
    secrets: noEncryptionSecrets(),
  })
  for (const name of PROVIDER_KEY_ENV_VARS) {
    savedProviderKeyEnv.set(name, process.env[name])
    delete process.env[name]
  }
})

afterAll(() => {
  for (const [name, value] of savedProviderKeyEnv) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  try {
    rmSync(dataDir, { recursive: true, force: true })
  } catch {
    // best-effort cleanup
  }
})

/**
 * Abort the run started by the test and wait for it to settle. Runs from a
 * `finally` block so a failing assertion can never leave an SDK run behind.
 */
async function abortUntilSettled(taskId: string, pending: Promise<unknown>): Promise<void> {
  const deadline = Date.now() + 2_000
  while (Date.now() < deadline) {
    abortRunChannel({ taskId })
    const settled = await Promise.race([
      pending.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 25)),
    ])
    if (settled) return
  }
}

describe('runPrompt task-record visibility', () => {
  test('listProjects sees the new conversation before runPrompt yields', async () => {
    const taskId = 'sidebar-race-task'
    // Fire the prompt and DO NOT await it: the renderer calls listProjects
    // immediately after dispatching, so the record must already be on disk.
    const pending = runPrompt({
      cwd: projectDir,
      prompt: 'sidebar visibility',
      displayText: 'sidebar visibility',
      taskId,
    }).catch(() => ({ ok: false }))

    try {
      const listed = listProjects()
      const found = listed
        .flatMap((project) => project.tasks)
        .find((task) => task.id === taskId)
      expect(found).toBeDefined()
    } finally {
      // Tear the run down so the test process can exit (also on failure).
      await abortUntilSettled(taskId, pending)
    }
  })
})
