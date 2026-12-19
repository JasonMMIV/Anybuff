/**
 * Conversation-title generator (host side).
 *
 * Auto path: after the first successful turn, one one-shot utility call names
 * the conversation. Manual path (Settings → Generate missing titles) shares the
 * same writer with `scope: 'history'`.
 *
 * Failure never writes `title`: a transient provider error must leave the task
 * in the candidate set so the backfill can retry it later.
 */

import { generateUtilityText } from '@codebuff/sdk'

import type { TaskMessage } from '../contracts/types'
import {
  findTaskRecord,
  getAppSettings,
  getProviderApiKeyOverrides,
  loadTaskRunState,
  loadTaskTranscript,
  setTaskTitle,
  type TaskRecord,
} from '../settings/settings'
import { getSession } from './session-store'
import {
  buildConversationTitlePrompt,
  extractTitleInput,
  sanitizeGeneratedTitle,
  taskDisplayTitle,
  type TitleScope,
} from './task-title'

// A titled model may use native reasoning even when no effort key is sent
// (glm-5.3-flash's seed default is `high`). The token cap bounds cost; the
// timeout is only a circuit breaker for a wedged request, so keep it long
// enough that a slow 2048-token completion is not aborted after paying for it.
// These are caps, not spend — a normal title still uses only a few tokens.
const DEFAULT_TIMEOUT_MS = 120_000
const DEFAULT_MAX_OUTPUT_TOKENS = 2_048

/** Tasks with a generation in flight (auto and manual share this set). */
const inFlight = new Set<string>()

type EmitTitleFn = (title: string) => void

export interface GenerateTitleOptions {
  model: string
  prompt: string
  apiKeyOverrides: Record<string, string>
  maxOutputTokens: number
  timeoutMs: number
  /** Stable conversation id for provider session-attribution headers. */
  conversationId?: string
}

export type GenerateTitleFn = (opts: GenerateTitleOptions) => Promise<string>

export type TitleGenerationOutcome = 'generated' | 'failed' | 'skipped' | 'in-flight'

const warnedTitleModels = new Set<string>()

function resolveTitleModel(task: TaskRecord): string {
  const settings = getAppSettings()
  const override = settings.titleModel?.trim()
  if (override) {
    const slash = override.indexOf('/')
    const providerId = slash > 0 ? override.slice(0, slash) : ''
    if (providerId && settings.providers.some((p) => p.id === providerId)) {
      return override
    }
    // The provider may have been deleted after the route was saved. Ignoring
    // the stale override is safer than disabling titles for every conversation.
    if (!warnedTitleModels.has(override)) {
      warnedTitleModels.add(override)
      console.warn(`[anybuff-title] ignoring unknown titleModel=${override}`)
    }
  }
  return (task.selection?.model?.trim() || settings.activeModel?.trim() || '').trim()
}

function logFallback(taskId: string, model: string, startedAt: number, reason: unknown): void {
  const detail = reason instanceof Error ? reason.message : String(reason ?? 'unknown')
  // Android's ProotRunner only mirrors error-ish host lines into EngineLog;
  // keep the word `error` in the prefix so a failed title is diagnosable from
  // Settings → Engine log without adb.
  console.error(
    `[anybuff-title] error task=${taskId.slice(0, 8)} model=${model || 'unset'} ms=${Date.now() - startedAt} fallback=${detail.slice(0, 160)}`,
  )
}

/** Reuse the chat run's provider identity; legacy/imported tasks fall back to taskId. */
function resolveProviderConversationId(taskId: string): string {
  const runState = getSession(taskId)?.runState ?? loadTaskRunState(taskId)
  if (runState && typeof runState === 'object' && !Array.isArray(runState)) {
    const traceSessionId = (runState as { traceSessionId?: unknown }).traceSessionId
    if (typeof traceSessionId === 'string' && traceSessionId.trim()) {
      return traceSessionId
    }
  }
  return taskId
}

/**
 * Shared writer: guards the title lock, calls the model, sanitizes, re-reads
 * the record, then writes `title` + emits the event. Callers decide the input
 * scope and the model.
 */
export async function runTitleGeneration(
  taskId: string,
  opts: { transcript: readonly TaskMessage[]; scope: TitleScope; model: string },
  emit: EmitTitleFn,
  generate: GenerateTitleFn = generateUtilityText,
): Promise<TitleGenerationOutcome> {
  const current = findTaskRecord(taskId)
  if (!current || current.task.title?.trim()) return 'skipped'
  if (!opts.model) return 'skipped'
  if (inFlight.has(taskId)) return 'in-flight'

  const input = extractTitleInput(opts.transcript, opts.scope)
  if (!input.firstMessage) return 'skipped'

  const startedAt = Date.now()
  inFlight.add(taskId)
  try {
    const raw = await generate({
      model: opts.model,
      prompt: buildConversationTitlePrompt(input.firstMessage, input.finalAnswer),
      apiKeyOverrides: getProviderApiKeyOverrides(),
      maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      // Match the chat run's session attribution whenever its run state is
      // available; taskId remains the stable legacy/import fallback.
      conversationId: resolveProviderConversationId(taskId),
    })
    const title = sanitizeGeneratedTitle(raw, input.firstMessage)
    if (!title) {
      logFallback(taskId, opts.model, startedAt, 'empty-or-rejected-title')
      return 'failed'
    }

    // Snapshot + re-read: a user Rename (or another generator) may have won
    // while the request was in flight.
    const after = findTaskRecord(taskId)
    if (!after || after.task.title?.trim()) return 'skipped'

    setTaskTitle(taskId, title)
    emit(title)
    console.info(
      `[anybuff-title] task=${taskId.slice(0, 8)} model=${opts.model} ms=${Date.now() - startedAt} ok`,
    )
    return 'generated'
  } catch (error) {
    logFallback(taskId, opts.model, startedAt, error)
    return 'failed'
  } finally {
    inFlight.delete(taskId)
  }
}

/**
 * Auto path: only the first successful turn of a new conversation, and only
 * when the user enabled the feature and is not in Lite cost mode.
 */
/**
 * Manual / backfill path: generate for any title-less task (any number of
 * turns). A task whose `prompt` no longer matches its first user turn is a
 * pre-P0 Rename; materialize the current display title instead of overwriting
 * the user's name, so the candidate count can still converge.
 */
export type ManualTitleOutcome =
  | 'generated'
  | 'legacy-rename'
  | 'no-text'
  | 'already-titled'
  | 'in-flight'
  | 'missing'
  | 'failed'

export interface ManualTitleResult {
  outcome: ManualTitleOutcome
  title?: string
}

export async function generateTaskTitleForTask(
  taskId: string,
  emit: EmitTitleFn,
  generate: GenerateTitleFn = generateUtilityText,
): Promise<ManualTitleResult> {
  const record = findTaskRecord(taskId)
  if (!record) return { outcome: 'missing' }
  if (record.task.title?.trim()) return { outcome: 'already-titled' }
  if (inFlight.has(taskId)) return { outcome: 'in-flight' }

  const transcript = getSession(taskId)?.transcript ?? loadTaskTranscript(taskId) ?? []
  const input = extractTitleInput(transcript, 'history')

  const expectedPrompt = input.firstUserText.trim().slice(0, 300)
  const legacyRename = input.userCount > 0 && record.task.prompt !== expectedPrompt
  const hasNothingToName =
    !input.firstMessage || (!input.firstUserText && !input.finalAnswer)

  if (legacyRename || hasNothingToName) {
    const current = findTaskRecord(taskId)
    if (!current || current.task.title?.trim()) return { outcome: 'already-titled' }
    const materialized = taskDisplayTitle(current.task)
    // `taskDisplayTitle` never returns an empty string, so a false here means
    // the task was deleted between the read and the write.
    if (!setTaskTitle(taskId, materialized)) return { outcome: 'missing' }
    emit(materialized)
    return { outcome: legacyRename ? 'legacy-rename' : 'no-text' }
  }

  const model = resolveTitleModel(record.task)
  if (!model) return { outcome: 'failed' }
  const outcome = await runTitleGeneration(
    taskId,
    { transcript, scope: 'history', model },
    emit,
    generate,
  )
  if (outcome === 'generated') {
    return { outcome: 'generated', title: findTaskRecord(taskId)?.task.title }
  }
  if (outcome === 'in-flight') return { outcome: 'in-flight' }
  if (outcome === 'skipped') return { outcome: 'already-titled' }
  return { outcome: 'failed' }
}

export async function maybeGenerateConversationTitle(
  taskId: string,
  emit: EmitTitleFn,
  generate: GenerateTitleFn = generateUtilityText,
): Promise<TitleGenerationOutcome> {
  const record = findTaskRecord(taskId)
  if (!record || record.task.title?.trim()) return 'skipped'

  const settings = getAppSettings()
  if (!settings.titleGenerationEnabled) return 'skipped'
  if (settings.costMode === 'lite') return 'skipped'

  const transcript = getSession(taskId)?.transcript ?? loadTaskTranscript(taskId) ?? []
  const input = extractTitleInput(transcript, 'first-turn')
  // One user turn only: old conversations (and Send-now steering) never get
  // an automatic title — the Settings backfill is their recovery path.
  if (input.userCount !== 1) return 'skipped'

  return runTitleGeneration(
    taskId,
    { transcript, scope: 'first-turn', model: resolveTitleModel(record.task) },
    emit,
    generate,
  )
}
