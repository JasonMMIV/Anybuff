import type { FileChange, TaskMessage } from '../settings/settings'
import {
  deleteTaskCheckpoint,
  ensureProjectTask,
  findTaskRecord,
  getRecoveryFileInfo,
  loadTaskCheckpoint,
  loadTaskRunState,
  loadTaskTranscript,
  makeTaskId,
  saveTaskRunState,
  saveTaskTranscript,
  setTaskTitle,
  updateTaskSelection
} from '../settings/settings'
import { writeFileAtomic } from '../files/atomic-write'
import { taskDisplayTitle } from './task-title'
import { hostPaths } from '../env'
import { cpSync, existsSync, readFileSync, rmSync } from 'fs'
import { join } from 'path'
import {
  COMPACT_SKIPPED_ACTION,
  COMPACT_SKIPPED_MESSAGE,
} from '@codebuff/common/constants/compaction'
import { isContextOverflowMessage } from '@codebuff/sdk'

/**
 * Main-process session store — the single source of truth for conversations.
 *
 * The renderer is a pure view: it renders either a snapshot from this store or
 * live events tagged with a taskId. Conversation state (transcript + SDK run
 * state) lives here so that navigating away mid-run, closing the window, or
 * reloading the renderer can never lose history.
 */

/**
 * Mirrors the renderer's UiEvent shape (structural subset). `model` stays —
 * the finish event carries the run's effective model so applyEvent can stamp
 * it onto the assistant message that just completed.
 */
export type StoreEvent = Omit<
  import('../contracts/types').UiEvent,
  'taskId' | 'action' | 'used' | 'max' | 'totalCost' | 'queryInput' | 'queryIndex' | 'raw' | 'attempt' | 'maxAttempts' | 'nextAt'
> & {
  changedFiles?: FileChange[]
  todos?: { task: string; completed: boolean }[]
}

export interface SessionEntry {
  taskId: string
  cwd: string
  transcript: TaskMessage[]
  runState: unknown | null
  status: 'idle' | 'running' | 'interrupted'
}

import type { TaskViewSnapshot } from '../contracts/types'
/** Canonical snapshot shape (contracts/types.ts) — re-exported for old imports. */
export type { TaskViewSnapshot } from '../contracts/types'

const sessions = new Map<string, SessionEntry>()
/** Tasks with an active run. A Set (not a scalar) is the concurrency source of
 *  truth; `getRunningTaskId()` stays as a compatibility view for the old
 *  single-run callers. */
const runningTaskIds = new Set<string>()

/** Tools hidden from the conversation timeline (mirrors the renderer's list). */
function isSilentTool(name?: string): boolean {
  if (!name) return false
  const n = name.toLowerCase().trim()
  return (
    n === 'git_status' ||
    n === 'suggest_followups' ||
    n === 'check_job' ||
    n === 'check_background_agent' ||
    n === 'list_jobs' ||
    n === 'end_turn' ||
    n === 'add_message' ||
    n === 'set_messages' ||
    n === 'set_output' ||
    n === 'spawn_agents' ||
    n === 'spawn_agent_inline' ||
    n === 'run_file_change_hooks' ||
    n === 'run_targeted_validation'
  )
}

/* ─── Transcript building (mirrors the renderer's chat-item logic) ─── */

type Accum = {
  changedFiles: FileChange[]
}

const accums = new Map<string, Accum>()

function accumOf(taskId: string): Accum {
  let a = accums.get(taskId)
  if (!a) {
    a = { changedFiles: [] }
    accums.set(taskId, a)
  }
  return a
}

function lastIsAssistant(entry: SessionEntry): boolean {
  const last = entry.transcript[entry.transcript.length - 1]
  return Boolean(last && last.kind === 'assistant')
}

function pushSystem(entry: SessionEntry, text: string): void {
  entry.transcript.push({ kind: 'system', text, createdAt: Date.now() })
}

/**
 * Locate the card a `tool_result` belongs to.
 *
 * Every tool_call/tool_result pair carries a stable `toolCallId`. When a turn
 * batches several tool calls, all the cards exist before the first result
 * arrives — positional matching ("the most recently started card") then binds
 * every result to the wrong card: earlier tools sit on "Running…" forever and
 * the last one shows the wrong output. Matching by id resolves any batch order
 * and ignores names on purpose (MCP results carry the STRIPPED tool name:
 * `context7__fetch_docs` on the call vs `fetch_docs` on the result). The name
 * fallback only serves legacy events without an id; never guess.
 */
function findToolResultIndex(transcript: TaskMessage[], ev: StoreEvent): number {
  if (ev.toolCallId) {
    for (let i = transcript.length - 1; i >= 0; i--) {
      const item = transcript[i]
      if (
        item.kind === 'tool' &&
        item.tool &&
        item.tool.status === 'running' &&
        item.tool.toolCallId === ev.toolCallId
      ) {
        return i
      }
    }
    return -1
  }
  for (let i = transcript.length - 1; i >= 0; i--) {
    const item = transcript[i]
    if (
      item.kind === 'tool' &&
      item.tool &&
      item.tool.status === 'running' &&
      item.tool.toolName === (ev.toolName ?? 'tool')
    ) {
      return i
    }
  }
  return -1
}

/**
 * Close out cards still marked running once their run is over (Stop mid-tool,
 * crash restart, a result event that never arrived). A finished transcript
 * showing "Running…" forever is stale UI — see findToolResultIndex.
 */
function sweepRunningTools(transcript: TaskMessage[], status: 'done' | 'interrupted'): void {
  for (const item of transcript) {
    if (item.kind === 'tool' && item.tool && item.tool.status === 'running') {
      item.tool = { ...item.tool, status }
      item.updatedAt = Date.now()
    }
  }
}

/**
 * Apply a normalized SDK event to the session transcript.
 * The logic mirrors the renderer's event handler so persisted transcripts look
 * identical to what the user saw live.
 */
export function applyEvent(taskId: string, ev: StoreEvent): void {
  const entry = sessions.get(taskId)
  if (!entry) return
  switch (ev.type) {
    case 'stream': {
      const chunk = ev.text ?? ''
      if (!chunk) return
      if (lastIsAssistant(entry)) {
        const last = entry.transcript[entry.transcript.length - 1]
        last.text = (last.text ?? '') + chunk
      } else {
        entry.transcript.push({ kind: 'assistant', text: chunk, createdAt: Date.now() })
      }
      persistSoon(entry)
      return
    }
    case 'reasoning_stream':
    case 'reasoning_delta': {
      const delta = ev.text ?? ''
      if (!delta) return
      if (lastIsAssistant(entry)) {
        const last = entry.transcript[entry.transcript.length - 1]
        last.reasoning = (last.reasoning ?? '') + delta
      } else {
        entry.transcript.push({ kind: 'assistant', text: '', reasoning: delta, createdAt: Date.now() })
      }
      persistSoon(entry)
      return
    }
    case 'tool_call':
    case 'tool_start': {
      if (isSilentTool(ev.toolName)) return
      if (ev.changedFiles?.length) {
        accumOf(taskId).changedFiles.push(...ev.changedFiles)
      }
      const tool: NonNullable<TaskMessage['tool']> = {
        toolName: ev.toolName ?? 'tool',
        status: 'running',
        toolCallId: ev.toolCallId,
        agentType: ev.agentType,
        todos: ev.toolName === 'write_todos' && Array.isArray(ev.todos) ? ev.todos : undefined,
        toolInput: ev.toolInput,
        blockedPaths: ev.blockedPaths
      }
      entry.transcript.push({ kind: 'tool', tool, createdAt: Date.now() })
      persistSoon(entry)
      return
    }
    case 'tool_result': {
      if (isSilentTool(ev.toolName)) return
      const idx = findToolResultIndex(entry.transcript, ev)
      if (idx >= 0) {
        const item = entry.transcript[idx]
        if (item.kind === 'tool' && item.tool) {
          item.tool = {
            ...item.tool,
            status: 'done',
            detail: ev.message ?? ev.status ?? item.tool.status,
            ...(ev.image ? { image: ev.image } : {}),
          }
          item.updatedAt = Date.now()
        }
      }
      persistSoon(entry)
      return
    }
    case 'subagent_start': {
      const agentType = ev.agentType ?? 'subagent'
      entry.transcript.push({
        kind: 'tool',
        tool: { toolName: `agent:${agentType}`, status: 'running', agentType, agentName: ev.agentName, detail: ev.message },
        createdAt: Date.now()
      })
      persistSoon(entry)
      return
    }
    case 'subagent_stream': {
      const agentType = ev.agentType
      const text = ev.text ?? ''
      if (!text || !agentType) return
      for (let i = entry.transcript.length - 1; i >= 0; i--) {
        const item = entry.transcript[i]
        if (item.kind === 'tool' && item.tool && item.tool.agentType === agentType && item.tool.status === 'running') {
          item.tool = { ...item.tool, detail: (item.tool.detail ?? '') + text }
          break
        }
      }
      persistSoon(entry)
      return
    }
    case 'subagent_finish': {
      const agentType = ev.agentType
      if (!agentType) return
      for (let i = entry.transcript.length - 1; i >= 0; i--) {
        const item = entry.transcript[i]
        if (item.kind === 'tool' && item.tool && item.tool.agentType === agentType && item.tool.status === 'running') {
          item.tool = { ...item.tool, status: 'done', detail: ev.message || item.tool.detail || 'Completed' }
          item.updatedAt = Date.now()
          break
        }
      }
      persistSoon(entry)
      return
    }
    case 'context_compaction': {
      // Make context compaction visible instead of looking like amnesia.
      const action = String((ev as unknown as Record<string, unknown>).action ?? '')
      const skipped = action === COMPACT_SKIPPED_ACTION
      const skippedMessage = ev.message?.trim()
      const note =
        action === 'mechanical_trim'
          ? 'Older tool outputs were trimmed to fit the context window.'
          : skipped
            ? skippedMessage || COMPACT_SKIPPED_MESSAGE
            : 'Earlier messages were summarized to fit the context window.'
      entry.transcript.push({
        kind: skipped ? 'system' : 'compaction',
        text: note,
        createdAt: Date.now()
      })
      // The skipped notice must survive a crash before the run settles;
      // mechanical-trim notes keep their existing finish-time persistence.
      if (skipped) persistSoon(entry)
      return
    }
    case 'finish': {
      // #21 完成時間戳：stamp the assistant message that just completed.
      const completedAt = Date.now()
      for (let i = entry.transcript.length - 1; i >= 0; i--) {
        const last = entry.transcript[i]
        if (last.kind === 'assistant') {
          last.updatedAt = completedAt
          // The run's effective model (stamped on the finish event by start-run):
          // the footer shows which model completed this message.
          if (typeof ev.model === 'string' && ev.model) last.model = ev.model
          break
        }
      }
      // Append the per-turn file-changes summary (mirrors the renderer).
      const acc = accumOf(taskId)
      const changedFiles = acc.changedFiles
      if (changedFiles.length > 0) {
        // Deduplicate by path, keeping the most severe action.
        const actionPriority: Record<string, number> = { delete: 3, create: 2, modify: 1 }
        const deduped = new Map<string, FileChange>()
        for (const fc of changedFiles) {
          const existing = deduped.get(fc.path)
          if (!existing || (actionPriority[fc.action] ?? 0) > (actionPriority[existing.action] ?? 0)) {
            deduped.set(fc.path, fc)
          }
        }
        entry.transcript.push({ kind: 'file-changes', files: Array.from(deduped.values()), createdAt: completedAt })
      }
      acc.changedFiles = []
      persistNow(entry)
      return
    }
    case 'error': {
      if (ev.message) pushSystem(entry, ev.message)
      persistSoon(entry)
      return
    }
    default:
      return
  }
}

/**
 * A new user turn: append the user message plus an empty assistant placeholder.
 *
 * ADR-41: `referencedTaskIds` records the `@conv:` references of this turn.
 * The composer writes the conversation TITLE into `displayText`, so the ids
 * cannot be recovered by scanning the text later — they are stored beside it
 * and read back by `collectStickyRefs` on every following turn.
 */
export function beginUserTurn(taskId: string, displayText: string, referencedTaskIds?: string[]): void {
  const entry = sessions.get(taskId)
  if (!entry) return
  entry.transcript.push({
    kind: 'user',
    text: displayText,
    ...(referencedTaskIds && referencedTaskIds.length > 0
      ? { referencedTaskIds: [...referencedTaskIds] }
      : {}),
    createdAt: Date.now(),
  })
  entry.transcript.push({ kind: 'assistant', text: '', createdAt: Date.now() })
  persistNow(entry)
}

/** Resume turn: the user prompt already exists in history; just open a new bubble. */
export function beginResumeTurn(taskId: string): void {
  const entry = sessions.get(taskId)
  if (!entry) return
  entry.transcript.push({ kind: 'assistant', text: '', createdAt: Date.now() })
  persistNow(entry)
}

/** ── Mid-turn steering (ADR-30): push-time echo + leftover retract ── */

/**
 * Append a steering message as a user transcript row (push-time echo), tag
 * it with the supplied mailbox push id, and confirm the echo is in place.
 * The same id lets retractSteeringEcho cut the row back out if the run
 * never drains the entry (leftover → requeue flows mint their own bubble
 * instead, matching the upstream bubble-retract semantics).
 */
export function beginSteeringTurn(taskId: string, pushId: string, displayText: string): boolean {
  const entry = sessions.get(taskId)
  if (!entry) return false
  entry.transcript.push({
    kind: 'user',
    text: displayText,
    steeringId: pushId,
    createdAt: Date.now(),
  })
  persistSoon(entry)
  return true
}

/**
 * Remove the steering echo rows for the given push ids from the transcript.
 * Only rows carrying this feature's `steeringId` marker can ever be cut, so
 * a stray id list can never retract a typed user message.
 */
export function retractSteeringEcho(taskId: string, pushIds: string[]): void {
  const entry = sessions.get(taskId)
  if (!entry || pushIds.length === 0) return
  const ids = new Set(pushIds)
  const before = entry.transcript.length
  entry.transcript = entry.transcript.filter((item) => {
    if (item.kind !== 'user') return true
    const steeringId = (item as TaskMessage & { steeringId?: string }).steeringId
    return !steeringId || !ids.has(steeringId)
  })
  if (entry.transcript.length !== before) persistSoon(entry)
}

/* ─── Persistence ─── */

const flushTimers = new Map<string, ReturnType<typeof setTimeout>>()
const FLUSH_DELAY_MS = 800

function persistSoon(entry: SessionEntry): void {
  const existing = flushTimers.get(entry.taskId)
  if (existing) return
  const timer = setTimeout(() => {
    flushTimers.delete(entry.taskId)
    persistNow(entry)
  }, FLUSH_DELAY_MS)
  flushTimers.set(entry.taskId, timer)
}

function persistNow(entry: SessionEntry): void {
  try {
    saveTaskTranscript(entry.taskId, entry.transcript)
  } catch {
    // best-effort; never kill a run over persistence
  }
}

function clearFlushTimer(taskId: string): void {
  const timer = flushTimers.get(taskId)
  if (timer) {
    clearTimeout(timer)
    flushTimers.delete(taskId)
  }
}

/* ─── Session lifecycle ─── */

/**
 * Return the in-memory session for a task, or create one. When no in-memory
 * entry exists (app restart / first touch of a historical task), seed it from
 * disk so continuing an old conversation keeps full context.
 */
export function getOrCreateSession(cwd: string, title: string, taskId?: string): SessionEntry {
  const record = ensureProjectTask(cwd, title, taskId)
  const existing = sessions.get(record.id)
  if (existing) return existing

  // Seed from disk when available (historical conversation continuation).
  const diskTranscript = loadTaskTranscript(record.id) ?? []
  const entry: SessionEntry = {
    taskId: record.id,
    cwd,
    transcript: diskTranscript,
    runState: loadTaskRunState(record.id),
    status: 'idle'
  }
  sessions.set(record.id, entry)
  return entry
}

export function getSession(taskId: string): SessionEntry | undefined {
  return sessions.get(taskId)
}

/** Re-home an in-memory session after its conversation moves to another project. */
export function updateSessionCwd(taskId: string, cwd: string): void {
  const entry = sessions.get(taskId)
  if (entry) entry.cwd = cwd
}

/** Mark the session running and add it to the active-run set. */
export function markRunning(taskId: string): void {
  const entry = sessions.get(taskId)
  if (entry) entry.status = 'running'
  runningTaskIds.add(taskId)
}

/**
 * Finalize a finished run: store + persist the run state, drop stale
 * checkpoints on success, and guarantee one final transcript flush.
 */
export function finishRun(
  taskId: string,
  runState: unknown | null,
  opts: { interrupted: boolean; errorMessage?: string; silentError?: boolean }
): void {
  clearFlushTimer(taskId)
  const entry = sessions.get(taskId)
  if (entry) {
    // Drop a trailing empty assistant placeholder (no content arrived).
    const last = entry.transcript[entry.transcript.length - 1]
    if (last && last.kind === 'assistant' && !last.text && !last.reasoning) {
      entry.transcript.pop()
    }
    // silentError: persist the failure state without printing the raw error —
    // used by auto-retry attempts that may succeed on the next try.
    if (opts.interrupted && opts.errorMessage && !opts.silentError) {
      pushSystem(entry, opts.errorMessage)
    }

    // Never regress to null: an unexpected failure keeps whatever preserved
    // state existed before so the conversation can still be resumed.
    if (runState !== null && runState !== undefined) {
      entry.runState = runState
      saveTaskRunState(taskId, runState)
    }

    // The run is over — nothing is still executing. A card left on "running"
    // lost its result event (or was cancelled mid-tool by Stop); close it out
    // so it never shows "Running…" forever.
    sweepRunningTools(entry.transcript, opts.interrupted ? 'interrupted' : 'done')

    entry.status = opts.interrupted ? 'interrupted' : 'idle'

    persistNow(entry)
  }
  if (!opts.interrupted) {
    // Success: the run state now contains everything up to the last completed
    // turn; any older mid-turn checkpoint would only regress recovery.
    deleteTaskCheckpoint(taskId)
  }
  runningTaskIds.delete(taskId)
}

export function isTaskRunning(taskId: string): boolean {
  return runningTaskIds.has(taskId)
}

/** Compatibility view: only a single active run has a unique task id. */
export function getRunningTaskId(): string | null {
  if (runningTaskIds.size !== 1) return null
  return runningTaskIds.values().next().value ?? null
}

/** All tasks with an active run (renderer reload / diagnostics). */
export function getRunningTaskIds(): string[] {
  return Array.from(runningTaskIds)
}

export function hasActiveRun(): boolean {
  return runningTaskIds.size > 0
}

/** Forget an in-memory session (task deleted). Refuses while its run is active. */
export function dropSession(taskId: string): boolean {
  if (runningTaskIds.has(taskId)) return false
  clearFlushTimer(taskId)
  accums.delete(taskId)
  sessions.delete(taskId)
  return true
}

/* ─── Recovery & snapshots ─── */

interface RunStateLike {
  sessionState?: { mainAgentState?: unknown } & Record<string, unknown>
  output?: { type?: string; message?: string; error?: string }
}

/** Last locally-estimated context size persisted with the run state. */
function readContextTokenCount(runState: unknown): number | undefined {
  const rs = runState as
    | { sessionState?: { mainAgentState?: { contextTokenCount?: unknown } } }
    | null
  const count = rs?.sessionState?.mainAgentState?.contextTokenCount
  return typeof count === 'number' && Number.isFinite(count) ? count : undefined
}

function isErrorOutput(runState: unknown): boolean {
  const rs = runState as RunStateLike | null
  return Boolean(rs && typeof rs === 'object' && rs.output?.type === 'error')
}

function errorOutputMessage(runState: unknown): string | undefined {
  const rs = runState as RunStateLike | null
  if (!rs?.output) return undefined
  return [rs.output.message, rs.output.error].filter((v): v is string => typeof v === 'string' && v.length > 0).join(' ') || undefined
}

/**
 * Build the best available previousRun for continuing a conversation:
 * memory → disk runstate → disk runstate with a fresher mid-turn checkpoint
 * spliced in (crash recovery). Returns null when nothing is available.
 */
export function buildResumableState(taskId: string): { previousRun: unknown; source: 'memory' | 'runstate' | 'checkpoint'; errorMessage?: string } | null {
  const memory = sessions.get(taskId)?.runState
  const disk = memory ?? loadTaskRunState(taskId)

  // ADR-45: crash recovery FIRST — a checkpoint newer than the persisted run
  // state beats it, even when a stale in-memory copy exists. Comparison is
  // disk-mtime based; a same-process memory state fresher than a leftover
  // checkpoint can only lose if the runstate disk write itself failed.

  const { runStateMtime, checkpointMtime } = getRecoveryFileInfo(taskId)
  if (checkpointMtime !== null && checkpointMtime > (runStateMtime ?? 0)) {
    // Upstream onStateSnapshot yields a COMPLETE RunState (prompt + completed
    // steps + interruption note) designed to be fed back as previousRun —
    // no splicing needed; prefer it wholesale when fresher than the state.
    const snapshot = loadTaskCheckpoint(taskId)
    if (snapshot && (snapshot as RunStateLike)?.sessionState) {
      return { previousRun: snapshot, source: 'checkpoint', errorMessage: errorOutputMessage(snapshot) }
    }
  }
  if (!disk) return null
  return { previousRun: disk, source: memory ? 'memory' : 'runstate', errorMessage: errorOutputMessage(disk) }
}

/**
 * ADR-45: does the resumable state already contain this turn's user prompt?
 * Auto-retries and manual resumes restore a state whose messageHistory already
 * records the USER_PROMPT appended by the failed attempt; re-sending the
 * prompt would append a duplicate. PREFIX-matches the prompt's normalized
 * text against USER_PROMPT-tagged user messages — the stored text begins
 * with the prompt and may carry the ADR-24 <system>Structured run
 * parameters…</system> suffix. Prefix anchoring keeps short prompts ("ok")
 * from false-matching unrelated history ("look at this"). A mismatch fails
 * open to the pre-ADR-45 duplicate-append behavior — never to a lost prompt.
 */
export function runStateHasUserPrompt(previousRun: unknown, prompt: string): boolean {
  const needle = prompt.replace(/\s+/g, ' ').trim().slice(0, 120)
  if (!needle) return false
  const history = (
    previousRun as {
      sessionState?: { mainAgentState?: { messageHistory?: unknown } }
    } | null | undefined
  )?.sessionState?.mainAgentState?.messageHistory
  if (!Array.isArray(history)) return false
  return history.some((message) => {
    const m = message as { role?: unknown; tags?: unknown; content?: unknown }
    if (m.role !== 'user') return false
    if (!Array.isArray(m.tags) || !(m.tags as unknown[]).includes('USER_PROMPT')) return false
    const text = Array.isArray(m.content)
      ? m.content
          .map((part) =>
            part && typeof part === 'object' && 'text' in part
              ? String((part as { text?: unknown }).text ?? '')
              : '',
          )
          .join('')
      : typeof m.content === 'string'
        ? m.content
        : ''
    return text.replace(/\s+/g, ' ').trimStart().startsWith(needle)
  })
}

/** Classify a failure message into a short reason key (mirrors the renderer). */
export function classifyFailure(rawMessage: string): string {
  const lower = rawMessage.toLowerCase()
  // Overflow 400s get their own class (AnyBuff P0 A4): the host resume path
  // compacts the history before retrying, and the k-cap below guards that loop.
  // The shared sdk matcher keeps this classification in lockstep with the sdk's
  // request-layer trim decision (same regex list, single source of truth).
  if (isContextOverflowMessage(lower)) return 'context-overflow'
  if (/abort|aborted|cancelled|canceled/.test(lower) && !/quota|rate/.test(lower)) return 'stopped'
  if (/quota|rate limit|rate_limit|429/.test(lower)) return 'rate-limit'
  if (/invalid api key|unauthorized|401|403|authentication|auth/i.test(lower)) return 'auth'
  if (/timed out|timeout/.test(lower)) return 'timeout'
  if (/network|fetch failed|socket|econnreset|econnrefused|enotfound|etimedout|connection interrupted|closed unexpectedly|no data was received/i.test(lower)) return 'network'
  return 'error'
}

/** Extract plain text from an SDK message content value (string | parts array). */
function messageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((p) => {
        if (typeof p === 'string') return p
        if (p && typeof p === 'object') {
          const rec = p as Record<string, unknown>
          if (rec.type === 'text' && typeof rec.text === 'string') return rec.text
        }
        return ''
      })
      .join('')
  }
  return ''
}

/**
 * Remove the last user turn — and everything after it — from both the
 * transcript and the SDK run state's messageHistory. Used by Revert so the
 * conversation keeps its earlier context instead of being wiped wholesale.
 * Returns false when the turn cannot be located (caller decides fallback).
 */
export function trimLastTurn(taskId: string, userText: string): boolean {
  const entry = sessions.get(taskId)
  if (!entry) return false
  const needle = userText.trim().slice(0, 120)
  if (!needle) return false

  // 1) Transcript: find the last user message containing the text; cut there.
  let cutIdx = -1
  for (let i = entry.transcript.length - 1; i >= 0; i--) {
    const item = entry.transcript[i]
    if (item.kind === 'user' && typeof item.text === 'string' && item.text.includes(needle)) {
      cutIdx = i
      break
    }
  }
  if (cutIdx < 0) return false
  entry.transcript.length = cutIdx

  // 2) SDK run state: truncate messageHistory before the matching user message
  //    so the next turn continues from the prior context without the reverted one.
  if (entry.runState && typeof entry.runState === 'object') {
    const rs = entry.runState as { sessionState?: { mainAgentState?: { messageHistory?: unknown[] } & Record<string, unknown> } & Record<string, unknown> }
    const history = rs.sessionState?.mainAgentState?.messageHistory
    if (Array.isArray(history)) {
      let hIdx = -1
      for (let i = history.length - 1; i >= 0; i--) {
        const m = history[i] as { role?: string; content?: unknown } | null
        if (!m || m.role !== 'user') continue
        if (messageText(m.content).includes(needle)) {
          hIdx = i
          break
        }
      }
      if (hIdx >= 0) history.length = hIdx
      saveTaskRunState(taskId, entry.runState)
    }
  }

  persistNow(entry)
  return true
}

/* ─── Conversation forking ─── */

/** `Foo` → `Foo (fork)`; `Foo (fork)` → `Foo (fork 2)`; `Foo (fork 2)` → `Foo (fork 3)`. */
export function forkTaskTitle(base: string): string {
  const title = (typeof base === 'string' && base.trim()) || 'Conversation'
  const match = /^(.*) \(fork(?: (\d+))?\)$/.exec(title)
  const suffix = match
    ? ` (fork ${match[2] ? Number(match[2]) + 1 : 2})`
    : ' (fork)'
  // Strip the previous fork suffix before re-numbering; `title` is capped at
  // 120, so keep the new suffix intact instead of slicing it off.
  const baseTitle = match ? match[1] : title
  const maxBase = Math.max(1, 120 - suffix.length)
  return `${baseTitle.slice(0, maxBase).trimEnd()}${suffix}`
}

/** History message shape the fork only needs to read (role + content). */
type HistoryMessage = { role?: unknown; content?: unknown } | null

function isUserHistoryMessage(
  message: HistoryMessage
): message is { role: 'user'; content?: unknown } {
  return Boolean(message && message.role === 'user')
}

/**
 * Truncate a saved SDK run state at the forked turn so the new conversation
 * continues with the same context instead of starting blank.
 *
 * The transcript and the SDK history share the same user prompts in order
 * (steering echoes included). Prompts are matched FORWARD, in order: the SDK
 * history also carries rows the transcript never shows (injected instructions,
 * compaction summaries), so extra history prompts are skipped rather than
 * shifting the map. Forward matching also keeps repeated prompts ("continue"
 * twice) on the right turn — a backwards text search would pick the later one.
 *
 * Returns null when there is no usable run state (or the anchor is missing) —
 * the caller then creates a transcript-only fork, exactly like a task that was
 * never run.
 */
function truncateRunStateAtFork(
  runState: unknown,
  transcript: TaskMessage[],
  forkEnd: number
): unknown | null {
  if (!runState || typeof runState !== 'object' || Array.isArray(runState)) return null
  const rs = runState as Record<string, unknown>
  const sessionState = rs.sessionState as Record<string, unknown> | undefined
  const mainAgentState = sessionState?.mainAgentState as Record<string, unknown> | undefined
  const history = mainAgentState?.messageHistory
  if (!sessionState || !mainAgentState || !Array.isArray(history)) return null

  // The fork's user prompts, in order (steering echoes included).
  const prompts: string[] = []
  for (let i = 0; i <= forkEnd; i += 1) {
    const item = transcript[i]
    if (item.kind === 'user' && typeof item.text === 'string' && item.text.trim()) {
      prompts.push(item.text.trim().slice(0, 120))
    }
  }
  if (prompts.length === 0) return null

  let userIdx = -1
  let cursor = 0
  for (const needle of prompts) {
    let hit = -1
    for (; cursor < history.length; cursor += 1) {
      const message = history[cursor] as HistoryMessage
      if (isUserHistoryMessage(message) && messageText(message.content).includes(needle)) {
        hit = cursor
        break
      }
    }
    if (hit < 0) break
    userIdx = hit
    cursor = hit + 1
  }
  if (userIdx < 0) {
    // Fallback for prompts whose visible text is not embedded verbatim in the
    // SDK message (attachment rewrites): anchor on the fork's last prompt.
    const needle = prompts[prompts.length - 1]
    for (let i = history.length - 1; i >= 0; i -= 1) {
      const message = history[i] as HistoryMessage
      if (isUserHistoryMessage(message) && messageText(message.content).includes(needle)) {
        userIdx = i
        break
      }
    }
  }
  if (userIdx < 0) return null

  // The next user message starts the next turn: cut there, or keep the tail
  // when the fork point is the conversation's last turn.
  let cut = history.length
  for (let i = userIdx + 1; i < history.length; i += 1) {
    if (isUserHistoryMessage(history[i] as HistoryMessage)) {
      cut = i
      break
    }
  }

  // contextTokenCount described the WHOLE source history; drop it and let the
  // next step recount from the trimmed messages.
  const trimmedMain: Record<string, unknown> = {
    ...mainAgentState,
    messageHistory: history.slice(0, cut)
  }
  delete trimmedMain.contextTokenCount
  // stepsRemaining needs no reset: the SDK's runOnce defaults maxAgentSteps to
  // MAX_AGENT_STEPS_DEFAULT before applyOverridesToSessionState, so every
  // resumed run (the fork's first turn included) overwrites it.
  return {
    ...rs,
    // A fork is never "interrupted": never inherit the source resume banner.
    output: { type: 'lastMessage', value: [] },
    // Its own trace stream — sharing the source's id would interleave branches.
    traceSessionId: crypto.randomUUID(),
    sessionState: { ...sessionState, mainAgentState: trimmedMain }
  }
}

/** Compare the clicked bubble's text with a transcript assistant row. */
function sameAssistantText(rowText: unknown, anchorText: string): boolean {
  if (typeof rowText !== 'string') return false
  const row = rowText.trim()
  const anchor = anchorText.trim()
  if (!row || !anchor) return false
  if (row === anchor) return true
  // Tolerate prefix drift (renderer-side truncation/parse differences) — but
  // only for texts long enough that a shared prefix means something; a 2-char
  // row would otherwise bind to any anchor that happens to start with it.
  if (row.length < 12 || anchor.length < 12) return false
  return row.startsWith(anchor.slice(0, 200)) || anchor.startsWith(row.slice(0, 200))
}

export type ForkSessionResult =
  | { ok: true; taskId: string }
  | { ok: false; error: string }

/** Rewrite task-dir prefixes in tool/image metadata without touching other text. */
function rewriteImagePaths(
  transcript: TaskMessage[],
  from: string,
  to: string,
): void {
  const sources = [from, from.replace(/\\/g, '/')]
  const targets = [to, to.replace(/\\/g, '/')]
  const replace = (value: string): string => {
    let next = value
    for (let i = 0; i < sources.length; i++) {
      next = next.split(sources[i]!).join(targets[i]!)
    }
    return next
  }

  // Only touch image metadata and `tool.detail` (derived tool output, never
  // user/assistant prose): a quoted path in the conversation belongs to the
  // user, not to the fork's assets.
  for (const item of transcript) {
    const tool = item.tool
    if (!tool) continue
    const image = tool.image
    if (image && !('errorMessage' in image)) {
      image.path = replace(image.path)
      if (image.image_path) image.image_path = replace(image.image_path)
    }
    if (typeof tool.detail === 'string') {
      tool.detail = replace(tool.detail)
    }
  }
}

/**
 * A fork only owns the assets its copied transcript can still reference.
 * Copying the whole source manifest would let the forked conversation list
 * images that were generated after its fork point (and never existed on this
 * branch). Attachments are kept unconditionally: their ids can live in the
 * run state's user-message content even when no tool card shows them.
 */
function pruneForkedImageManifest(targetDir: string, transcript: TaskMessage[]): void {
  const manifestFile = join(targetDir, 'manifest.json')
  if (!existsSync(manifestFile)) return
  try {
    const manifest = JSON.parse(readFileSync(manifestFile, 'utf-8')) as {
      images?: Record<
        string,
        { source?: string; sourceImageIds?: string[] } | undefined
      >
    }
    const images = manifest.images
    if (!images || typeof images !== 'object') return

    const referenced = new Set<string>()
    const addId = (value: unknown): void => {
      if (typeof value === 'string' && value.startsWith('img_')) {
        referenced.add(value)
      }
    }
    for (const item of transcript) {
      const image = item.tool?.image
      if (image && !('errorMessage' in image)) {
        addId(image.image_id)
        for (const id of image.editedFrom ?? []) addId(id)
      }
      const input = item.tool?.toolInput
      if (input && Array.isArray(input.image_ids)) {
        for (const id of input.image_ids) addId(id)
      }
      // A view_image list result carries ids only in its JSON detail.
      if (typeof item.tool?.detail === 'string') {
        for (const match of item.tool.detail.matchAll(/\bimg_[0-9a-f]{20}\b/g)) {
          referenced.add(match[0])
        }
      }
    }

    const keep = new Set<string>()
    const visit = (id: string): void => {
      if (keep.has(id)) return
      const entry = images[id]
      if (!entry) return
      keep.add(id)
      for (const source of entry.sourceImageIds ?? []) visit(source)
    }
    for (const id of referenced) visit(id)
    for (const [id, entry] of Object.entries(images)) {
      if (entry?.source === 'attachment') keep.add(id)
    }

    const pruned = Object.fromEntries(
      Object.entries(images).filter(([id]) => keep.has(id)),
    )
    if (Object.keys(pruned).length === Object.keys(images).length) return
    writeFileAtomic(
      manifestFile,
      JSON.stringify({ ...manifest, images: pruned }, null, 2),
    )
  } catch (error) {
    // The fork still works with extra manifest entries; never fail it over
    // best-effort pruning.
    console.warn(
      '[anybuff-fork] could not prune image manifest:',
      error instanceof Error ? error.message : String(error),
    )
  }
}

/**
 * Copy a conversation up to (and including) the clicked message into a new
 * task under the same project — the AnyBuff equivalent of OmniChat's
 * conversation fork.
 *
 * - `messageIndex` is the renderer timeline index. It is usually the persisted
 *   transcript position 1:1, but the renderer also shows ephemeral rows the
 *   host never stores (`!command` echoes, bash failures), so `anchorText` — the
 *   clicked bubble's raw assistant text — is authoritative: the host prefers
 *   the index and re-resolves by text when it drifted.
 * - Only assistant rows can start a fork: those are the turns' final answers.
 * - The transcript is deep-cloned through the clicked message plus the rows
 *   that close the same turn (file-changes summary…), never the next user turn.
 * - The SDK run state is truncated at that turn, so the fork keeps the model's
 *   context and can continue as a real branch.
 * - The source task's mode/model/reasoning selection is inherited.
 */
export function forkSession(
  taskId: string,
  messageIndex: number,
  anchorText?: string
): ForkSessionResult {
  if (!Number.isInteger(messageIndex) || messageIndex < 0) {
    return { ok: false, error: 'Invalid message index' }
  }
  const record = findTaskRecord(taskId)
  if (!record) return { ok: false, error: 'Conversation not found' }
  const entry = sessions.get(taskId)
  const transcript = entry?.transcript ?? loadTaskTranscript(taskId)
  if (!transcript) return { ok: false, error: 'Conversation not found' }

  // Resolve the clicked row. A text mismatch means the renderer's list has
  // drifted from the persisted transcript (ephemeral rows): scan backwards from
  // the supplied index for the same assistant text.
  let forkIndex = messageIndex
  const anchor = typeof anchorText === 'string' ? anchorText.trim() : ''
  const atIndex = transcript[messageIndex]
  if (anchor && !(atIndex?.kind === 'assistant' && sameAssistantText(atIndex.text, anchor))) {
    forkIndex = -1
    for (let i = Math.min(messageIndex, transcript.length - 1); i >= 0; i -= 1) {
      const item = transcript[i]
      if (item.kind === 'assistant' && sameAssistantText(item.text, anchor)) {
        forkIndex = i
        break
      }
    }
    if (forkIndex < 0) return { ok: false, error: 'Message not found in this conversation' }
  }

  const target = transcript[forkIndex]
  if (!target) return { ok: false, error: 'Message not found in this conversation' }
  if (target.kind !== 'assistant') {
    return { ok: false, error: 'Only assistant messages can start a fork' }
  }

  // The fork point is the END of the clicked turn: keep the turn's trailing
  // file-changes / system rows, stop before the next user message.
  let end = forkIndex
  while (end + 1 < transcript.length && transcript[end + 1].kind !== 'user') end += 1

  // Deep-clone: the source session keeps streaming into its own objects.
  const cloned = JSON.parse(JSON.stringify(transcript.slice(0, end + 1))) as TaskMessage[]
  const cwd = entry?.cwd ?? record.project.path
  const title = forkTaskTitle(taskDisplayTitle(record.task))
  const newTaskId = makeTaskId()

  // ADR-43: image assets are task-owned. Copy before the transcript so a fork
  // can never reference files that were left behind; a copy failure aborts the
  // fork and removes the partial directory.
  const sourceImages = join(hostPaths().dataDir, 'images', taskId)
  const targetImages = join(hostPaths().dataDir, 'images', newTaskId)
  if (existsSync(sourceImages)) {
    try {
      cpSync(sourceImages, targetImages, { recursive: true })
    } catch {
      try { rmSync(targetImages, { recursive: true, force: true }) } catch { /* ignore */ }
      return { ok: false, error: 'Could not copy image assets' }
    }
    rewriteImagePaths(cloned, sourceImages, targetImages)
    pruneForkedImageManifest(targetImages, cloned)
  }

  // Files first: a failed write must not leave an empty task record behind.
  // saveTaskTranscript/saveTaskRunState only touch task metadata when the task
  // already exists, so the record is born in getOrCreateSession below.
  if (!saveTaskTranscript(newTaskId, cloned)) {
    try { rmSync(targetImages, { recursive: true, force: true }) } catch { /* ignore */ }
    return { ok: false, error: 'Could not save the forked conversation' }
  }
  const sourceRunState = entry?.runState ?? loadTaskRunState(taskId)
  const forkedRunState = truncateRunStateAtFork(sourceRunState, transcript, end)
  if (forkedRunState !== null) {
    saveTaskRunState(newTaskId, forkedRunState)
  } else if (sourceRunState) {
    // The transcript is still copied; only the model context is missing.
    console.warn('[anybuff-fork] could not anchor the SDK history for task', taskId)
  }

  // Seeds the in-memory session from the files just written (transcript +
  // truncated run state), so opening the fork is instant and its next turn
  // resumes with the copied context.
  getOrCreateSession(cwd, title, newTaskId)
  // Title lock: a fork keeps the `(fork)` marker and is never auto-named.
  // Do not drop this second write if the creation path changes.
  setTaskTitle(newTaskId, title)
  const selection = record.task.selection
  if (selection) updateTaskSelection(newTaskId, selection)
  return { ok: true, taskId: newTaskId }
}

/**
 * Snapshot of a task's view state for the renderer (re-attach after navigation
 * or app restart). Reads through the in-memory session when present, otherwise
 * reconstructs from disk.
 */
export function getSessionSnapshot(taskId: string): TaskViewSnapshot {
  const entry = sessions.get(taskId)
  if (entry) {
    // A session whose run is not active (idle / interrupted) cannot hold live
    // tools — cards still marked running are historical leftovers (crash,
    // Stop, the batch-correlation bug). Demote them so reopening an old
    // conversation never shows a stale "Running…" / "Working…" forever.
    if (entry.status !== 'running') {
      sweepRunningTools(entry.transcript, entry.status === 'interrupted' ? 'interrupted' : 'done')
    }
    const resumable = entry.status !== 'running' && isErrorOutput(entry.runState)
    const message = resumable ? errorOutputMessage(entry.runState) : undefined
    return {
      exists: true,
      cwd: entry.cwd,
      transcript: entry.transcript,
      status: entry.status,
      canResume: resumable,
      resumeReason: resumable ? classifyFailure(message ?? '') : undefined,
      resumeErrorMessage: message,
      contextTokenCount: readContextTokenCount(entry.runState)
    }
  }

  const transcript = loadTaskTranscript(taskId)
  const runState = loadTaskRunState(taskId)
  if (transcript === null && runState === null && loadTaskCheckpoint(taskId) === null) {
    return { exists: false, transcript: [], status: 'idle', canResume: false }
  }

  const interrupted = runState !== null && isErrorOutput(runState)
  const message = interrupted ? errorOutputMessage(runState) : undefined

  // Crash recovery: a checkpoint newer than the saved run state means the app
  // died mid-turn — offer resume even though the last completed turn succeeded.
  const { runStateMtime, checkpointMtime } = getRecoveryFileInfo(taskId)
  const checkpointFresher =
    checkpointMtime !== null && (runStateMtime === null || checkpointMtime > runStateMtime)
  const crashedMidTurn = checkpointFresher && (runState === null || !interrupted)

  // An on-disk transcript has no live run behind it in this process, so any
  // card still marked running is history (crash, Stop, lost result). Demote at
  // read time — without rewriting the file — so old conversations stop
  // rendering "Running…" / "Working…" forever.
  const sweptTranscript = transcript ?? []
  sweepRunningTools(sweptTranscript, interrupted || crashedMidTurn ? 'interrupted' : 'done')

  return {
    exists: true,
    transcript: sweptTranscript,
    status: interrupted || crashedMidTurn ? 'interrupted' : 'idle',
    canResume: interrupted || (crashedMidTurn && Boolean(loadTaskCheckpoint(taskId))),
    resumeReason: interrupted || crashedMidTurn ? classifyFailure(message ?? '') : undefined,
    resumeErrorMessage: message,
    resumeSource: checkpointFresher ? 'checkpoint' : 'runstate',
    contextTokenCount: readContextTokenCount(runState)
  }
}
