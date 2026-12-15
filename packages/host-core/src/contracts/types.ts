/**
 * Shared host-contract value types — the single source of truth (ADR-18
 * convention) for shapes that cross the shell boundary. Previously these were
 * duplicated across desktop/src/main/*, desktop/src/preload and the renderer;
 * both the Electron preload and the WS protocol now import from here so the
 * 54 `AnyBuff:*` channels stay in lockstep.
 */

import type { QueryIndexData, QueryIndexQuery } from './codebase-index'

export interface TodoItem {
  task: string
  completed: boolean
}

export interface FileChange {
  path: string
  action: 'create' | 'modify' | 'delete'
}

/**
 * One persisted transcript message — the exact shape the session store keeps
 * per task file and the preload/renderer render. Single source of truth so
 * desktop main, the WS protocol and (Phase B) the Android WebView all agree.
 */
export interface TaskMessage {
  kind: string
  text?: string
  reasoning?: string
  files?: FileChange[]
  tool?: {
    toolName: string
    status: string
    /** Stable runtime id pairing this card with its tool_result event. */
    toolCallId?: string
    agentType?: string
    agentName?: string
    detail?: string
    todos?: unknown[]
    toolInput?: Record<string, unknown>
    blockedPaths?: string[]
    /** ADR-43: generated/viewed image metadata (never base64). */
    image?: {
      image_id?: string
      image_path?: string
      path: string
      mimeType: string
      width: number
      height: number
      model?: string
      editedFrom?: string[]
      sourcePath?: string
      viewed?: boolean
    } | { errorMessage: string }
  }
  /** Epoch ms when the message was created (assistant: first token / user: send time). */
  createdAt?: number
  /** Epoch ms when the message completed (assistant: turn finished). */
  updatedAt?: number
  /**
   * The model id (`provider/model`) that completed this assistant message —
   * stamped from the run's effective model when the finish event arrives, so
   * the message footer can show which model produced the answer.
   */
  model?: string
  /** ADR-30 mid-turn steering: mailbox push id of the row the sendNow echo
   *  wrote (retractable when the run settles without draining the entry). */
  steeringId?: string
  /** ADR-41: conversation ids the user referenced (`@conv:`) when sending this
   *  row. The composer inserts the conversation TITLE, so the ids ride here —
   *  the sticky allowlist must survive a follow-up turn that never re-references
   *  (and a restart, where only the transcript is left). */
  referencedTaskIds?: string[]
}

/** Normalized run event pushed to the renderer (the preload's UiEvent shape). */
export interface UiEvent {
  type: string
  /** Task (conversation) this event belongs to — the renderer filters by it. */
  taskId?: string
  /** Execution id for concurrent-run routing (host P1). */
  runId?: string
  /** Interactive prompt id (approval / ask_user FIFO). */
  promptId?: string
  /** Conversation title shown on the interactive prompt modal. */
  title?: string
  text?: string
  action?: string
  toolName?: string
  /** Stable runtime id pairing a tool_call with its tool_result (batch-safe). */
  toolCallId?: string
  status?: string
  agentType?: string
  /** Human-readable agent name from the runtime (falls back to agentType in the UI). */
  agentName?: string
  model?: string
  message?: string
  files?: string[]
  changedFiles?: FileChange[]
  used?: number
  max?: number
  totalCost?: number
  queryInput?: QueryIndexQuery
  queryIndex?: QueryIndexData
  todos?: TodoItem[]
  /** #12 工具具名卡片：lightweight tool-call parameters (paths/pattern/url/command…). */
  toolInput?: Record<string, unknown>
  /** #12 read_files 中被 isSensitiveFile 擋住的路徑（UI 畫刪除線 + blocked 徽章）。 */
  blockedPaths?: string[]
  /** ADR-43: generated/viewed image metadata extracted from the tool result. */
  image?: {
    image_id?: string
    image_path?: string
    path: string
    mimeType: string
    width: number
    height: number
    model?: string
    editedFrom?: string[]
    sourcePath?: string
    viewed?: boolean
  } | { errorMessage: string }
  raw?: unknown
  /* auto_retry events */
  attempt?: number
  maxAttempts?: number
  /** Unix ms when the next automatic retry will fire. */
  nextAt?: number
}

/** UI agent mode — selects the bundled root agent. */
export type UIAgentMode = 'default' | 'plan' | 'chat'

/** #4 multimodal image part (base64, no data: prefix) from the composer. */
export interface RunImagePart {
  type: 'image'
  image: string
  mediaType: string
}

/** Payload of AnyBuff:runPrompt. */
export interface RunPromptPayload {
  cwd: string
  prompt: string
  displayText?: string
  /** Existing conversation to continue; omitted = start a new one. */
  taskId?: string
  resume?: boolean
  mode?: UIAgentMode
  /** #4 圖片附件/剪貼簿貼圖: base64 image parts sent alongside the prompt. */
  content?: RunImagePart[]
  /** ADR-41: task ids the user referenced with `@conv:` in this turn; merged
   *  with the task's sticky set to build the `read_conversation` allowlist. */
  referencedTaskIds?: string[]
}

/**
 * One conversation offered by the composer's @-mention menu (ADR-41). Built
 * from the existing `listProjects` payload — no extra channel. The renderer
 * keeps a structurally identical local copy so it never imports host-core.
 */
export interface MentionConversationInfo {
  taskId: string
  projectPath: string
  projectName: string
  /** First prompt, one line. */
  title: string
  /** Epoch ms (updatedAt ?? createdAt) — used for newest-first ordering. */
  updatedAt?: number
}

/** Entry of AnyBuff:listMentionAgents — an agent offered by the @-mention menu. */
export interface MentionAgentInfo {
  id: string
  displayName: string
  /** Short spawner description shown under the id in the menu. */
  description?: string
}

/** App-level state returned by AnyBuff:getState. */
export interface AppStateSnapshot {
  cwd: string | null
  settings: unknown
  running: boolean
  /** Compatibility view: set only when exactly one run is active. */
  runningTaskId: string | null
  /** All tasks with an active run (renderer reload / diagnostics). */
  runningTaskIds?: string[]
  agentIds: string[]
}

/** Full snapshot of a conversation (AnyBuff:getTaskView). */
export interface TaskViewSnapshot {
  exists: boolean
  cwd?: string
  transcript: TaskMessage[]
  status: 'idle' | 'running' | 'interrupted'
  canResume: boolean
  resumeReason?: string
  resumeErrorMessage?: string
  resumeSource?: 'memory' | 'runstate' | 'checkpoint'
  /** Last locally-estimated context size persisted with the run state. */
  contextTokenCount?: number
  /** Current model window per UI mode, resolved when the view is read. */
  contextWindowTokensByMode?: Partial<Record<UIAgentMode, number>>
}

/** Update lifecycle events forwarded over AnyBuff:updateEvent. */
export type UpdateUiEvent =
  | { type: 'checking-for-update' }
  | { type: 'update-available'; version?: string }
  | { type: 'update-not-available'; version?: string }
  | { type: 'download-progress'; percent?: number }
  | { type: 'update-downloaded' }
  | { type: 'update-error'; message?: string }
