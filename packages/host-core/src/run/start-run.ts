import { CodebuffClient, type CustomToolDefinition, type FileFilter, type PrintModeEvent, type RunState } from '@codebuff/sdk'
import {
  UNKNOWN_MODEL_CONTEXT_FALLBACK,
  compactMessagesForResume,
  prefetchModelCatalogForModel,
  resolveEffectiveContextWindow,
  resolveModelContextOutputTokens,
  toCompactionTriggerTokens,
  setLearnedContextWindowSink
} from '@codebuff/sdk'
import { isSensitiveFile } from '../files/file-filter'
import { saveTaskCheckpoint, loadTaskRunState, loadSettings, getProviderApiKeyOverrides, getWebSearchConfig, getImageGenerationConfig, recordProviderModelCapability } from '../settings/settings'
import type { AgentRoute } from '../settings/settings'
import type { Message as MainAgentHistoryMessage } from '@codebuff/common/types/messages/codebuff-message'
import { applyMcpServersToAgents, getEnabledMcpServers } from '../mcp/mcp-settings'
import { bundledAgents } from '../agents/bundled-agents'
import { loadProjectLocalAgents, type LocalAgentsResult } from '../agents/local-agents'
import { join } from 'path'
import {
  applyEvent,
  beginResumeTurn,
  beginSteeringTurn,
  beginUserTurn,
  buildResumableState,
  classifyFailure,
  finishRun,
  getSession,
  markRunning,
  retractSteeringEcho
} from '../sessions/session-store'
import { runStateHasUserPrompt } from '../sessions/session-store'
import {
  activateSteering,
  deactivateSteering,
  drainSteeringMessages as drainSteeringMailbox,
  type SteeringEntry
} from './steering-mailbox'
import {
  dropPromptsForRun,
  enqueuePrompt,
  resolvePromptFor,
  setInteractivePromptEmitter,
  type InteractivePrompt,
  type PromptTarget
} from './interactive-queue'
import {
  countRuns,
  createRun,
  getRun,
  getRunByTaskId,
  listRuns,
  releaseRun,
  type RunContext
} from './run-registry'
import { resolveRunAdmission } from './admission'
import type { QueryIndexData, QueryIndexQuery, QueryIndexResult } from '../contracts/codebase-index'
import type { EventSink } from '../events'
import type { FileChange, TodoItem, UiEvent } from '../contracts/types'
import {
  READ_CONVERSATION_TOOL_NAME,
  buildReadConversationTool,
  collectStickyRefs,
  extractConversationTokens,
  resolveConversationRefs,
  type ConversationRef
} from '../conversations'

/**
 * Embeds CodebuffClient in the main process.
 * - The run is owned here and tied to a taskId from the session store; renderer
 *   navigation can never interrupt it or lose its history.
 * - Events (tool_call, text, subagent_start, etc.) are normalized, tagged with
 *   the taskId, persisted into the session transcript, and pushed to the
 *   renderer.
 * - Stream chunks are forwarded live (assistant message text).
 *
 * UiEvent / FileChange / TodoItem are the canonical contract types
 * (ADR-21 single source of truth — see contracts/types.ts); re-exported here
 * so old `from 'host-core/run/start-run'` imports keep working.
 */

export type { FileChange, TodoItem, UiEvent } from '../contracts/types'

/* ─── Auto-retry on transient failures (network / timeout / rate-limit) ─── */

/**
 * Fork-parity: OpenBuff-Desktop suppressed ALL context-pruner events at
 * emission; upstream freebuff forwards lifecycle cards ("silent pause"
 * explainer). We choose silence — the pruner is a zero-LLM history
 * maintenance routine spawned programmatically every step, not user-visible
 * work. To debug context pruning, empty this set. See PLAN.md §10.
 */
const SILENT_AGENT_TYPES = new Set(['context-pruner'])

function isSilentAgentEvent(event: UiEvent): boolean {
  return (
    'agentType' in event &&
    typeof event.agentType === 'string' &&
    SILENT_AGENT_TYPES.has(event.agentType)
  )
}

/** Failure reasons eligible for automatic retry (classifyFailure keys). */
const AUTO_RETRY_REASONS = new Set(['network', 'timeout', 'rate-limit'])
/** Retries after the initial attempt (total attempts = 1 + AUTO_RETRY_MAX_RETRIES). */
const AUTO_RETRY_MAX_RETRIES = 3
const AUTO_RETRY_BASE_DELAY_MS = 2000
const AUTO_RETRY_MAX_DELAY_MS = 10_000

/** Exponential backoff with ±20% jitter: ~2s → ~4s → ~8s (capped). */
function computeRetryDelayMs(retryNumber: number): number {
  const exponent = Math.max(0, retryNumber - 1)
  const base = Math.min(AUTO_RETRY_BASE_DELAY_MS * Math.pow(2, exponent), AUTO_RETRY_MAX_DELAY_MS)
  return Math.round(base * (0.8 + Math.random() * 0.4))
}

/**
 * Wait for the backoff delay. Resolves true when the delay elapsed and false
 * when the abort signal fired (user pressed Stop during the wait).
 */
function waitForDelay(delayMs: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const timer = setTimeout(done, delayMs)
    function onAbort(): void {
      cleanup()
      resolve(false)
    }
    function done(): void {
      cleanup()
      resolve(true)
    }
    function cleanup(): void {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** File paths a tool mutates, keyed by tool name (mirrors the SDK's PATH_INPUTS). */
function extractMutationFiles(toolName: string, input: unknown): string[] {
  if (!input || typeof input !== 'object') return []
  const rec = input as Record<string, unknown>
  const paths: string[] = []
  const push = (p: unknown): void => {
    if (typeof p === 'string' && p.trim()) paths.push(p.trim())
  }
  switch (toolName) {
    case 'edit_transaction': {
      const edits = rec.edits
      if (Array.isArray(edits)) {
        for (const e of edits) {
          if (e && typeof e === 'object') push((e as Record<string, unknown>).path)
        }
      }
      break
    }
    case 'write_file':
    case 'str_replace':
    case 'replace_range':
    case 'rewrite_symbol':
    case 'create_file':
    case 'move_file':
    case 'delete_file':
      push(rec.path)
      if (toolName === 'move_file') push(rec.newPath)
      break
    default:
      return []
  }
  return paths
}

/** Extract file changes with action types (create/modify/delete) from tool input. */
function extractFileChanges(toolName: string, input: unknown): FileChange[] {
  if (!input || typeof input !== 'object') return []
  const rec = input as Record<string, unknown>
  const changes: FileChange[] = []
  const add = (p: unknown, action: FileChange['action']): void => {
    if (typeof p === 'string' && p.trim()) changes.push({ path: p.trim(), action })
  }
  switch (toolName) {
    case 'edit_transaction': {
      const edits = rec.edits
      if (Array.isArray(edits)) {
        for (const e of edits) {
          if (e && typeof e === 'object') {
            const editRec = e as Record<string, unknown>
            // Determine action from the edit operation
            const operation = String(editRec.operation ?? '').toLowerCase()
            if (operation === 'create' || operation === 'new_file') {
              add(editRec.path, 'create')
            } else if (operation === 'delete' || operation === 'remove') {
              add(editRec.path, 'delete')
            } else {
              add(editRec.path, 'modify')
            }
          }
        }
      }
      break
    }
    case 'write_file':
    case 'str_replace':
    case 'replace_range':
    case 'rewrite_symbol':
      add(rec.path, 'modify')
      break
    case 'create_file':
      add(rec.path, 'create')
      break
    case 'move_file':
      add(rec.path, 'delete')
      add(rec.newPath, 'create')
      break
    case 'delete_file':
      add(rec.path, 'delete')
      break
    default:
      return []
  }
  return changes
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function normalizeQueryIndexInput(input: unknown): QueryIndexQuery | undefined {
  if (!isRecord(input)) return undefined
  const query: QueryIndexQuery = {}
  if (typeof input.query === 'string') query.query = input.query
  if (typeof input.limit === 'number') query.limit = input.limit
  if (typeof input.mode === 'string') query.mode = input.mode
  if (typeof input.from === 'string') query.from = input.from
  if (typeof input.to === 'string') query.to = input.to
  if (Array.isArray(input.fileTypes)) query.fileTypes = input.fileTypes.filter((v): v is string => typeof v === 'string')
  if (Array.isArray(input.pathPrefixes)) query.pathPrefixes = input.pathPrefixes.filter((v): v is string => typeof v === 'string')
  return query
}

/**
 * #12 工具具名卡片：pull the lightweight, display-relevant parameters out of a
 * tool-call input for the renderer. Content-heavy fields (file contents, diff
 * bodies, full question payloads…) are deliberately NOT forwarded — the
 * renderer only needs the title-line facts.
 */
function normalizeToolInput(toolName: string, input: unknown): Record<string, unknown> | undefined {
  if (!isRecord(input)) return undefined
  const out: Record<string, unknown> = {}
  switch (toolName) {
    case 'read_files':
      if (Array.isArray(input.paths)) out.paths = input.paths.filter((p): p is string => typeof p === 'string')
      break
    case 'read_subtree':
      if (Array.isArray(input.paths)) out.paths = input.paths.filter((p): p is string => typeof p === 'string')
      if (typeof input.maxTokens === 'number') out.maxTokens = input.maxTokens
      break
    case 'list_directory':
      if (typeof input.path === 'string') out.path = input.path
      break
    case 'glob':
      if (typeof input.pattern === 'string') out.pattern = input.pattern
      if (typeof input.cwd === 'string') out.cwd = input.cwd
      break
    case 'find_files':
      if (typeof input.prompt === 'string') out.prompt = input.prompt
      break
    case 'code_search':
      if (typeof input.pattern === 'string') out.pattern = input.pattern
      if (typeof input.flags === 'string') out.flags = input.flags
      if (typeof input.cwd === 'string') out.cwd = input.cwd
      if (typeof input.maxResults === 'number') out.maxResults = input.maxResults
      break
    case 'web_search':
      if (typeof input.query === 'string') out.query = input.query
      if (typeof input.depth === 'string') out.depth = input.depth
      break
    case 'read_url':
      if (typeof input.url === 'string') out.url = input.url
      break
    case 'read_docs':
      if (typeof input.libraryTitle === 'string') out.libraryTitle = input.libraryTitle
      if (typeof input.topic === 'string') out.topic = input.topic
      break
    case 'run_terminal_command':
      if (typeof input.command === 'string') out.command = input.command
      if (typeof input.process_type === 'string') out.processType = input.process_type
      if (typeof input.cwd === 'string') out.cwd = input.cwd
      break
    case 'write_file':
    case 'propose_write_file':
      if (typeof input.path === 'string') out.path = input.path
      break
    case 'str_replace':
    case 'propose_str_replace':
      if (typeof input.path === 'string') out.path = input.path
      if (Array.isArray(input.replacements)) out.replacements = input.replacements.length
      break
    case 'apply_patch': {
      const op = isRecord(input.operation) ? input.operation : undefined
      if (op && typeof op.path === 'string') out.path = op.path
      if (op && typeof op.type === 'string') out.operation = op.type
      break
    }
    case 'edit_transaction': {
      if (Array.isArray(input.edits)) {
        out.editPaths = input.edits
          .filter((e): e is Record<string, unknown> => isRecord(e) && typeof e.path === 'string')
          .map((e) => String(e.path))
      }
      break
    }
    case 'think_deeply':
      if (typeof input.thought === 'string') out.thought = input.thought
      break
    case 'update_subgoal':
      if (typeof input.id === 'string') out.id = input.id
      break
    case 'skill':
      if (typeof input.name === 'string') out.name = input.name
      break
    case 'gravity_index':
      if (typeof input.action === 'string') out.action = input.action
      if (typeof input.query === 'string') out.query = input.query
      if (typeof input.slug === 'string') out.slug = input.slug
      break
    case 'ask_user':
      if (Array.isArray(input.questions)) out.questions = input.questions.length
      break
    case 'spawn_agents':
      if (Array.isArray(input.agents)) {
        out.agentTypes = input.agents
          .filter((a): a is Record<string, unknown> => isRecord(a) && typeof a.agent_type === 'string')
          .map((a) => String(a.agent_type))
      }
      break
    default:
      return undefined
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** #12 read_files 中被敏感檔過濾擋住的路徑（與 fileFilter 同一套 isSensitiveFile 規則）。 */
function extractBlockedPaths(toolName: string, input: unknown): string[] | undefined {
  if (toolName !== 'read_files') return undefined
  if (!isRecord(input) || !Array.isArray(input.paths)) return undefined
  const blocked = input.paths.filter((p): p is string => typeof p === 'string' && isSensitiveFile(p))
  return blocked.length > 0 ? blocked : undefined
}

function normalizeQueryIndexResult(value: unknown): QueryIndexResult | null {
  if (!isRecord(value) || typeof value.path !== 'string') return null
  const result: QueryIndexResult = { path: value.path }
  if (typeof value.indexedHash === 'string') result.indexedHash = value.indexedHash
  if (typeof value.score === 'number') result.score = value.score
  if (Array.isArray(value.matchedOn)) result.matchedOn = value.matchedOn.filter((v): v is string => typeof v === 'string')
  if (Array.isArray(value.symbols)) result.symbols = value.symbols.filter((v): v is string => typeof v === 'string')
  if (Array.isArray(value.headings)) result.headings = value.headings.filter((v): v is string => typeof v === 'string')
  if (Array.isArray(value.matchedSnippets)) result.matchedSnippets = value.matchedSnippets.filter((v): v is string => typeof v === 'string')
  if (typeof value.explanation === 'string') result.explanation = value.explanation
  if (Array.isArray(value.relatedFiles)) {
    result.relatedFiles = value.relatedFiles.filter(isRecord).flatMap((related) => {
      if (typeof related.path !== 'string') return []
      return [{
        path: related.path,
        ...(typeof related.score === 'number' ? { score: related.score } : {}),
        ...(typeof related.reason === 'string' ? { reason: related.reason } : {}),
        ...(typeof related.via === 'string' ? { via: related.via } : {})
      }]
    })
  }
  return result
}

function extractQueryIndexData(output: unknown): QueryIndexData | undefined {
  const items = Array.isArray(output) ? output : [output]
  for (const item of items) {
    if (!isRecord(item)) continue
    const candidate = item.type === 'json' && isRecord(item.value) ? item.value : item
    if (!isRecord(candidate) || !Array.isArray(candidate.results)) continue
    const results = candidate.results.flatMap((value) => {
      const result = normalizeQueryIndexResult(value)
      return result ? [result] : []
    })
    const data: QueryIndexData = { results }
    if (typeof candidate.kind === 'string') data.kind = candidate.kind
    if (typeof candidate.schemaVersion === 'number') data.schemaVersion = candidate.schemaVersion
    if (typeof candidate.totalIndexed === 'number') data.totalIndexed = candidate.totalIndexed
    if (typeof candidate.indexAge === 'number') data.indexAge = candidate.indexAge
    if (typeof candidate.message === 'string') data.message = candidate.message
    if (isRecord(candidate.status)) data.status = candidate.status as QueryIndexData['status']
    if (isRecord(candidate.snapshot)) data.snapshot = candidate.snapshot as QueryIndexData['snapshot']
    return data
  }
  return undefined
}

/**
 * Event sinks (ADR-21) — every transport that wants run UiEvents attaches a
 * sink here: the Electron shell's BrowserWindow adapter, plus the EventBus
 * bridge createHost() installs to feed WS broadcasts (headless/Android). Set
 * semantics let a desktop window and a headless WS host coexist.
 */
const eventSinks = new Set<EventSink>()

/** Resolve the current ask_user prompt. Legacy callers (no promptId) settle
 *  the head of the FIFO; targeted callers pass promptId/taskId/runId. */
export function respondAskUser(answers: unknown, target: PromptTarget = {}): boolean {
  return resolvePromptFor('ask_user', target, answers ?? { skipped: true })
}

export function respondApproval(approved: boolean, target: PromptTarget = {}): boolean {
  return resolvePromptFor('approval', target, approved === true)
}
/** Custom agents loaded for the current cwd (used by the Settings status panel). */
let lastLocalAgents: LocalAgentsResult = { agents: [], validationErrors: [] }

/**
 * Attach the host's event sink (ADR-21). The desktop shell passes an adapter
 * over its BrowserWindow; createHost() bridges the in-process EventBus that
 * feeds WS broadcasts (headless/Android shell). Replaces the old
 * `attachWindow(win: BrowserWindow)`.
 */
export function attachEventSink(sink: EventSink): void {
  eventSinks.add(sink)
}

/** Detach a previously attached sink (e.g. when the desktop swaps windows). */
export function detachEventSink(sink: EventSink): void {
  eventSinks.delete(sink)
}

/** Whether any attached sink currently exposes an interactive surface. */
function hasInteractiveSink(): boolean {
  for (const sink of eventSinks) {
    if (sink.isAvailable()) return true
  }
  return false
}

export function broadcastEvent(event: UiEvent): void {
  if (event.type === 'ignored') return
  // Invariant 1: every run event carries its own taskId before it reaches the
  // sink. A global fallback would let two concurrent runs steal each other's
  // events; drop + log rather than guessing.
  if (!event.taskId) {
    console.warn('[anybuff-run] dropping event without taskId:', event.type)
    return
  }
  for (const sink of eventSinks) {
    try {
      sink.send(event)
    } catch {
      // a misbehaving transport must never break the run loop
    }
  }
}

/** Approval / ask_user prompts are serialized through one FIFO; this emitter
 *  turns the current head into the renderer's modal event. */
function emitInteractivePrompt(prompt: InteractivePrompt): void {
  broadcastEvent(
    prompt.kind === 'approval'
      ? {
          type: 'approval_request',
          taskId: prompt.taskId,
          runId: prompt.runId,
          promptId: prompt.promptId,
          title: prompt.title,
          message: String((prompt.payload as { command?: unknown } | null)?.command ?? ''),
          raw: prompt.payload
        }
      : {
          type: 'ask_user',
          taskId: prompt.taskId,
          runId: prompt.runId,
          promptId: prompt.promptId,
          title: prompt.title,
          raw: prompt.payload
        }
  )
}

setInteractivePromptEmitter(emitInteractivePrompt)

/** Normalize the SDK's PrintModeEvent into a compact event the UI can render.
 *  Exported so the host contract tests can pin the wire fields (e.g. the
 *  `/compact` skip message) without spinning up a full run. */
function extractToolImage(
  output: unknown,
): NonNullable<UiEvent['image']> | undefined {
  if (!Array.isArray(output)) return undefined
  for (const part of output) {
    if (!part || typeof part !== 'object') continue
    const candidate = part as { type?: unknown; value?: unknown }
    if (candidate.type !== 'json' || !candidate.value || typeof candidate.value !== 'object') {
      continue
    }
    const value = candidate.value as Record<string, unknown>
    if (typeof value.errorMessage === 'string') {
      return { errorMessage: value.errorMessage }
    }
    if (
      typeof value.path !== 'string' ||
      typeof value.mimeType !== 'string' ||
      typeof value.width !== 'number' ||
      typeof value.height !== 'number'
    ) {
      continue
    }
    return {
      ...(typeof value.image_id === 'string' ? { image_id: value.image_id } : {}),
      ...(typeof value.image_path === 'string' ? { image_path: value.image_path } : {}),
      path: value.path,
      mimeType: value.mimeType,
      width: value.width,
      height: value.height,
      ...(typeof value.model === 'string' ? { model: value.model } : {}),
      ...(Array.isArray(value.editedFrom)
        ? { editedFrom: value.editedFrom.filter((id): id is string => typeof id === 'string') }
        : {}),
      ...(typeof value.sourcePath === 'string' ? { sourcePath: value.sourcePath } : {}),
      ...(value.viewed === true ? { viewed: true } : {}),
    }
  }
  return undefined
}

export function normalizeEvent(event: PrintModeEvent): UiEvent {
  const e = event as unknown as Record<string, unknown>
  const type = String(e.type ?? 'unknown')
  const base: UiEvent = { type }
  switch (type) {
    case 'text':
      base.text = String(e.text ?? '')
      break
    case 'tool_call':
      base.toolName = String(e.toolName ?? '')
      // Stable id pairing this call with its result (batched calls resolve by id).
      base.toolCallId = e.toolCallId != null ? String(e.toolCallId) : undefined
      base.status = 'running'
      base.agentType = e.agentType ? String(e.agentType) : undefined
      if (
        base.toolName === 'add_message' ||
        base.toolName === 'set_messages' ||
        base.toolName === 'set_output' ||
        base.toolName === 'end_turn' ||
        base.toolName === 'git_status' ||
        base.toolName === 'check_job' ||
        base.toolName === 'check_background_agent' ||
        base.toolName === 'list_jobs'
      ) {
        return { type: 'ignored' }
      }
      if (base.toolName === 'suggest_followups') {
        if (e.input) {
          try {
            base.message = typeof e.input === 'string' ? e.input : JSON.stringify(e.input)
          } catch {
            // ignore
          }
        }
        return base
      }
      if (base.toolName === 'write_todos' && e.input && typeof e.input === 'object') {
        const input = e.input as Record<string, unknown>
        if (Array.isArray(input.todos)) {
          base.todos = (input.todos as Record<string, unknown>[])
            .filter((item) => typeof item === 'object' && item !== null)
            .map((item) => ({
              task: String(item.task ?? ''),
              completed: Boolean(item.completed)
            }))
        }
      }
      if (base.toolName === 'query_index') base.queryInput = normalizeQueryIndexInput(e.input)
      // #12 工具具名卡片：forward lightweight tool params + sensitive-file blocks.
      const toolInput = normalizeToolInput(base.toolName, e.input)
      if (toolInput) base.toolInput = toolInput
      const blockedPaths = extractBlockedPaths(base.toolName, e.input)
      if (blockedPaths) base.blockedPaths = blockedPaths
      // Track files this run modifies so the UI can offer "revert changes up to this point".
      const mutated = extractMutationFiles(base.toolName, e.input)
      if (mutated.length > 0) base.files = mutated
      // Extract file changes with action types for the UI summary
      const fileChanges = extractFileChanges(base.toolName, e.input)
      if (fileChanges.length > 0) base.changedFiles = fileChanges
      break
    case 'tool_start':
      base.toolName = String(e.toolName ?? '')
      base.toolCallId = e.toolCallId != null ? String(e.toolCallId) : undefined
      base.status = 'running'
      base.agentType = e.agentType ? String(e.agentType) : undefined
      if (
        base.toolName === 'add_message' ||
        base.toolName === 'set_messages' ||
        base.toolName === 'set_output' ||
        base.toolName === 'end_turn' ||
        base.toolName === 'git_status' ||
        base.toolName === 'check_job' ||
        base.toolName === 'check_background_agent' ||
        base.toolName === 'list_jobs' ||
        base.toolName === 'suggest_followups' ||
        base.toolName === 'run_file_change_hooks' ||
        base.toolName === 'run_targeted_validation'
      ) {
        return { type: 'ignored' }
      }
      break
    case 'tool_result': {
      base.toolName = String(e.toolName ?? '')
      base.toolCallId = e.toolCallId != null ? String(e.toolCallId) : undefined
      base.status = String(e.status ?? 'done')
      base.agentType = e.agentType ? String(e.agentType) : undefined
      if (
        base.toolName === 'add_message' ||
        base.toolName === 'set_messages' ||
        base.toolName === 'set_output' ||
        base.toolName === 'end_turn' ||
        base.toolName === 'git_status' ||
        base.toolName === 'check_job' ||
        base.toolName === 'check_background_agent' ||
        base.toolName === 'list_jobs' ||
        base.toolName === 'suggest_followups' ||
        base.toolName === 'run_file_change_hooks' ||
        base.toolName === 'run_targeted_validation'
      ) {
        return { type: 'ignored' }
      }
      if (base.toolName === 'spawn_agents' || base.toolName === 'spawn_agent_inline') {
        base.message = 'Subagents finished'
        break
      }
      if (base.toolName === 'query_index') {
        const queryIndex = extractQueryIndexData(e.output)
        if (queryIndex) {
          base.queryIndex = queryIndex
          base.message = queryIndex.message ?? `Found ${queryIndex.results.length} indexed file result(s).`
        }
      }
      // Carry tool output text into the UI so completed tools don't render as an empty line
      const output = e.output
      if (Array.isArray(output)) {
        const parts: string[] = []
        for (const o of output) {
          if (o && typeof o === 'object') {
            if (o.type === 'text' && typeof o.text === 'string') parts.push(o.text)
            else if (o.type === 'json' && o.value !== undefined) {
              try {
                const v = o.value
                parts.push(typeof v === 'string' ? v : JSON.stringify(v))
              } catch {
                // ignore serialization failure
              }
            } else if (o.type === 'media') {
              parts.push(`[${String(o.mediaType ?? 'media')}]`)
            }
          } else if (typeof o === 'string') {
            parts.push(o)
          }
        }
        const joined = parts.join('\n').slice(0, 4000)
        if (joined && !base.queryIndex) base.message = joined
      }
      if (base.toolName === 'generate_image' || base.toolName === 'view_image') {
        const image = extractToolImage(e.output)
        if (image) base.image = image
      }
      break
    }
    case 'subagent_start':
      base.agentType = String(e.agentType ?? '')
      base.agentName = typeof e.displayName === 'string' && e.displayName ? e.displayName : undefined
      if (e.prompt) base.message = String(e.prompt)
      break
    case 'subagent_finish':
      base.agentType = String(e.agentType ?? '')
      base.agentName = typeof e.displayName === 'string' && e.displayName ? e.displayName : undefined
      base.status = 'done'
      if (e.output) {
        try {
          base.message = typeof e.output === 'string' ? e.output : JSON.stringify(e.output)
        } catch {
          // ignore
        }
      }
      break
    case 'start':
      base.agentType = String(e.agentType ?? '')
      base.status = 'started'
      break
    case 'finish':
      base.status = 'done'
      base.totalCost = typeof e.totalCost === 'number' ? e.totalCost : undefined
      break
    case 'error': {
      const msg = String(e.error ?? e.message ?? '')
      // SDK-internal schema validation warnings on streaming chunks (e.g. some OpenAI-compatible
      // endpoints omit the tool_calls index) or followups termination warning — harmless, don't surface to the user
      if (
        msg.includes('Type validation failed') ||
        msg.includes('suggest_followups already ended') ||
        msg.includes('No more non-terminal tools are available after followups')
      ) {
        return { type: 'ignored' }
      }
      base.message = msg
      break
    }
    case 'phase':
      base.status = String(e.status ?? '')
      break
    case 'context_compaction':
      // Surfaced so users understand why very old context may be summarized.
      base.action = String(e.action ?? '')
      base.status = String(e.action ?? '')
      // `compact_skipped` carries the runtime's user-facing explanation; the
      // host persists/renders it instead of inventing a second copy.
      if (typeof e.message === 'string' && e.message.length > 0) {
        base.message = e.message
      }
      break
    case 'reasoning_delta':
      base.text = String(e.delta ?? e.chunk ?? e.text ?? '')
      break
    case 'provider_status':
      base.message = String(e.status ?? '')
      break
    case 'context_window':
      base.used = typeof e.used === 'number' ? e.used : undefined
      base.max = typeof e.max === 'number' ? e.max : undefined
      break
    case 'download':
      base.message = String(e.label ?? '')
      base.status = String(e.status ?? '')
      break
    default:
      base.raw = e
  }
  return base
}

export function isRunning(): boolean {
  return countRuns() > 0
}


/** Custom agents (.agents/) discovered for the current project. */
export function getLastLocalAgents(): LocalAgentsResult {
  return lastLocalAgents
}

/** Load custom agents for a project and merge them over the bundled definitions.
 * Exported so AnyBuff:listMentionAgents can reuse the exact same merged view
 * (custom agents injected into the coding roots' spawnableAgents) the run
 * itself uses — the @-mention menu must never offer an agent the root
 * cannot actually spawn. */
const IMAGE_TOOLS = new Set(['generate_image', 'view_image'])

/**
 * ADR-43 tool surface: roots get the tools only when an image model is
 * configured; `.agents/` agents must opt in via toolNames; Plan and Chat never
 * grant them to custom agents. Bundled subagents are always stripped.
 */
export function applyImageToolSurface(
  defs: Record<string, any>,
  opts: {
    enabled: boolean
    customIds: ReadonlySet<string>
    /**
     * Build mode grants opted-in `.agents/` agents the image tools; Plan and
     * Chat runs never do. Passed explicitly (the caller derives it from the UI
     * mode) so renaming the default root cannot silently kill the opt-in.
     */
    customOptIn: boolean
  },
): void {
  // The two roots the generator mounts the tools on (see
  // scripts/generate-desktop-agents.ts patch #10).
  const roots = new Set(['base2', 'base-chat'])
  for (const [id, def] of Object.entries(defs)) {
    if (!Array.isArray(def.toolNames)) continue
    const isRoot = roots.has(id)
    const isCustomOptIn = opts.customOptIn && opts.customIds.has(id)
    if (!opts.enabled || (!isRoot && !isCustomOptIn)) {
      const filtered = def.toolNames.filter(
        (tool: string) => !IMAGE_TOOLS.has(tool),
      )
      // Never mutate the shared bundledAgents object: a later run with an
      // image model must still see the generated toolNames.
      if (filtered.length !== def.toolNames.length) {
        defs[id] = { ...def, toolNames: filtered }
      }
    }
  }
}

export async function buildAgentDefinitions(cwd: string): Promise<{ definitions: Record<string, any>; local: LocalAgentsResult }> {
  const local = await loadProjectLocalAgents(cwd)
  lastLocalAgents = local
  const merged: Record<string, any> = { ...bundledAgents }
  // Project/home agents override bundled ones with the same id (CLI behavior).
  for (const [id, def] of Object.entries(local.agents)) {
    merged[id] = def
  }
  const customIds = local.agents.map((a) => a.id)
  // Expose custom agents to every selectable coding-root variant so they
  // remain spawnable regardless of which coding UI mode (default/plan) is
  // active. base-chat (Chat mode) is deliberately EXCLUDED: it is the
  // lightweight no-filesystem root — injecting full-access project agents
  // into its spawnable set would let a Chat turn trigger file edits.
  for (const rootId of ['base2', 'base2-plan']) {
    const baseDef = merged[rootId]
    if (!baseDef || customIds.length === 0) continue
    const existing = new Set(baseDef.spawnableAgents ?? [])
    const added = customIds.filter((id) => !existing.has(id))
    if (added.length > 0) {
      merged[rootId] = { ...baseDef, spawnableAgents: [...(baseDef.spawnableAgents ?? []), ...added] }
    }
  }
  // Enabled MCP servers (app-managed + .agents/mcp.json) are mounted onto
  // their target agents. A broken MCP entry must never block the run.
  try {
    applyMcpServersToAgents(merged, getEnabledMcpServers(cwd))
  } catch (err) {
    console.warn('[anybuff] Failed to merge MCP servers into agents:', err)
  }
  return { definitions: merged, local }
}

/**
 * ADR-41: mount `read_conversation` on the three SELECTABLE roots only. The
 * custom tool reaches the model only when the root's `toolNames` contains it
 * (agent-runtime filters `additionalToolDefinitions` by that list), so the
 * root definition — never `agents/` — is patched here. Sub-agents deliberately
 * get no conversation surface. Returns the tool to pass as
 * `customToolDefinitions`, or null when the allowlist is empty.
 */
export function attachReadConversationTool(
  definitions: Record<string, any>,
  refs: readonly ConversationRef[]
): CustomToolDefinition | null {
  const tool = buildReadConversationTool(refs)
  if (!tool) return null
  for (const rootId of ['base2', 'base2-plan', 'base-chat']) {
    const definition = definitions[rootId]
    if (!definition || !Array.isArray(definition.toolNames)) continue
    if (definition.toolNames.includes(READ_CONVERSATION_TOOL_NAME)) continue
    definitions[rootId] = {
      ...definition,
      toolNames: [...definition.toolNames, READ_CONVERSATION_TOOL_NAME]
    }
  }
  return tool
}

export interface RunResult {
  ok: boolean
  taskId?: string
  error?: string
  code?: 'task-busy'
  runningTaskId?: string
  interrupted?: boolean
  reason?: string
  errorMessage?: string
  /** ADR-30: steering entries the settled run never drained (submitted
   *  after its last step boundary), with their push ids so the renderer can
   *  retract the push-time echo bubbles and requeue the texts. */
  steeredLeftovers?: { pushId: string; text: string }[]
}

export interface StartRunOptions {
  cwd: string
  /** Canonical project key resolved by runPrompt before admission. */
  projectKey: string
  /** Final prompt sent to the SDK (attachments/skills already resolved). */
  prompt: string
  /** Raw user text persisted in the transcript. */
  displayText: string
  taskId: string
  /** Resume an interrupted turn (Resume banner) — supports checkpoint recovery. */
  resume?: boolean
  /** UI agent mode — selects the bundled root agent
   *  ('default' → base2, 'plan' → base2-plan, 'chat' → base-chat). */
  mode?: 'default' | 'plan' | 'chat'
  /** Task-scoped model choice (`${providerId}/${model}`). */
  model?: string
  /** Task-scoped reasoning effort; `default` inherits the configured value. */
  reasoningEffort?: string
  /** #17 multimodal content parts (images pasted/attached in the composer). */
  content?: Array<{ type: 'image'; image: string; mediaType: string }>
  /** ADR-41: conversation ids referenced with `@conv:` this turn. Merged with
   *  the task's sticky set to build the `read_conversation` allowlist. */
  referencedTaskIds?: string[]
}

/** UI agent mode → bundled root agent id (mirrors the upstream CLI's AGENT_MODE_TO_ID table).
 *
 * Upstream semantics (ADR-23): the ROOT agent is decided ONLY by the UI mode
 * toggle — an @agent token in the message text is a spawn instruction for the
 * root ("Spawn mentioned agents"), never a root switch. The previous per-turn
 * `agentId` root override is removed. */
export const AGENT_ID_FOR_MODE: Record<'default' | 'plan' | 'chat', string> = {
  default: 'base2',
  plan: 'base2-plan',
  chat: 'base-chat'
}

/* ─── Context-overflow resume guard (AnyBuff context-management P0 A4) ─── */

/**
 * Max consecutive context-overflow resumes per task. Overflow is NEVER in
 * AUTO_RETRY_REASONS: each resume first compacts the resumable history
 * (trigger × 0.5^(k−1)), and after this many halvings the model simply cannot
 * hold the conversation — give up with explicit guidance instead of looping.
 */
const CONTEXT_OVERFLOW_RESUME_MAX_K = 3

/**
 * In-memory consecutive context-overflow resume counter per task. Resets on
 * any fresh user turn (non-resume start) via resetOverflowResumeCount, and on
 * any successful run (cleared in the success return path).
 */
const overflowResumeCounts = new Map<string, number>()

/**
 * F2 (2026-09-07): the effective window each task's last overflow-compaction
 * attempt ran against. A different window on the next resume (model switch
 * after a give-up, or a window learned/hydrated between attempts) restarts
 * the halving ladder at k=1. Cleared together with the counter.
 */
const overflowResumeWindows = new Map<string, number>()

/** Clear a task's overflow-resume counter (fresh turn / successful run). */
export function resetOverflowResumeCount(taskId: string): void {
  overflowResumeCounts.delete(taskId)
  overflowResumeWindows.delete(taskId)
}

/** The model string a resume attempt should size its compaction target for.
 * Structural pick keeps this decoupled from the settings module's internal
 * PersistedSettings shape (loadSettings()'s return satisfies it). */
export function resolveRoutedModelForRun(
  settings: { activeModel?: string; agentRouting?: Record<string, AgentRoute> },
  agentId: string,
  defaultModel?: string,
): string | undefined {
  return settings.agentRouting?.[agentId]?.model ?? defaultModel ?? settings.activeModel ?? undefined
}

/**
 * Root params for the run (AnyBuff P1 B3): `maxContextLength` carries the
 * §3.3 compaction trigger — min(0.7·W, W − reserve(W, out)) — so base2's
 * pruner budgets scale to the model's real window instead of the baked 400k.
 * Falls back to the baked trigger of the 1M unknown-window fallback, mirroring
 * the runtime's own compactContext path (B2).
 */
export function buildRunContextParams(
  agentId: string,
  defaultModel?: string
): { maxContextLength: number } {
  const model = resolveRoutedModelForRun(loadSettings(), agentId, defaultModel)
  const window =
    resolveEffectiveContextWindow(model ?? '', Boolean(defaultModel)) ??
    UNKNOWN_MODEL_CONTEXT_FALLBACK
  return {
    maxContextLength: toCompactionTriggerTokens(
      window,
      resolveModelContextOutputTokens({
        agentId,
        model,
        preferModelParam: Boolean(defaultModel),
      }),
    ),
  }
}

/**
 * ADR-31: prefetch the models.dev catalog for an unknown routed model.
 *
 * This used to hydrate from the gateway/models.dev and WRITE the result into
 * settings. Catalog values are read-only by design (plan D9): persisting them
 * would make "user declared" and "auto-fetched" indistinguishable and poison
 * ADR-27 provenance. The resolver reads the catalog directly on every request,
 * so an event-driven refresh is all this needs to do; failures silently keep
 * the conservative fallback and never surface as run errors.
 */
export function hydrateUnknownModelCaps(settings: {
  activeModel?: string
  agentRouting?: Record<string, AgentRoute>
}, agentId: string, defaultModel?: string): void {
  const model = resolveRoutedModelForRun(settings, agentId, defaultModel)
  if (!model || !model.includes('/')) return
  const providerId = model.split('/')[0]
  // Already know the window (declared, learned, or resolved from the
  // snapshot/cache) — nothing to do.
  if (resolveEffectiveContextWindow(model) !== undefined) return
  void prefetchModelCatalogForModel({ providerId, model })
}

/**
 * P0 A2 durable write-back (plan §4.6 差異 #1 close-out, 2026-09-07): windows
 * learned from real overflow errors live in the SDK's in-memory overlay. Route
 * new overlays through the same gap-only, best-effort settings writer B1d
 * hydration uses (recordProviderModelCapability never overrides an explicit
 * windowTokens and never throws) so a gateway's real window survives process
 * restarts instead of being re-learned on every boot.
 */
setLearnedContextWindowSink(({ providerId, model, windowTokens }) => {
  recordProviderModelCapability({ providerId, model, windowTokens })
})

export type OverflowResumePlan =
  | { action: 'run' }
  | { action: 'compact'; k: number; maxTokens: number }
  | { action: 'give-up'; message: string }

/**
 * Pure, testable overflow-resume decision (AnyBuff P0 A4). Given the previous
 * failure's classified reason, the resumable history and the effective context
 * window, choose one of:
 * - `run`: not an overflow resume — unchanged behavior;
 * - `compact`: increment k and compact toward trigger(W) × 0.5^(k−1);
 * - `give-up`: k already exceeded the cap — surface the explicit message.
 * A changed effective window (F2, 2026-09-07) restarts the ladder at k=1 with
 * the full trigger of the NEW window — the give-up guidance says "switch to a
 * larger window", and following it must not stay blocked by a stale k.
 */
export function planOverflowResume(params: {
  resumeReason: string | undefined
  previousRunMessageHistory: unknown
  effectiveWindowTokens: number | undefined
  previousK: number
  /** Effective window the previous overflow attempt ran against (F2). */
  previousWindowTokens?: number
}): OverflowResumePlan {
  const isOverflow = params.resumeReason === 'context-overflow'
  const hasHistory = Array.isArray(params.previousRunMessageHistory) && params.previousRunMessageHistory.length > 0
  if (!isOverflow || !hasHistory) return { action: 'run' }

  const window = params.effectiveWindowTokens ?? UNKNOWN_MODEL_CONTEXT_FALLBACK
  // F2: a changed window (model switch after give-up, or a window learned or
  // hydrated between attempts — including the 1M fallback resolving to a real
  // value) restarts the halving ladder at k=1 sized for the NEW window.
  const windowChanged =
    params.previousWindowTokens !== undefined &&
    params.previousWindowTokens !== window
  const k = windowChanged ? 1 : params.previousK + 1
  if (k > CONTEXT_OVERFLOW_RESUME_MAX_K) {
    return {
      action: 'give-up',
      message:
        'Context window exceeded this model’s limit even after compression. Switch to a model with a larger context window, or declare its windowTokens in anybuff.json.'
    }
  }

  const trigger = toCompactionTriggerTokens(window)
  // Halve each consecutive attempt so the loop converges instead of ping-ponging
  // at the same budget; floor at 1000 so a tiny window never underflows.
  const maxTokens = Math.max(1_000, Math.floor(trigger * Math.pow(0.5, k - 1)))
  return { action: 'compact', k, maxTokens }
}

/**
 * Run the agent for a conversation. The run is owned by the main process and
 * keyed by taskId; all context resolution (previousRun) happens here, so the
 * renderer never needs to hold or restore an opaque state blob.
 */
/** Best available conversation title for approval/ask_user prompts. */
function conversationTitle(entry: { transcript: Array<{ kind: string; text?: string }> }): string {
  for (let i = entry.transcript.length - 1; i >= 0; i -= 1) {
    const item = entry.transcript[i]
    if (item.kind === 'user' && item.text?.trim()) return item.text.trim().slice(0, 120)
  }
  return 'Conversation'
}

export async function startRun(opts: StartRunOptions): Promise<RunResult> {
  const { cwd, prompt, displayText, taskId, projectKey } = opts
  // Upstream semantics (ADR-23): the run's root agent comes ONLY from the UI
  // mode — an @agent token in the prompt is handled by the root itself
  // ("Spawn mentioned agents") as a sub-agent spawn, not a root override.
  const mode = opts.mode ?? 'default'
  const agentId = AGENT_ID_FOR_MODE[mode]
  // Task/tab-scoped defaults. Model/agent routes in anybuff.json still win;
  // these replace the persistent defaultModel/defaultReasoningEffort for THIS
  // run, so concurrent tabs cannot read each other's selector state.
  const runModel =
    typeof opts.model === 'string' && opts.model.trim() ? opts.model.trim() : undefined
  const runReasoningEffort =
    typeof opts.reasoningEffort === 'string' && opts.reasoningEffort !== 'default'
      ? opts.reasoningEffort
      : undefined
  // #17: normalize image content once — the SDK accepts base64 image parts on
  // the run; a malformed entry is dropped rather than failing the whole turn.
  const imageContent = (opts.content ?? []).filter(
    (p): p is { type: 'image'; image: string; mediaType: string } =>
      p.type === 'image' && typeof p.image === 'string' && p.image.length > 0 && typeof p.mediaType === 'string'
  )

  const entry = getSession(taskId)
  if (!entry) return { ok: false, taskId, error: 'Unknown task' }
  if (!prompt.trim()) return { ok: false, taskId, error: 'Empty prompt' }

  // Admission → registry are one synchronous section (no await between them),
  // so two prompts for the same task cannot both pass the check. The project
  // is deliberately NOT part of admission: Build + Plan may run concurrently
  // on the same working tree, and work-tree conflicts are user-managed.
  const admission = resolveRunAdmission({ taskId, runs: listRuns() })
  if (!admission.ok) {
    return {
      ok: false,
      taskId,
      error: 'Another task is already running',
      code: admission.code,
      runningTaskId: admission.runningTaskId,
    }
  }

  const runCtx = createRun({ taskId, cwd, projectKey, agentId, mode })

  /** Owner-guarded leftovers capture + transcript-echo retract for this run. */
  const settleSteering = (): { steeredLeftovers?: { pushId: string; text: string }[] } => {
    const leftovers: SteeringEntry[] = deactivateSteering(runCtx.steeringOwnerId)
    if (leftovers.length > 0) {
      retractSteeringEcho(taskId, leftovers.map((e) => e.pushId))
      return { steeredLeftovers: leftovers.map(({ pushId, text }) => ({ pushId, text })) }
    }
    return {}
  }

  /** Tag every event with THIS run's identity before it reaches the sink. */
  const emit = (event: UiEvent): void => {
    broadcastEvent({ ...event, taskId, runId: runCtx.runId })
  }

  // Test seams may have cleared the module-level emitter; a live run always
  // needs it installed before enqueueing its first approval/ask_user prompt.
  setInteractivePromptEmitter(emitInteractivePrompt)

  try {
    markRunning(taskId)
    // ADR-30: open the steering mailbox for THIS run only. The sendNow handler
    // resolves the run by taskId; the mailbox owner guards late drains.
    activateSteering(runCtx.steeringOwnerId)

    // Open a fresh assistant bubble in the transcript (and the user message for
    // non-resume turns), then announce the run so any view can show its status.
    if (opts.resume === true) {
      beginResumeTurn(taskId)
    } else {
      // ADR-41: carry this turn's `@conv:` ids on the transcript row so later
      // turns (and restarts) rebuild the sticky allowlist without the token.
      beginUserTurn(taskId, displayText || prompt.trim(), opts.referencedTaskIds)
    }
    emit({ type: 'run_status', status: 'running' })

    // P1 B1d: fill unknown model windows from the catalogs in the background
    // (persisted for the next run; the current one keeps the 1M fallback).
    hydrateUnknownModelCaps(loadSettings(), agentId, runModel)

    // Load custom agents (.agents/). A broken agent file must never block the whole
    // run — fall back to the bundled definitions and report the load failure.
    let definitions: Record<string, any>
    let customAgentIds: string[] = []
    try {
      const built = await buildAgentDefinitions(cwd)
      definitions = built.definitions
      customAgentIds = built.local.agents.map((agent) => agent.id)
    } catch (agentLoadError) {
      definitions = bundledAgents
      emit({ type: 'error', message: `Custom agents failed to load: ${agentLoadError instanceof Error ? agentLoadError.message : String(agentLoadError)}` })
    }
    const imageConfig = getImageGenerationConfig()
    applyImageToolSurface(definitions, {
      enabled: Boolean(imageConfig),
      customIds: new Set(customAgentIds),
      customOptIn: mode === 'default',
    })
    const currentSettings = loadSettings()
    // ADR-41: conversation references. The allowlist is the STICKY set — every
    // `@conv:<taskId>` id in this task's user messages plus this payload's ids —
    // resolved across projects, deduped, capped, and fenced with z.enum. Only
    // the three selectable roots get the tool; sub-agents never see it.
    let readConversationTool: CustomToolDefinition | null = null
    try {
      const stickyRefs = collectStickyRefs(taskId, opts.referencedTaskIds, displayText)
      if (stickyRefs.length > 0) {
        // This turn's explicit refs win the 20-id cap over older sticky ids.
        const priorityRefs = [
          ...(opts.referencedTaskIds ?? []),
          ...extractConversationTokens(displayText)
        ]
        const resolved = resolveConversationRefs(stickyRefs, priorityRefs)
        if (resolved.unknown.length > 0) {
          console.warn(
            `[anybuff-conversation] dropped unknown conversation ids: ${resolved.unknown.join(', ')}`
          )
        }
        readConversationTool = attachReadConversationTool(definitions, resolved.refs)
        if (readConversationTool) {
          console.info(
            `[anybuff-conversation] read_conversation mounted for task ${taskId} (${resolved.refs.length} conversation(s))`
          )
        }
      }
    } catch (conversationError) {
      // A broken/missing reference must never block the run.
      console.warn('[anybuff-conversation] failed to mount read_conversation:', conversationError)
    }
    // The main agent's model for THIS run: agent route → task-scoped selection
    // → global default (resolveRoutedModelForRun precedence). Stamped onto the
    // finish event (and transcript) so the message footer can show which model
    // completed the turn's answer.
    const effectiveModel = resolveRoutedModelForRun(currentSettings, agentId, runModel)

    let attempt = 0
    while (true) {
      attempt++

      // Fresh user turn (not a resume): the overflow-resume k-counter is
      // turn-scoped — a new prompt must start from a clean loop budget.
      if (attempt === 1 && opts.resume !== true) {
        resetOverflowResumeCount(taskId)
      }

      // Resolve conversation context fresh on every attempt. Attempt 1 follows
      // the caller's intent; automatic retries behave exactly like a manual
      // Resume (memory → disk runstate → checkpoint splice), so a mid-turn
      // crash during any attempt still recovers.
      let previousRun: unknown | undefined

      let resumeReason: string | undefined
      let promptAlreadyRecorded = false
      if (attempt > 1 || opts.resume === true) {
        const resumable = buildResumableState(taskId)
        previousRun = resumable?.previousRun ?? undefined

        // ADR-45: skip re-appending the turn's user message when the restored
        // history already records it — otherwise every auto-retry (and every
        // manual Resume of a failed turn) appends the same USER_PROMPT again,
        // and the duplicates push the model into "this is the Nth identical
        // message" reasoning loops that end in more timeouts. Only consulted
        // on retry/resume states, where the state provably belongs to this
        // turn — a fresh turn may legitimately repeat an older prompt.
        promptAlreadyRecorded =
          previousRun !== undefined && runStateHasUserPrompt(previousRun, prompt)
        // Overflow detection mirrors getSessionSnapshot: classify the previous
        // run's error output text with the SAME shared matcher classifyFailure
        // uses (P0 A4).
        resumeReason = resumable
          ? classifyFailure(resumable.errorMessage ?? '')
          : undefined
        if (attempt > 1) emit({ type: 'run_status', status: 'running', taskId })
      } else {
        // Plain continuation: the last completed turn's state only — never a
        // mid-turn checkpoint (its pending prompt would duplicate the turn).
        previousRun = entry.runState ?? loadTaskRunState(taskId) ?? undefined
      }

      // AnyBuff P0 A4: an overflow resume is NOT an auto-retry. Compact the
      // resumable history toward a halving target before re-running once; stop
      // with explicit guidance after the k-cap so the loop can never spin.
      if (previousRun !== undefined && resumeReason === 'context-overflow') {
        const historyContainer = previousRun as {
          sessionState?: {
            mainAgentState?: { messageHistory?: unknown; contextTokenCount?: number } & Record<string, unknown>
          } & Record<string, unknown>
        }
        const messageHistory = historyContainer?.sessionState?.mainAgentState?.messageHistory
        const effectiveWindowTokens = resolveEffectiveContextWindow(
          resolveRoutedModelForRun(currentSettings, agentId, runModel) ?? '',
          Boolean(runModel),
        )
        const plan = planOverflowResume({
          resumeReason,
          previousRunMessageHistory: messageHistory,
          effectiveWindowTokens,
          previousK: overflowResumeCounts.get(taskId) ?? 0,
          // F2: a window change (model switch after give-up, or a window
          // learned/hydrated between attempts) restarts the halving ladder.
          previousWindowTokens: overflowResumeWindows.get(taskId),
        })
        if (plan.action === 'give-up') {
          // Deliberately do NOT reset the k-counter here: the anti-loop guard
          // must survive a stubborn manual Resume (only a successful run, a
          // fresh user turn, or a CHANGED effective window — F2 in
          // planOverflowResume — re-opens the ladder) so a give-up → resume →
          // give-up click loop on the same model can never re-open the
          // halving sequence at the full trigger.
          finishRun(taskId, previousRun, {
            interrupted: true,
            errorMessage: plan.message,
          })
          emit({ type: 'error', message: plan.message, taskId })
          emit({ type: 'run_status', status: 'interrupted', taskId })
          return {
            ok: true,
            taskId,
            interrupted: true,
            reason: 'context-overflow',
            errorMessage: plan.message,
            ...settleSteering()
          }
        }
        if (plan.action === 'compact') {
          overflowResumeCounts.set(taskId, plan.k)
          overflowResumeWindows.set(
            taskId,
            effectiveWindowTokens ?? UNKNOWN_MODEL_CONTEXT_FALLBACK,
          )
          const res = compactMessagesForResume({
            messages: messageHistory as MainAgentHistoryMessage[],
            maxTokens: plan.maxTokens
          })
          if (res.compacted) {
            // Feed the SDK a shallow-cloned previousRun — never mutate the
            // persisted object in place (its disk copy stays untouched; the
            // normal run machinery persists the compacted state).
            const mainAgentState = historyContainer.sessionState?.mainAgentState as
              | { messageHistory?: unknown; contextTokenCount?: number } & Record<string, unknown>
              | undefined
            previousRun = {
              ...previousRun,
              sessionState: {
                ...historyContainer.sessionState,
                mainAgentState: {
                  ...mainAgentState,
                  messageHistory: res.messages,
                  contextTokenCount: res.estimatedTokens
                }
              }
            }
            emit({
              type: 'context_compaction',
              action: 'overflow_resume',
              taskId
            })
          }
        }
      }

      const client = new CodebuffClient({
        cwd,
        agentDefinitions: Object.values(definitions),
        approvalMode: currentSettings.approvalMode ?? 'balanced',
        requestApproval: async (request: { command: string; cwd: string; mode: string }) => {
          if (!hasInteractiveSink()) return false
          const approved = await enqueuePrompt({
            runId: runCtx.runId,
            taskId,
            title: conversationTitle(entry),
            kind: 'approval',
            payload: request,
          })
          return approved === true
        },
        overrideTools: {
          ask_user: async (input: { questions?: unknown }) => {
            const questions = Array.isArray(input?.questions) ? input.questions : []
            if (!hasInteractiveSink() || questions.length === 0) {
              return [{ type: 'json', value: { skipped: true } }]
            }
            const answers: unknown = await enqueuePrompt({
              runId: runCtx.runId,
              taskId,
              title: conversationTitle(entry),
              kind: 'ask_user',
              payload: questions,
            })
            // The renderer replies with the shape it collected from the user;
            // `skipped` marks a dismiss. Host-core accepts JSON-able values only.
            const safe =
              answers === undefined || answers === null
                ? { skipped: true }
                : (answers as { skipped?: boolean } & Record<string, unknown>)
            return [{ type: 'json', value: safe as never }]
          },
        },
        handleEvent: (event) => {
          const normalized = normalizeEvent(event)
          if (normalized.type !== 'ignored') {
            if (isSilentAgentEvent(normalized)) return
            if (normalized.type === 'finish' && effectiveModel) normalized.model = effectiveModel
            applyEvent(taskId, normalized)
            emit(normalized)
          }
        },
        handleStreamChunk: (chunk) => {
          // Only the main agent's plain-text chunks belong in the assistant bubble.
          // Sub-agent / reasoning chunks are forwarded as events so the UI can
          // choose to render them separately — they must not be appended to the
          // main assistant message (that caused duplicated/spliced replies).
          if (typeof chunk === 'string') {
            applyEvent(taskId, { type: 'stream', text: chunk })
            emit({ type: 'stream', text: chunk })
          } else if (chunk && typeof chunk === 'object' && 'chunk' in chunk) {
            if (chunk.type === 'subagent_chunk') {
              const ev = { type: 'subagent_stream', text: String(chunk.chunk), agentType: chunk.agentType ? String(chunk.agentType) : undefined }
              if (ev.agentType && SILENT_AGENT_TYPES.has(ev.agentType)) return
              applyEvent(taskId, ev)
              emit(ev)
            } else if (chunk.type === 'reasoning_chunk') {
              const ev = { type: 'reasoning_stream', text: String(chunk.chunk) }
              applyEvent(taskId, ev)
              emit(ev)
            }
          }
        },
      })

      runCtx.client = client
      const runState = await client.run({
        agent: agentId,
        // Upstream resume semantics: when the restored history already contains
        // this turn's user prompt, pass an empty prompt so the runtime
        // does not append a duplicate USER_PROMPT message.
        prompt: promptAlreadyRecorded ? '' : prompt,
        // ADR-45: with an empty prompt the runtime would still append a
        // params-only user message (the <system>Structured run parameters…
        // </system> block). This flag suppresses the append entirely — the
        // restored history already carries the turn's opening message.
        ...(promptAlreadyRecorded ? { suppressRootUserPrompt: true } : {}),
        // ADR-30 mid-turn steering: the agent loop calls this at each step
        // boundary; texts pushed by sendNow since the last boundary are
        // injected into the running turn as user prompts. The transcript echo
        // was already appended at push time (sendNow handler), so this only
        // hands over the texts. Returning [] on abort leaves the entries in
        // the mailbox for the leftover handling at settle (settleSteering).
        drainSteeringMessages: () => {
          if (runCtx.abort.signal.aborted) return []
          return drainSteeringMailbox(runCtx.steeringOwnerId)
        },
        // #4 圖片附件: base64 image parts ride the SDK's multimodal content
        // channel (never the prompt string) so vision-capable models see them.
        ...(imageContent.length > 0 && !promptAlreadyRecorded ? { content: imageContent } : {}),
        // ADR-41: the fenced conversation-reference tool (mounted only when the
        // sticky allowlist resolved to at least one existing conversation).
        ...(readConversationTool ? { customToolDefinitions: [readConversationTool] } : {}),
        // #17 保險絲: user-configured per-run step cap (0 → SDK default 200)
        // and cost-mode flag. maxAgentSteps resets every run by SDK semantics.
        ...(currentSettings.maxAgentSteps && currentSettings.maxAgentSteps > 0
          ? { maxAgentSteps: currentSettings.maxAgentSteps }
          : {}),
        ...(currentSettings.costMode && currentSettings.costMode !== 'normal'
          ? { costMode: currentSettings.costMode }
          : {}),
        // Task-scoped routing defaults for concurrent tabs. Mode/agent routes
        // in anybuff.json still take precedence inside the SDK.
        ...(runModel ? { defaultModel: runModel } : {}),
        ...(runReasoningEffort ? { defaultReasoningEffort: runReasoningEffort } : {}),
        // AnyBuff P1 B3: forward the window-derived compaction trigger so
        // base2's baked 400k pruner budgets scale with the real model window.
        params: buildRunContextParams(agentId, runModel),
        previousRun: previousRun as RunState | undefined,
        signal: runCtx.abort.signal,
        // ADR-12: decrypted provider keys travel through the SDK injection
        // channel, not process.env.
        apiKeyOverrides: getProviderApiKeyOverrides(),
        // Web search provider config (provider + optional search API keys).
        // Keys travel via this run-options channel (ADR-12), never process.env.
        webSearch: getWebSearchConfig(),
        // ADR-43: task-scoped image assets. The host passes the asset dir; the
        // SDK owns provider resolution, HTTP, manifests and the per-run cap.
        ...(imageConfig
          ? {
              imageGeneration: {
                model: imageConfig.model,
                maxPerRun: imageConfig.maxPerRun,
                outputDir: join(imageConfig.outputDir, taskId),
              },
            }
          : {}),
        // Skills page toggle (skills plan D4): one SDK flag governs BOTH the
        // startup skill loader and fileContext (run-state), so the skill
        // tool's disk lookup always matches the injected list. Default ON —
        // this host process belongs to the user whose skills these are (the
        // SDK's documented opt-in condition; its `false` default guards
        // SERVER processes, which AnyBuff is not). Legacy settings files have
        // no field → undefined → `?? true`.
        includeHomeSkills: currentSettings.globalSkillsEnabled ?? true,
        // Upstream emits full RunState snapshots every ~5s while in flight;
        // #1 資安級防護：敏感檔（.env、SSH 金鑰、kubeconfig、憑證…）一律
        // 擋在 agent 可讀範圍外，避免金鑰內容隨 LLM context 離開本機。
        fileFilter: ((filePath: string) =>
          isSensitiveFile(filePath) ? { status: 'blocked' as const } : { status: 'allow' as const }
        ) satisfies FileFilter,
        // persist them so a crashed session resumes mid-turn.
        onStateSnapshot: (snapshot) => {
          try {
            saveTaskCheckpoint(taskId, snapshot)
          } catch {
            // checkpoint persistence is best-effort; never kill the run
          }
        }
      })

      const failure = classifyInterrupted(runState)
      if (!failure) {
        // Any successful run clears the task's overflow-resume counter (P0 A4):
        // the k-cap is scoped to consecutive overflow failures only.
        resetOverflowResumeCount(taskId)
        finishRun(taskId, runState, { interrupted: false })
        emit({ type: 'run_status', status: 'idle', taskId })
        return { ok: true, taskId, interrupted: false, ...settleSteering() }
      }

      // Transient failures (network / timeout / rate-limit) auto-retry with
      // backoff before giving up and falling back to the manual Resume banner.
      const retryEligible =
        !runCtx.abort.signal.aborted &&
        failure.reason !== undefined &&
        AUTO_RETRY_REASONS.has(failure.reason) &&
        failure.autoRetryable !== false
      const canAutoRetry = retryEligible && attempt <= AUTO_RETRY_MAX_RETRIES

      if (!canAutoRetry) {
        finishRun(taskId, runState, { interrupted: true, errorMessage: failure.errorMessage })
        emit({ type: 'run_status', status: 'interrupted', taskId })
        return {
          ok: true,
          taskId,
          interrupted: true,
          reason: failure.reason,
          errorMessage: failure.errorMessage,
          ...settleSteering()
        }
      }

      // Persist the failed attempt's state (it becomes the retry's context and
      // a crash-safety net) without spamming the transcript with the raw error —
      // the next attempt will likely succeed and make the noise pointless.
      finishRun(taskId, runState, { interrupted: true, errorMessage: failure.errorMessage, silentError: true })
      // The retry backoff still owns this task: keeping it in the running set
      // prevents delete/remove/dropSession from tearing down a live run.
      markRunning(taskId)

      const delayMs = computeRetryDelayMs(attempt)
      emit({
        type: 'auto_retry',
        taskId,
        status: failure.reason,
        message: autoRetryHeadline(failure.reason),
        text: failure.errorMessage,
        attempt: attempt + 1,
        maxAttempts: AUTO_RETRY_MAX_RETRIES + 1,
        nextAt: Date.now() + delayMs
      })

      const elapsed = await waitForDelay(delayMs, runCtx.abort.signal)
      if (!elapsed) {
        // User pressed Stop while waiting — treat as an intentional stop.
        emit({ type: 'run_status', status: 'interrupted', taskId })
        return {
          ok: true,
          taskId,
          interrupted: true,
          reason: 'stopped',
          errorMessage: failure.errorMessage,
          ...settleSteering()
        }
      }

      beginResumeTurn(taskId)
      markRunning(taskId)
      // A retry attempt start: re-assert this run's mailbox owner. activate is
      // idempotent per owner (steering-mailbox.ts), so entries pushed since the
      // failed attempt's last drain survive to the fresh attempt instead of
      // being wiped or reported as leftovers of a dead attempt.
      activateSteering(runCtx.steeringOwnerId)
    }
  } catch (error) {
    // The SDK resolves (not rejects) on abort/API errors, so this only fires on
    // unexpected failures. Report the error so the UI can offer to retry.
    finishRun(taskId, null, { interrupted: true, errorMessage: error instanceof Error ? error.message : String(error) })
    emit({ type: 'run_status', status: 'interrupted', taskId })
    return {
      ok: false,
      taskId,
      error: error instanceof Error ? error.message : String(error),
      interrupted: true,
      reason: 'error',
      ...settleSteering()
    }
  } finally {
    // Settle anything this run left waiting before releasing its identity.
    dropPromptsForRun(runCtx.runId)
    const leftovers = deactivateSteering(runCtx.steeringOwnerId)
    if (leftovers.length > 0) {
      // Safety net for early returns that skipped settleSteering: never leave
      // push-time steering echoes orphaned in the transcript.
      retractSteeringEcho(taskId, leftovers.map((entry) => entry.pushId))
    }
    runCtx.client = null
    releaseRun(runCtx.runId)
  }
}

/**
 * Classify a finished run state. Returns null when the run completed normally;
 * otherwise carries the raw error message, its classified reason key, and
 * whether the failure qualifies for automatic retry.
 */
function classifyInterrupted(runState: RunState): {
  reason?: string
  errorMessage?: string
  autoRetryable?: boolean
} | null {
  const output = runState.output as {
    type?: string
    message?: string
    error?: string
    statusCode?: number
  } | undefined
  const interrupted = output?.type === 'error'
  if (!interrupted) return null

  const errorMessage =
    [output?.message, output?.error].filter((v): v is string => typeof v === 'string' && v.length > 0).join(' ') ||
    'Run failed'

  // A whole-run safety timeout ("Run timed out after Nms") means the turn got
  // stuck, not that the provider hiccuped — re-running it up to 3 more times
  // would silently burn hours and tokens. Request-level timeouts (different
  // messages) stay retryable.
  if (/^run timed out after/i.test(errorMessage)) {
    return { reason: classifyFailure(errorMessage), errorMessage, autoRetryable: false }
  }

  // ADR-45: the inner stream-recovery ladder already gave up (mirrors
  // REPEATED_STREAM_INTERRUPTIONS_MESSAGE / REPEATED_OUTPUT_LIMIT_MESSAGE in
  // @codebuff/agent-runtime — host-core does not depend on that package, so
  // the giveaway substrings live in STREAM_RECOVERY_GIVE_UP_MARKERS;
  // give-up-parity.test.ts locks the wording against the agent-runtime
  // source). Re-running the turn would reset the ladder's streak with a
  // fresh USER_PROMPT and multiply the outage instead of recovering from it.
  if (STREAM_RECOVERY_GIVE_UP_MARKERS.some((marker) => errorMessage.includes(marker))) {
    return { reason: classifyFailure(errorMessage), errorMessage, autoRetryable: false }
  }

  // Structured status codes beat message-text matching: providers localize or
  // reword errors, but 429/408/5xx are unambiguous transient signals.
  let reason = classifyFailure(errorMessage)
  if (typeof output?.statusCode === 'number') {
    if (output.statusCode === 429) reason = 'rate-limit'
    else if (output.statusCode === 408) reason = 'timeout'
    else if (output.statusCode >= 500) reason = 'network'
    else if (output.statusCode === 401 || output.statusCode === 403) reason = 'auth'
  }

  return { reason, errorMessage }
}

/** ADR-45: mirrors of @codebuff/agent-runtime's stream-recovery give-up
 *  messages (REPEATED_STREAM_INTERRUPTIONS_MESSAGE /
 *  REPEATED_OUTPUT_LIMIT_MESSAGE, tools/stream-parser.ts). host-core does
 *  not depend on agent-runtime; __tests__/give-up-parity.test.ts locks the
 *  wording against the source. */
export const STREAM_RECOVERY_GIVE_UP_MARKERS = [
  'The connection kept dropping mid-response',
  'The model kept ending after reasoning',
] as const

/** Short human headline per retryable failure reason (renderer mirrors this). */
function autoRetryHeadline(reason: string | undefined): string {
  switch (reason) {
    case 'network':
      return 'Network error — reconnecting automatically'
    case 'timeout':
      return 'Request timed out — retrying automatically'
    case 'rate-limit':
      return 'Rate limited — backing off before retrying'
    default:
      return 'Temporary issue — retrying automatically'
  }
}

export interface AbortRunResult {
  ok: boolean
  code?: 'ambiguous-target' | 'not-found'
  error?: string
  runningTaskIds?: string[]
}

/**
 * Abort one run. With no target, only a single active run is unambiguous; a
 * multi-run process returns ambiguous-target (there is no implicit stop-all
 * renderer channel).
 */
export function abortRun(target: { taskId?: string; runId?: string } = {}): AbortRunResult {
  let run: RunContext | undefined
  if (target.runId) {
    run = getRun(target.runId)
  } else if (target.taskId) {
    run = getRunByTaskId(target.taskId)
  } else {
    const all = listRuns()
    if (all.length === 0) return { ok: true }
    if (all.length > 1) {
      return {
        ok: false,
        code: 'ambiguous-target',
        error: 'More than one run is active — specify taskId or runId.',
        runningTaskIds: all.map((item) => item.taskId)
      }
    }
    run = all[0]
  }
  if (!run) return { ok: false, code: 'not-found', error: 'No matching active run' }
  dropPromptsForRun(run.runId)
  run.abort.abort()
  return { ok: true }
}

/** Internal quit/cleanup path: abort every active run (not a renderer channel). */
export function abortAllRuns(): void {
  for (const run of listRuns()) {
    dropPromptsForRun(run.runId)
    run.abort.abort()
  }
}