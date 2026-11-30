/**
 * Finish-event model stamp: the host attaches the run's effective model
 * (`provider/model`) to the `finish` event, and the session store stamps it on
 * the assistant message that just completed — the renderer's hover footer
 * (model · time · copy) reads it back from the transcript.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { installHostEnv } from '../env'
import { noEncryptionSecrets } from './helpers'
import { applyEvent, dropSession, getOrCreateSession, getSession } from '../sessions/session-store'

const dataDir = mkdtempSync(join(tmpdir(), 'host-core-finish-model-'))
process.env.ANYBUFF_PROVIDER_CONFIG = join(dataDir, 'anybuff.json')

beforeAll(() => {
  installHostEnv({ paths: { dataDir, appDataDir: dataDir, homeDir: dataDir }, secrets: noEncryptionSecrets() })
})

afterAll(() => {
  try {
    rmSync(dataDir, { recursive: true, force: true })
  } catch {
    // best-effort cleanup
  }
})

let seq = 0
function freshTask(): string {
  seq += 1
  return getOrCreateSession('/tmp/finish-model-project', 'finish model stamp task', `finish-model-${seq}`).taskId
}

describe('finish event model stamp', () => {
  test('finish stamps the completing run model on the last assistant message', () => {
    const taskId = freshTask()
    applyEvent(taskId, { type: 'stream', text: 'Hello' })
    applyEvent(taskId, { type: 'finish', model: 'openai/gpt-5.5' })

    const transcript = getSession(taskId)?.transcript ?? []
    const last = transcript[transcript.length - 1]
    expect(last.kind).toBe('assistant')
    expect(last.model).toBe('openai/gpt-5.5')
    expect(typeof last.updatedAt).toBe('number')

    dropSession(taskId)
  })

  test('finish without a model leaves the transcript model field unset', () => {
    const taskId = freshTask()
    applyEvent(taskId, { type: 'stream', text: 'Hi' })
    applyEvent(taskId, { type: 'finish' })

    const transcript = getSession(taskId)?.transcript ?? []
    const last = transcript[transcript.length - 1]
    expect(last.kind).toBe('assistant')
    expect(last.model).toBeUndefined()

    dropSession(taskId)
  })
})
