import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent as ReactDragEvent } from 'react'
import AskUserBanner from './components/AskUserBanner'
import Sidebar, { type ProjectRecord, type TaskRecord, type SearchResult } from './components/Sidebar'
import RightPanel, { type RightTab } from './components/RightPanel'
import SettingsModal from './components/SettingsModal'
import AgentWizardModal from './components/AgentWizardModal'
import ErrorBoundary from './components/ErrorBoundary'
import Composer, { type AgentMode, type AgentMentionInfo, type Attachment, type ComposerHandle, type SkillInfo } from './components/Composer'
import MessageQueuePanel, { type QueuedMessage } from './components/MessageQueuePanel'
import ChatNav, { type ChatNavHandle } from './components/ChatNav'
import ReviewScopePanel from './components/ReviewScopePanel'
import CompactConfirmModal from './components/CompactConfirmModal'
import ExportConversationModal from './components/ExportConversationModal'
import MoveConversationModal from './components/MoveConversationModal'
import {
  moveTaskBetweenProjects,
  retargetQueuedCwd,
  retargetTabProjectPath
} from './utils/move-conversation'
import {
  appendUniqueAttachments,
  base64ToBytes,
  checkMessageBudget,
  classifyImageExtension,
  normalizeImageBytes,
  VISION_IMAGE_SPEC,
  type ImageSkipCode
} from './utils/image-normalize'
import DiagnosticsModal from './components/DiagnosticsModal'
import RunElapsed from './components/RunElapsed'
import {
  buildInterviewPrompt,
  buildReviewPrompt,
  REVIEW_SCOPE_OPTIONS,
  type ReviewScope
} from './utils/prompt-builders'
import { formatBashContext, type BashCommandResult } from './utils/bash-context'
import {
  serializeConversationToMarkdown,
  suggestExportFileName,
  type ExportMessage,
  type ExportOptions
} from './utils/export-conversation'
import {
  isNotificationSoundEnabled,
  playRunFinishedSound,
  playRunInterruptedSound,
  playRunPausedSound,
  setNotificationSoundEnabled
} from './utils/notification-sounds'
import { AssistantBubble, ImageMessage, ThoughtBlock, TodoCard, ToolCard, UserBubble, type TodoTodo, type ToolItem } from './components/ChatMessage'
import { ProcessGroup, ThinkingDots } from './components/ProcessGroup'
import { buildChatNodes, findProcessGroup, isGroupOpen } from './utils/chat-groups'
import { buildChatMap, resolveWaypoint, stepWaypoint, userWaypoints, type ChatMapRow } from './utils/chat-nav'
import { compactionNote } from './utils/compaction-note'
import { findToolResultIndex, sweepRunningCards } from './utils/tool-events'
import {
  canSteerQueuedMessage,
  canSteerRunningTurn,
  leftoverRequeueItems,
} from './utils/send-routing'
import { addTaskCost, removeTaskCost, taskCostUsd, type TaskCostMap } from './utils/task-cost'
import {
  moveQueueItemWithinTarget,
  promoteQueueItemWithinTarget,
  queueItemsForView,
  queueTargetKey,
} from './utils/queue-routing'
import { promptVisibleInActiveTab } from './utils/prompt-routing'
import {
  buildConversationRefsBlock,
  extractConversationRefs,
  stripConversationTokens,
  type MentionConversationInfo
} from './utils/conversation-mentions'
import {
  clampTabReasoningEffort,
  DEFAULT_TAB_SELECTION,
  mergeTabSelection,
  resolveTabSelection,
  sameTabSelection,
  type PartialTabSelection,
  type TabSelection,
} from './utils/tab-selection'
import { getReasoningOptionsForModel } from './utils/reasoning'
import { mainModelValues, resolveDefaultMainModel } from './utils/chat-models'
import {
  autoRetryStripText,
  isAutoRetryStripVisible,
  pruneExpiredRetryNotices,
  type AutoRetryStripNotice,
} from './utils/auto-retry-strip'
import {
  terminalRunBody,
  terminalRunHeading,
  terminalRunKey,
} from './utils/run-notifications'
import {
  addTaskId,
  dropTaskValue,
  isStaleTerminalRun,
  removeTaskId,
  setTaskValue,
} from './utils/run-state'
import { watchReconnectResync } from './host/reconnect-resync'
import { clampComposerSelection, composerDraftKey, createComposerDraft, EMPTY_COMPOSER_DRAFT, isComposerTextEmpty, type ComposerDraft } from './utils/composer-draft'
import {
  findDraftTab,
  isPristineDraftTab,
  makeTabId,
  moveWorkspaceTab,
  neighborTabAfterClose,
  neighborTabAfterRemoval,
  projectInitial,
  replaceDraftTabWithTask,
  retargetDraftTab,
  tabTitleFromPrompt,
  type TabDropEdge,
  type WorkspaceTab
} from './utils/workspace-tabs'
import { FileChangesSummary, type FileChange } from './components/FileChangesSummary'
import {
  AlertCircleIcon,
  AppIcon,
  CheckCircleIcon,
  ChevronDownIcon,
  CopyIcon,
  DownloadIcon,
  EditIcon,
  ExternalLinkIcon,
  FolderIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  InfoIcon,
  ListIcon,
  PanelLeftIcon,
  PanelRightIcon,
  PaperclipIcon,
  PlusIcon,
  UndoIcon,
  WindowMinimizeIcon,
  WindowMaximizeIcon,
  WindowRestoreIcon,
  WindowCloseIcon,
  XIcon
} from './components/Icons'
import type { TreeNode } from './components/FileTree'
import FilePreviewModal from './components/FilePreviewModal'
import { recordToolOutputForTrial, logPickOutcome } from './utils/trial-counter'
import { hasOverlayBackLayer, popOverlayBackLayer } from './host/overlay-back-stack'
import { capTaskTitle, collectTitleBackfillCandidates, taskTitle } from './utils/task-title'
import type { UiEvent } from '../../preload'

interface UiSettings {
  providers: {
    id: string
    label: string
    models: string[]
    /** ADR-43 image-generation declarations (custom image model opt-in). */
    modelCapabilities?: Record<string, { image?: unknown }>
  }[]
  activeModel: string
  reasoningEffort: string
  approvalMode: string
  /** ADR-25 per-model reasoning ladders (qualified + bare-id keys) from host settings. */
  reasoningLadders?: Record<string, string[]>
}

type ChatItem =
  | { kind: 'user'; text: string; ts?: number; /** ADR-30: push id of a live "Send now" echo (retractable). */ steeringId?: string }
  /** model: 完成該則訊息的模型 id（host 在 finish 事件蓋戳，footer 顯示用）。 */
  | { kind: 'assistant'; text: string; reasoning?: string; ts?: number; model?: string }
  | { kind: 'tool'; tool: ToolItem }
  | { kind: 'file-changes'; files: FileChange[] }
  | { kind: 'compaction'; text: string }
  | { kind: 'system'; text: string }

/** Android WebView has no titlebar: one implicit tab preserves the pre-tabs view semantics. */
const MOBILE_TAB_ID = 'mobile-single-tab'

/** Per-tab composer state that is not the draft text/caret: staged files,
 *  interview mode, and `!command` output waiting for the next prompt. */
interface ComposerSession {
  attachments: Attachment[]
  interviewArmed: boolean
  bashResults: BashCommandResult[]
}

const emptyComposerSession = (): ComposerSession => ({
  attachments: [],
  interviewArmed: false,
  bashResults: [],
})

const isComposerSessionEmpty = (session: ComposerSession): boolean =>
  session.attachments.length === 0 && !session.interviewArmed && session.bashResults.length === 0

/** Silent background polling / internal tools that should be hidden from the UI timeline */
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

const DEFAULT_PROMPT_HEIGHT = 44
const MAX_PROMPT_HEIGHT = 160

/** Mobile/WebView cap on in-view conversation items (see the trim effect). */
const MAX_MOBILE_CHAT_ITEMS = 300

/** Viewport offset (px) treated as the reader's "current question" line. */
const NAV_READING_LINE_PX = 32

/** Human-readable banner text per failure reason. */
function resumeBannerText(reason: string | undefined): string {
  switch (reason) {
    case 'stopped':
      return 'This run was stopped — your progress and conversation are preserved.'
    case 'rate-limit':
      return 'The model API rate limit or quota was exceeded — your progress and conversation are preserved.'
    case 'auth':
      return 'Authentication failed (check your API key) — your progress and conversation are preserved.'
    case 'timeout':
      return 'The run timed out — your progress and conversation are preserved.'
    case 'network':
      return 'A network error interrupted the run — your progress and conversation are preserved.'
    case 'context-overflow':
      return 'The conversation exceeded this model’s context limit — history was compressed and the run can be resumed. If it keeps happening, switch models or declare windowTokens in anybuff.json.'
    default:
      return 'This run was interrupted — your progress and conversation are preserved.'
  }
}


const PREVIEW_SETTINGS: UiSettings = {
  providers: [
    { id: 'openai', label: 'OpenAI API', models: ['gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini'] },
    { id: 'anthropic', label: 'Anthropic API', models: ['claude-sonnet-4-5', 'claude-haiku-4-5'] }
  ],
  activeModel: 'openai/gpt-5.5',
  reasoningEffort: 'default',
  approvalMode: 'balanced'
}

const PREVIEW_SKILLS: SkillInfo[] = [
  { name: 'meta', description: 'Broad project-level implementation and validation heuristics', path: '', source: 'project' },
  { name: 'refactor', description: 'Safely restructure code with minimal behavior change', path: '', source: 'home' }
]

const PREVIEW_ITEMS: ChatItem[] = [
  { kind: 'user', text: 'Add zero-division error handling to the divide function', ts: Date.now() - 240_000 },
  {
    kind: 'assistant',
    text: 'Let me look at the current `calculator.js` before planning the change.\n\n```js\n// src/calculator.js\nexport function divide(a, b) {\n  return a / b\n}\n```\n\nThis function divides directly, so it returns `Infinity` when `b` is 0. I\'ll add an explicit zero-division check.',
    ts: Date.now() - 210_000
  },
  { kind: 'tool', tool: { toolName: 'code_search', status: 'done', detail: '12 matches in 4 files', toolInput: { pattern: 'zero\\s+division', flags: '-n -g *.ts', cwd: 'src', maxResults: 15 } } },
  { kind: 'tool', tool: { toolName: 'read_files', status: 'done', detail: '3 files inspected', toolInput: { paths: ['src/config.ts', '.env', 'id_rsa'] }, blockedPaths: ['.env', 'id_rsa'] } },
  { kind: 'tool', tool: { toolName: 'edit_transaction', status: 'done', agentType: 'editor', detail: 'applied 1 edit: src/calculator.js\n+  if (b === 0) {\n+    throw new RangeError(\'Cannot divide by zero\')\n+  }' } },
  {
    kind: 'assistant',
    text: 'Done:\n\n- `divide` now throws a `RangeError` when the divisor is 0\n- The original calculation logic is preserved\n\n```js\nexport function divide(a, b) {\n  if (b === 0) {\n    throw new RangeError(\'Cannot divide by zero\')\n  }\n  return a / b\n}\n```',
    ts: Date.now() - 180_000
  },
  { kind: 'file-changes', files: [
    { path: 'src/calculator.js', action: 'modify' as const },
    { path: 'src/utils.js', action: 'create' as const }
  ] }
]

function flattenTree(nodes: TreeNode[], cwd: string): string[] {
  const out: string[] = []
  for (const n of nodes) {
    const rel = n.path.replace(cwd, '').replace(/^[\\/]+/, '')
    if (!rel) continue
    const display = rel.split('\\').join('/')
    if (n.type === 'file') out.push(display)
    if (n.children) out.push(...flattenTree(n.children, cwd))
  }
  return out
}

function absPath(cwd: string, rel: string): string {
  const sep = cwd.includes('\\') ? '\\' : '/'
  return `${cwd.replace(/[\\/]+$/, '')}${sep}${rel.split('/').join(sep)}`
}

function basenameOf(p: string): string {
  return p.split(/[\\/]/).pop() ?? p
}

/** Live titlebar drag state: the source tab and the current insertion point. */
type TabDragState = {
  sourceId: string
  overId: string | null
  edge: TabDropEdge
}

/** Which half of a tab the pointer is over (titlebar drag reordering). */
function tabDropEdge(e: ReactDragEvent<HTMLElement>): TabDropEdge {
  const rect = e.currentTarget.getBoundingClientRect()
  return e.clientX < rect.left + rect.width / 2 ? 'before' : 'after'
}

/**
 * Gap #14: absolute project paths pass through unchanged; relative ones (e.g.
 * file-changes rows, search results) resolve against the project folder.
 */
function resolveProjectPath(cwd: string | null, path: string): string {
  if (!cwd) return path
  if (path.startsWith('/') || path.startsWith('\\') || /^[a-zA-Z]:[\\/]/.test(path)) return path
  return absPath(cwd, path)
}

/**
 * The real path behind an attachment. `@`-mention attachments keep a
 * project-relative path (their text token dedupes by it), file-picker/drop
 * attachments carry an absolute one; comparisons always use the resolved form
 * (ADR-44) so the same file is never attached twice under two spellings.
 */
function attachmentAbsPath(att: { path: string; isRelative: boolean }, cwd: string | null): string {
  return att.isRelative && cwd ? absPath(cwd, att.path) : att.path
}

type ReadFileDataResult = {
  ok: boolean
  code?: 'too-large' | 'binary' | 'missing' | 'not-a-file'
  base64?: string
}

/**
 * `AnyBuff:readFileData` that never rejects. A rejected IPC/WS call (host down
 * mid-drop) degrades to `null`, which the callers turn into a structured skip
 * chip — ADR-44 must never fail silently with an unhandled rejection.
 */
async function readFileDataOrNull(path: string): Promise<ReadFileDataResult | null> {
  try {
    return (await window.AnyBuff.readFileData(path)) as ReadFileDataResult
  } catch (error) {
    // Never log the path (privacy; ADR-44 §3.5).
    console.warn('[anybuff-image] readFileData failed:', error)
    return null
  }
}

type PathInfoResult = { ok: boolean; isDir?: boolean; name?: string }

/** `AnyBuff:pathInfo` that never rejects (host down → null). */
async function pathInfoOrNull(path: string): Promise<PathInfoResult | null> {
  try {
    return (await window.AnyBuff.pathInfo(path)) as PathInfoResult
  } catch (error) {
    console.warn('[anybuff] pathInfo failed:', error)
    return null
  }
}

/**
 * Round 12 (Android theme follow-system): the Android WebView's
 * prefers-color-scheme is derived from the hosting Activity theme's
 * android:isLightTheme attribute — NOT from the system uiMode/night setting —
 * and with uiMode kept in android:configChanges (deliberately no Activity
 * recreation; recreating would tear down the WebView and re-race the sandbox
 * boot) the media query never live-updates when the system toggles dark mode
 * (Chromium aw_dark_mode.cc / DarkModeHelper.java; Google issuetracker
 * 170328697; react-native-webview#3013). The Kotlin shell therefore injects
 * the TRUE system theme as window.__ANYBUFF_SYSTEM_THEME__ and pushes changes
 * as 'anybuff:system-theme-change' DOM events. On desktop both helpers are
 * inert (no injected global, event never fires) and matchMedia stays the
 * single source — zero desktop behavior change (is-webview discipline).
 */

/** The shell-injected system theme, when present (Android WebView only). */
function getSystemTheme(): 'dark' | 'light' | null {
  const injected = (window as unknown as { __ANYBUFF_SYSTEM_THEME__?: unknown }).__ANYBUFF_SYSTEM_THEME__
  return injected === 'dark' || injected === 'light' ? injected : null
}

/** Subscribe to shell-pushed system theme changes (never fired on desktop). */
function onSystemThemeChange(callback: () => void): () => void {
  window.addEventListener('anybuff:system-theme-change', callback)
  return () => window.removeEventListener('anybuff:system-theme-change', callback)
}

/**
 * Android hardware back button navigation (system-back integration):
 *
 * The app is a SPA — the WebView sits on a single document for its whole
 * life, so webView.canGoBack() is always false and Android's back button
 * used to exit the app from ANY screen (Settings, a file preview, the
 * right panel…). The Kotlin shell now intercepts back via the
 * OnBackPressedDispatcher and asks THIS page what to do through the same
 * shell→renderer DOM-event channel as the system theme / storage gate:
 *
 *   probe  — the shell evaluates window.__ANYBUFF_BACK__.canPop() before
 *            deciding; the back callback stays UNCONSUMED when the page
 *            has nothing to close (system default: dismiss the keyboard,
 *            otherwise finish the activity — home exit, per plan).
 *   consume— the shell calls __ANYBUFF_BACK__.pop() in the SAME evaluation
 *            (probe + consume are atomic — no TOCTOU gap); we close the
 *            TOPMOST open overlay only. Invariant: exactly ONE boolean flips
 *            per press, so a buggy double-push can never tear down two
 *            layers at once.
 *
 * When every overlay is closed, an ANDROID-ONLY floor layer remains: a
 * conversation page absorbs the press by switching to the New Task page
 * (the same view the sidebar's New Task button opens, seeded with the
 * conversation's project — the last opened one). Only the New Task page
 * itself leaves the press unconsumed, so back there keeps the system
 * default: dismiss the keyboard, otherwise exit the app.
 *
 * The overlay list below is ordered by visual stacking (z-order). The
 * layered modals deliberately repeat (diagnostics z-index 200 layers OVER
 * the settings modal at 100; the agent wizard replaces settings but closes
 * back into it). Desktop/preview never register a handler — zero behavior
 * change outside the Android WebView (is-webview discipline).
 */
interface BackPopTarget {
  /** True when the overlay is open (a layer is pushed on the back stack). */
  open: boolean
  /** Close exactly this layer; returns true when it was open and got closed. */
  close: () => boolean
}

/** Window probe the shell's back callback evaluates (Android shell only). */
interface AnyBuffBackProbe {
  /** True when at least one overlay can absorb this back press. */
  canPop: () => boolean
  /** Close the topmost open overlay; true when a layer was consumed. */
  pop: () => boolean
}

export interface FollowupItem {
  prompt: string
  label?: string
}

/** Renderer-side alias of the strip notice shape — one definition only
 *  (utils/auto-retry-strip.ts), so the two can never drift apart. */
type RetryNotice = AutoRetryStripNotice

interface ApprovalPromptState {
  message: string
  raw?: unknown
  promptId?: string
  taskId?: string
  runId?: string
  title?: string
}

interface AskUserPromptState {
  questions: Array<Record<string, any>>
  promptId?: string
  taskId?: string
  runId?: string
  title?: string
  /** Renderer-local monotonic id: a new prompt must remount the banner. */
  seq: number
}

/** Extract next-step suggestions from the suggest_followups tool output or raw text. */
function parseFollowups(message: unknown): FollowupItem[] {
  if (!message) return []
  const out: FollowupItem[] = []

  const collectItem = (item: unknown): void => {
    if (!item) return
    if (typeof item === 'string') {
      const trimmed = item.trim()
      if (trimmed.length > 2) {
        out.push({ prompt: trimmed, label: trimmed })
      }
    } else if (typeof item === 'object') {
      const rec = item as Record<string, unknown>
      const prompt =
        typeof rec.prompt === 'string'
          ? rec.prompt.trim()
          : typeof rec.text === 'string'
            ? rec.text.trim()
            : ''
      const label =
        typeof rec.label === 'string'
          ? rec.label.trim()
          : typeof rec.title === 'string'
            ? rec.title.trim()
            : prompt
      if (prompt) {
        out.push({ prompt, label: label || prompt })
      } else if (Array.isArray(rec.followups)) {
        rec.followups.forEach(collectItem)
      } else if (Array.isArray(rec.suggestions)) {
        rec.suggestions.forEach(collectItem)
      } else if (Array.isArray(rec.items)) {
        rec.items.forEach(collectItem)
      }
    }
  }

  if (typeof message === 'object') {
    if (Array.isArray(message)) {
      message.forEach(collectItem)
    } else {
      collectItem(message)
    }
  } else if (typeof message === 'string') {
    const raw = message.trim()
    if (raw) {
      try {
        const parsed = JSON.parse(raw)
        return parseFollowups(parsed)
      } catch {
        const fnMatch =
          raw.match(/function:suggest_followups\s*(\{[\s\S]*?\})/i) ||
          raw.match(/<suggest_followups>([\s\S]*?)<\/suggest_followups>/i)
        if (fnMatch) {
          try {
            const parsed = JSON.parse(fnMatch[1])
            return parseFollowups(parsed)
          } catch {}
        }
      }

      for (const line of raw.split('\n')) {
        const m = line.match(/^\s*(?:[-*•\d.)]+\s+)?"?([^"]{4,})"?\s*$/)
        if (m && !/^\s*$/.test(m[1])) {
          const text = m[1].trim()
          if (text && !text.toLowerCase().startsWith('function:') && !text.startsWith('{')) {
            out.push({ prompt: text, label: text })
          }
        }
      }
    }
  }

  // Deduplicate by prompt
  const seen = new Set<string>()
  const deduped: FollowupItem[] = []
  for (const item of out) {
    if (!seen.has(item.prompt)) {
      seen.add(item.prompt)
      deduped.push(item)
    }
  }

  return deduped.slice(0, 6)
}

/** Derive the current execution stage from recent tool/sub-agent activity. */
function deriveStage(events: UiEvent[], running: boolean): string | null {
  if (!running) return null
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]
    const name = (e.toolName ?? e.agentType ?? '').toLowerCase()
    if (e.type === 'subagent_start' || e.type === 'tool_start' || e.type === 'tool_call') {
      if (/planner|think|plan/.test(name)) return 'Planning'
      if (/editor|write|implement|create_file/.test(name)) return 'Editing'
      if (/review|critic/.test(name)) return 'Reviewing'
      if (/bash|test|typecheck|build|lint|validate/.test(name)) return 'Validating'
      if (/search|picker|research|reader|read_|list_|query/.test(name)) return 'Researching'
    }
  }
  return 'Working'
}

export type ColorTheme = 'default' | 'black' | 'vermillion' | 'amber' | 'teal'

/** #18 OS 深淺色自動跟隨：'system' follows the OS; 'dark'/'light' pin it. */
export type ThemeMode = 'system' | 'dark' | 'light'

export default function App() {
  // Browser preview mode (no Electron preload and no WS host): the UI renders
  // with mock data. Deliberately evaluated INSIDE the component — a module-level
  // check would freeze before main.tsx assigns window.AnyBuff (ES import
  // hoisting evaluates App.tsx first), which sent the Android WebView into demo
  // mode (fake calculator.js attach, mocked state) even though a WS host existed.
  const [isPreview] = useState(() => typeof window.AnyBuff === 'undefined')
  // Gap #14 platform flags for file-row interactions: Electron uses right-click;
  // the Android WebView (native bridge injected) and any coarse-pointer device
  // use long-press; the browser demo has neither a host nor real shell actions.
  const isAndroidShell =
    !isPreview &&
    typeof (window as unknown as { __ANYBUFF_NATIVE__?: unknown }).__ANYBUFF_NATIVE__ === 'object'
  const longPressEnabled =
    isAndroidShell ||
    (typeof window.matchMedia !== 'undefined' && window.matchMedia('(pointer: coarse)').matches)
  // #18 OS 深淺色自動跟隨：'system' resolves live through matchMedia; legacy
  // 'AnyBuff-theme' values ('dark'/'light') migrate to the pinned modes.
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => {
    const saved = localStorage.getItem('AnyBuff-theme-mode')
    if (saved === 'system' || saved === 'dark' || saved === 'light') return saved
    const legacy = localStorage.getItem('AnyBuff-theme')
    return legacy === 'light' ? 'light' : legacy === 'dark' ? 'dark' : 'system'
  })
  /** Resolved dark/light actually applied to the DOM. */
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    const saved = localStorage.getItem('AnyBuff-theme-mode')
    const mode = saved === 'dark' || saved === 'light' ? saved : 'system'
    if (mode !== 'system') return mode
    // Round 12: prefer the shell-injected system theme (Android WebView —
    // its media query is pinned to the Activity theme, not the system uiMode);
    // matchMedia remains the source on desktop/preview.
    const injected = getSystemTheme()
    if (injected) return injected
    return typeof window.matchMedia !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  })
  const [colorTheme, setColorTheme] = useState<ColorTheme>(() => {
    const saved = localStorage.getItem('AnyBuff-color-theme') as ColorTheme | null
    if (saved === ('grey' as unknown)) return 'default'
    return saved || 'default'
  })
  /**
   * Gentle notification sounds on run finish / interrupt / user-input pause
   * (renderer-local; persisted under the 'AnyBuff-*' localStorage keys).
   */
  const [notificationSound, setNotificationSound] = useState<boolean>(() => isNotificationSoundEnabled())
  const [cwd, setCwd] = useState<string | null>(null)
  /**
   * Remembered default project for tabs opened while no tab is active (the
   * zero-tab home): titlebar `+`, Ctrl/Cmd+T and the sidebar's New Task must
   * still know which project a fresh draft belongs to. `cwd` stays a single
   * meaning — the ACTIVE tab's project, null on the home screen — so entering
   * the home never writes `null` back to the host's last-opened cwd.
   */
  const [lastProjectPath, setLastProjectPath] = useState<string | null>(null)
  const [projectName, setProjectName] = useState('')
  const [branch, setBranch] = useState('')
  const [hasProvider, setHasProvider] = useState(false)
  /** Per-task run state. A Set (not a single id) so a background run cannot
   *  be cleared by another run's terminal event. */
  const [runningTaskIds, setRunningTaskIds] = useState<ReadonlySet<string>>(() => new Set())
  const running = runningTaskIds.size > 0
  const [stoppingTaskIds, setStoppingTaskIds] = useState<ReadonlySet<string>>(() => new Set())
  const [runStartedAtByTask, setRunStartedAtByTask] = useState<Record<string, number>>({})
  // M-C3 keep-screen-on: one sink for EVERY run lifecycle transition (optimistic
  // submit, run_status events, resume, stop, engine-state reload) — the shell
  // keeps the screen awake only while a run is actually in flight. No-ops on
  // desktop (no __ANYBUFF_NATIVE__ bridge method).
  useEffect(() => {
    const setRunActive = (
      window as unknown as { __ANYBUFF_NATIVE__?: { setRunActive?: (active: boolean) => void } }
    ).__ANYBUFF_NATIVE__?.setRunActive
    if (setRunActive) setRunActive(running)
  }, [running])
  /** #2 執行中訊息佇列：messages parked while a run is in flight. */
  const [queuedMessages, setQueuedMessages] = useState<QueuedMessage[]>([])
  /** Extra drain tick after a blocked/failed queued dispatch. */
  const [queueRetryTick, setQueueRetryTick] = useState(0)
  /** ADR-30 pause is per conversation: one tab's Stop must not hold every
   *  other tab's queue. Keys come from queueTargetKey(). */
  const [queuePausedKeys, setQueuePausedKeys] = useState<ReadonlySet<string>>(() => new Set())
  const [prompt, setPrompt] = useState('')
  const [chatItems, setChatItems] = useState<ChatItem[]>([])
  // Conversation navigation + mini map (OmniChat parity): renderer-local
  // preference beside the theme keys; the panel reveals on scroll gestures.
  const [chatNavButtons, setChatNavButtons] = useState<boolean>(
    () => localStorage.getItem('AnyBuff-chat-nav') !== '0'
  )
  /** Imperative reveal handle — wheel events must not re-render the timeline. */
  const chatNavRef = useRef<ChatNavHandle | null>(null)
  const [miniMapOpen, setMiniMapOpen] = useState(false)
  /** chatItems index of the question the last prev/next jump landed on. */
  const navAnchorUserRef = useRef<number | null>(null)
  /** Programmatic nav scrolls fire onScroll too — give them an anchor grace window. */
  const navScrollUntilRef = useRef(0)
  const [events, setEvents] = useState<UiEvent[]>([])
  /** Monotonic signal for the right-panel file views (Files tree + Changes
   *  list): bumped whenever the working tree may have changed (agent tool
   *  results, run terminal state, revert, `!command`, host reconnect). */
  const [fileStateVersion, setFileStateVersion] = useState(0)
  /** Gap #14 重新定案：檔案點擊預覽改為浮動視窗（取代右欄內嵌 <pre>）。 */
  const [previewFile, setPreviewFile] = useState<{ path: string; name: string } | null>(null)
  /** Gap #14：檔案列右鍵 / 長按的動作選單（Open folder / Open externally / Download）。 */
  const [fileMenu, setFileMenu] = useState<{ path: string; name: string; x: number; y: number; longPress: boolean } | null>(null)
  /** 對話區右鍵的通用編輯選單（Select All / Copy [+ Cut/Paste in the composer]）。
   *  `msgIndex` scopes Select All to the right-clicked message; `editable`
   *  marks a right-click inside the composer (the only place Cut/Paste apply). */
  const [editMenu, setEditMenu] = useState<{ x: number; y: number; editable: boolean; msgIndex: number | null } | null>(null)
  /** The editable element (and selection) the edit menu was opened on. Clicking
   *  a menu button must not steal focus from it, or copy/cut/paste act on the
   *  button instead of the composer. */
  const editMenuTargetRef = useRef<HTMLElement | null>(null)
  const editMenuSelectionRef = useRef<{ start: number; end: number } | null>(null)
  const editMenuRangeRef = useRef<Range | null>(null)

  const [settings, setSettings] = useState<UiSettings>({ providers: [], activeModel: '', reasoningEffort: 'default', approvalMode: 'balanced' })
  /** Seed for the next draft tab; mirrors the active tab's effective selection. */
  const newTabSelectionRef = useRef<TabSelection>(DEFAULT_TAB_SELECTION)
  const [projects, setProjects] = useState<ProjectRecord[]>([])
  /**
   * Project a new draft tab belongs to when `cwd` is null (zero-tab home): the
   * remembered one while the host still lists it, else the first listed
   * project. Membership is validated because every path that SETS
   * `lastProjectPath` only ever ADDS projects (touchProject upserts) — a
   * folder that vanished outside `onRemoveProject` (disk deletion, host cwd
   * self-heal pruning) would otherwise be reopened by `+`/Ctrl+T and
   * re-persisted via `saveCwd` as a dead draft tab.
   */
  const defaultProjectPath =
    lastProjectPath && projects.some((p) => p.path === lastProjectPath)
      ? lastProjectPath
      : projects[0]?.path ?? null
  const [skills, setSkills] = useState<SkillInfo[]>([])
  const [fileCandidates, setFileCandidates] = useState<string[]>([])

  // Narrow screens (phones) start with the sidebar collapsed; toggling it
  // open pushes the main content (flex layout) rather than overlaying it.
  const [leftOpen, setLeftOpen] = useState(
    () =>
      typeof window.matchMedia !== 'undefined' && window.matchMedia('(max-width: 640px)').matches
        ? false
        : true
  )
  const [rightOpen, setRightOpen] = useState(false)
  const [rightTab, setRightTab] = useState<RightTab>('files')

  const toggleLeft = useCallback(() => {
    setLeftOpen((v) => {
      const next = !v
      if (next && typeof window.matchMedia !== 'undefined' && window.matchMedia('(max-width: 640px)').matches) {
        setRightOpen(false)
      }
      return next
    })
  }, [])

  const toggleRight = useCallback(() => {
    setRightOpen((v) => {
      const next = !v
      if (next && typeof window.matchMedia !== 'undefined' && window.matchMedia('(max-width: 640px)').matches) {
        setLeftOpen(false)
      }
      return next
    })
  }, [])

  const [showSettings, setShowSettings] = useState(false)
  /** #15：/diagnostics 診斷面板（獨立 Modal，不污染對話串）。 */
  const [showDiagnostics, setShowDiagnostics] = useState(false)
  const [settingsTab, setSettingsTab] = useState<'general' | 'providers' | 'theme' | 'routing' | 'agents' | 'search'>('general')
  const [showAgentWizard, setShowAgentWizard] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  /** The local engine host (proot/Node) died: WS closed, every call fails fast. */
  const [hostDown, setHostDown] = useState(false)

  const [attachments, setAttachments] = useState<Attachment[]>([])
  const [tokenUsage, setTokenUsage] = useState<{ used: number; max: number } | null>(null)
  // #17 保險絲: per-run step cap (0 = SDK default) + cost mode — persisted via settings.
  const [maxAgentSteps, setMaxAgentSteps] = useState(0)
  const [costMode, setCostMode] = useState<'normal' | 'max' | 'lite'>('normal')
  const [titleBackfill, setTitleBackfill] = useState<{
    running: boolean
    total: number
    done: number
    generated: number
    kept: number
    failed: number
  } | null>(null)
  // #20/ADR-23 agents offered by the @-mention menu — the current MODE root's
  // spawnable agents (.agents/ locals included). Picking one only inserts
  // `@id ` into the draft; the root never changes (upstream semantics).
  const [agentMentions, setAgentMentions] = useState<AgentMentionInfo[]>([])
  /** #9 bash results accumulated since the last prompt send (become context). */
  const pendingBashRef = useRef<BashCommandResult[]>([])

  const [searchOpen, setSearchOpen] = useState(false)
  // #5 第二批：/review scope picker 與 /interview 模式狀態
  const [reviewScopeOpen, setReviewScopeOpen] = useState(false)
  /** Manual /compact: the confirmation modal owns the send, not the composer. */
  const [compactConfirmOpen, setCompactConfirmOpen] = useState(false)
  const [exportRequest, setExportRequest] = useState<{ project: ProjectRecord; task: TaskRecord } | null>(null)
  /** Sidebar Move: pending conversation + its target-project picker. */
  const [moveRequest, setMoveRequest] = useState<{ project: ProjectRecord; task: TaskRecord } | null>(null)
  const [interviewArmed, setInterviewArmed] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [followupsByTask, setFollowupsByTask] = useState<Record<string, FollowupItem[]>>({})
  const [projectMenuOpen, setProjectMenuOpen] = useState(false)
  const [historyTask, setHistoryTask] = useState<{ id: string; title: string } | null>(null)
  const [historyResults, setHistoryResults] = useState<SearchResult[]>([])
  const [pendingJump, setPendingJump] = useState<{ taskId?: string; index: number } | null>(null)
  const [pendingRevert, setPendingRevert] = useState<{ files: string[]; lastUserIdx: number; lastUserText: string } | null>(null)
  const [focusSignal, setFocusSignal] = useState(0)
  /** Set when the last run failed (stopped, API error, timeout) but its state was preserved. */
  const [resumeInfo, setResumeInfo] = useState<{ prompt: string; reason?: string; errorMessage?: string } | null>(null)
  /** Per-task live auto-retry countdown (network/timeout/rate-limit). */
  const [retryNoticeByTask, setRetryNoticeByTask] = useState<Record<string, RetryNotice>>({})
  /** Ticking clock so the retry strip + the #22 elapsed timer stay live. */
  const [nowTick, setNowTick] = useState(() => Date.now())

  const [approvalRequest, setApprovalRequest] = useState<ApprovalPromptState | null>(null)
  // ask_user override: questions awaiting user answers (rendered as a banner)
  const [pendingAskUser, setPendingAskUser] = useState<AskUserPromptState | null>(null)
  /** Monotonic per-prompt key so a new ask_user round never reuses old answers. */
  const askPromptSeqRef = useRef(0)
  const [askSelections, setAskSelections] = useState<Record<number, string[]>>({})
  const [askOther, setAskOther] = useState<Record<number, string>>({})
  const [todosByTask, setTodosByTask] = useState<Record<string, TodoTodo[]>>({})
  const [todoPanelCollapsed, setTodoPanelCollapsed] = useState(false)
  const [isMaximized, setIsMaximized] = useState(false)
  /** Background completions: taskId → done/error until its tab is viewed. */
  const [attentionByTask, setAttentionByTask] = useState<Record<string, 'done' | 'error'>>({})
  /** Close-running-tab confirmation (Ctrl+W / close button). */
  const [closeRunningTab, setCloseRunningTab] = useState<{ tabId: string; title: string } | null>(null)
  /** Reactive mirror of currentTaskRef — which conversation is displayed. */
  const [activeViewTaskId, setActiveViewTaskId] = useState<string | null>(null)
  /** The viewed task's live retry countdown (background retries stay parked). */
  const activeRetryNotice = activeViewTaskId ? retryNoticeByTask[activeViewTaskId] ?? null : null
  /** Titlebar tabs: open conversations / unsent drafts (renderer-scoped). */
  const [workspaceTabs, setWorkspaceTabs] = useState<WorkspaceTab[]>([])
  const [activeTabId, setActiveTabId] = useState<string | null>(null)
  // The composer controls are per-tab. Derive the visible values from the
  // active tab; only a tab without a stored selection falls back to the
  // global defaults from Settings.
  const activeWorkspaceTab = workspaceTabs.find((tab) => tab.id === activeTabId) ?? null
  // Queue identity follows the selected TAB, not the async-loaded view: a task
  // switch must hide the previous tab's queue immediately.
  const activeTabTaskId = activeWorkspaceTab ? activeWorkspaceTab.taskId : activeViewTaskId
  const activeQueueTaskId = activeTabTaskId
  const activeQueueCwd = activeWorkspaceTab ? activeWorkspaceTab.projectPath : cwd
  // Interactive prompts are task-scoped like the queue: a background run's
  // ask_user questions may only render in the tab that owns the conversation.
  const openTaskIds = useMemo(
    () => workspaceTabs.map((tab) => tab.taskId).filter((id): id is string => Boolean(id)),
    [workspaceTabs]
  )
  const visibleAskUser =
    pendingAskUser && promptVisibleInActiveTab(pendingAskUser, activeTabTaskId, openTaskIds)
      ? pendingAskUser
      : null
  // Approval prompts are emitted by background runs too; they follow the same
  // owning-tab rule as ask_user instead of appearing in every tab.
  const visibleApprovalRequest =
    approvalRequest && promptVisibleInActiveTab(approvalRequest, activeTabTaskId, openTaskIds)
      ? approvalRequest
      : null
  /** The tab that currently needs user input (titlebar badge). */
  const inputNeededTaskId = pendingAskUser?.taskId ?? approvalRequest?.taskId ?? null
  // ADR-43: image-generation models can never be the main model. The global
  // default and every tab fallback resolve to a chat model instead.
  const defaultMainModel = resolveDefaultMainModel(settings.providers, settings.activeModel)
  const fallbackSelection: TabSelection = {
    mode: 'default',
    model: defaultMainModel,
    reasoningEffort: settings.reasoningEffort,
  }
  const activeTabSelection = resolveTabSelection(activeWorkspaceTab?.selection, fallbackSelection)
  const availableModels = new Set(mainModelValues(settings.providers))
  // The empty-set escape hatch only preserves a persisted tab preference when
  // no provider models are configured at all; when only image models exist a
  // stale image route must not slip back in as the main model.
  const hasConfiguredModels = settings.providers.some((provider) => provider.models.length > 0)
  const activeModel =
    activeTabSelection.model &&
    (availableModels.has(activeTabSelection.model) ||
      (!hasConfiguredModels && availableModels.size === 0))
      ? activeTabSelection.model
      : defaultMainModel
  const activeReasoningOptions = getReasoningOptionsForModel(
    activeModel,
    settings.reasoningLadders ?? {}
  )
  const reasoningEffort = activeReasoningOptions.includes(activeTabSelection.reasoningEffort)
    ? activeTabSelection.reasoningEffort
    : 'default'
  const agentMode: AgentMode = activeTabSelection.mode
  // A new tab inherits the current tab's effective values, then owns them.
  newTabSelectionRef.current = { mode: agentMode, model: activeModel, reasoningEffort }
  /** Live titlebar drag-reorder state: source tab + current insertion point. */
  const [tabDrag, setTabDrag] = useState<TabDragState | null>(null)
  /** Per-task cost in CREDITS (finish.totalCost is cents), keyed by taskId. */
  const [taskCosts, setTaskCosts] = useState<TaskCostMap>({})

  /** View state: which conversation is displayed (also the event-routing key). */
  const currentTaskRef = useRef<string | null>(null)
  /** Monotonic token for async view loads; a stale snapshot must never win. */
  const viewLoadSeqRef = useRef(0)
  /** Keep the ref and its reactive mirror in sync at every view switch. */
  const setViewTask = useCallback((id: string | null) => {
    currentTaskRef.current = id
    setActiveViewTaskId(id)
  }, [])
  // Refs mirror tab/project state so stable callbacks (run events, tab switches)
  // never act on a stale snapshot between renders.
  const workspaceTabsRef = useRef(workspaceTabs)
  workspaceTabsRef.current = workspaceTabs
  const activeTabIdRef = useRef(activeTabId)
  activeTabIdRef.current = activeTabId
  const runningTaskIdsRef = useRef(runningTaskIds)
  runningTaskIdsRef.current = runningTaskIds
  const projectsRef = useRef(projects)
  projectsRef.current = projects
  // Mirror for stable callbacks: the fork anchor text must be read at click
  // time without making `forkFromMessage` depend on (and re-create for) every
  // streaming delta.
  const chatItemsRef = useRef(chatItems)
  chatItemsRef.current = chatItems
  const cwdRef = useRef(cwd)
  cwdRef.current = cwd
  const lastProjectPathRef = useRef<string | null>(lastProjectPath)
  lastProjectPathRef.current = lastProjectPath
  const queuedMessagesRef = useRef(queuedMessages)
  queuedMessagesRef.current = queuedMessages
  /** Terminal notifications already played/toasted (runId + status). */
  const notifiedTerminalRef = useRef<Set<string>>(new Set())
  /** Legacy-host project-busy fallback; not used by the current host. */
  const blockedQueueCwdsRef = useRef<Set<string>>(new Set())
  /** Task-scoped retry backoff after a failed queue dispatch. */
  const blockedQueueTaskIdsRef = useRef<Set<string>>(new Set())
  /** Guards the async drain loop from double-dispatching one task/draft tab. */
  const dispatchingTaskIdsRef = useRef<Set<string>>(new Set())
  const dispatchingTabIdsRef = useRef<Set<string>>(new Set())
  /** Queue-items currently being steered; blocks double-click duplicate sends. */
  const queueSendingNowRef = useRef<Set<string>>(new Set())
  /** Last run token per task: an older run's finally must not clear a newer run. */
  const runTokenByTaskRef = useRef<Record<string, number>>({})
  const nextRunTokenRef = useRef(0)
  /** Task → current runId (or `starting:<token>` before the first event). */
  const runIdByTaskRef = useRef<Record<string, string>>({})
  /** Mirror of tabDrag for handlers that run before React commits the state. */
  const tabDragRef = useRef<TabDragState | null>(null)
  /** A press that began on the close button must not start a tab drag. */
  const tabDragBlockedRef = useRef(false)

  /**
   * #7 composer drafts are keyed per TAB on desktop (two new-chat tabs in the
   * same project must not share text) and per project on Android, where a
   * single implicit tab preserves the pre-tabs behavior. Declared up here so
   * tab close/bind cleanup can reach them.
   */
  const draftsRef = useRef<Map<string, ComposerDraft>>(new Map())
  /** Live textarea bridge for the active tab (text + caret/selection + scroll). */
  const composerRef = useRef<ComposerHandle>(null)
  /** Restored after the target draft's value has been committed to the DOM. */
  const pendingComposerRestoreRef = useRef<{ draft: ComposerDraft; focus: boolean } | null>(null)
  const [composerRestoreSignal, setComposerRestoreSignal] = useState(0)
  const promptRef = useRef(prompt)
  promptRef.current = prompt
  /** The draft key the prompt currently belongs to ('' until first mount). */
  const draftKeyRef = useRef('')
  /** Attachments / interview mode / `!command` context, keyed by the same draft key. */
  const composerSessionsRef = useRef<Map<string, ComposerSession>>(new Map())
  /** Mirrors for the draft-sync effect (which runs on every render). */
  const attachmentsRef = useRef(attachments)
  attachmentsRef.current = attachments
  /** ADR-44: monotonic key source for pasted images — `clipboard:<counter>`.
   *  Never derived from the file name: two screenshots are both `image.png`. */
  const clipboardSeqRef = useRef(0)
  const interviewArmedRef = useRef(interviewArmed)
  interviewArmedRef.current = interviewArmed

  /** Drop a closed/bound tab's composer draft (no session-long leak). */
  const discardTabDraft = useCallback((tab: WorkspaceTab) => {
    draftsRef.current.delete(`tab:${tab.id}`)
    composerSessionsRef.current.delete(`tab:${tab.id}`)
    if (tab.taskId) {
      draftsRef.current.delete(tab.taskId)
      composerSessionsRef.current.delete(tab.taskId)
    }
  }, [])

  /**
   * Whether the active tab is an untouched draft that may be replaced in place
   * (open a history conversation, retarget at another project) without losing
   * any user work.
   *
   * MUST read the LIVE composer state: `composerSessionsRef` is only written
   * when the view switches away, so attachments / `/interview` / `!command`
   * output added to the CURRENT tab would still look empty there.
   */
  const isActiveTabPristine = useCallback((): boolean => {
    if (isAndroidShell) return false
    const tab = workspaceTabsRef.current.find((t) => t.id === activeTabIdRef.current)
    if (!tab || tab.taskId !== null) return false
    // A queued message for this draft is being dispatched right now: its prompt
    // is already out of the composer / queue, and the task id is only bound
    // after the prompt bake. Never let a history click hijack that tab.
    if (dispatchingTabIdsRef.current.has(tab.id)) return false
    const liveText = composerRef.current?.snapshot()?.text ?? promptRef.current
    const textEmpty = isComposerTextEmpty(liveText)
    const sessionEmpty = isComposerSessionEmpty({
      attachments: attachmentsRef.current,
      interviewArmed: interviewArmedRef.current,
      bashResults: pendingBashRef.current,
    })
    const queueEmpty = !queuedMessagesRef.current.some(
      (m) => m.taskId == null && m.tabId === tab.id
    )
    return isPristineDraftTab(tab, { textEmpty, sessionEmpty, queueEmpty })
  }, [isAndroidShell])

  /**
   * The host record behind the active tab was deleted (e.g. a revert that could
   * not trim the last turn). Turn the tab back into a draft so it cannot point
   * at a dead task, keeping the restored message in the composer.
   */
  const demoteActiveTabToDraft = useCallback(() => {
    const tabId = activeTabIdRef.current
    if (!tabId) return
    const newKey = isAndroidShell
      ? `__new__:${cwdRef.current ?? ''}`
      : `tab:${tabId}`
    if (draftKeyRef.current && draftKeyRef.current !== newKey) {
      draftsRef.current.delete(draftKeyRef.current)
      composerSessionsRef.current.delete(draftKeyRef.current)
      draftKeyRef.current = newKey
    }
    setWorkspaceTabs((prev) =>
      prev.map((t) => (t.id === tabId ? { ...t, taskId: null, title: 'New Task' } : t))
    )
  }, [isAndroidShell])

  /**
   * Append a fresh draft tab and make it active (never touches the host).
   * The Android WebView hides the titlebar and keeps exactly one implicit tab,
   * so it replaces that tab in place instead of growing an invisible strip.
   */
  const createDraftTab = useCallback(
    (projectPath: string | null): string => {
      const selection: TabSelection = { ...newTabSelectionRef.current }
      if (isAndroidShell) {
        const nextTabs = [
          { id: MOBILE_TAB_ID, taskId: null, projectPath, title: 'New Task', selection },
        ]
        workspaceTabsRef.current = nextTabs
        setWorkspaceTabs(nextTabs)
        setActiveTabId(MOBILE_TAB_ID)
        activeTabIdRef.current = MOBILE_TAB_ID
        return MOBILE_TAB_ID
      }
      const id = makeTabId()
      // Keep the ref in lockstep: a second tab operation fired in the same
      // tick would otherwise read the pre-append list and clobber this tab.
      const nextTabs = [
        ...workspaceTabsRef.current,
        { id, taskId: null, projectPath, title: 'New Task', selection },
      ]
      workspaceTabsRef.current = nextTabs
      setWorkspaceTabs(nextTabs)
      setActiveTabId(id)
      activeTabIdRef.current = id
      return id
    },
    [isAndroidShell]
  )

  /**
   * Retarget the active DRAFT tab at another project in place — the topbar
   * project picker on a New Task page must not spawn a second tab. Returns
   * false for task tabs (their host conversation owns the project) so the
   * caller can fall back to opening a new tab.
   */
  const retargetActiveDraftTab = useCallback((projectPath: string): boolean => {
    const next = retargetDraftTab(
      workspaceTabsRef.current,
      activeTabIdRef.current,
      projectPath
    )
    if (!next) return false
    // Keep the ref in lockstep so a switch fired before the next render sees
    // the new project path.
    workspaceTabsRef.current = next
    setWorkspaceTabs(next)
    return true
  }, [])

  /**
   * Drop project-relative composer extras when a draft is retargeted in place.
   * The per-tab store must be cleared too: the draft-sync effect only re-stashes
   * sessions when the draft key changes, so a bare setAttachments would let the
   * old project's staged files / `!command` output reappear after a tab switch.
   */
  const clearActiveComposerExtras = useCallback(() => {
    const key = draftKeyRef.current
    const session = key ? composerSessionsRef.current.get(key) : undefined
    if (key && session) {
      const next = { ...session, attachments: [], bashResults: [] }
      if (isComposerSessionEmpty(next)) composerSessionsRef.current.delete(key)
      else composerSessionsRef.current.set(key, next)
    }
    pendingBashRef.current = []
    // Keep the render-assigned mirror in lockstep so a draft-sync effect that
    // lands before the next commit cannot re-stash the cleared session.
    attachmentsRef.current = []
    setAttachments([])
  }, [])

  const tabStripRef = useRef<HTMLDivElement>(null)
  /** Move keyboard focus to a tab that just became active (after close/new). */
  const focusWorkspaceTab = useCallback((tabId: string) => {
    requestAnimationFrame(() => {
      tabStripRef.current
        ?.querySelector<HTMLElement>(`[data-tab-id="${tabId}"]`)
        ?.focus()
    })
  }, [])

  /** Write the drag state to both the ref and React, so dragover never lags. */
  const updateTabDrag = useCallback((next: TabDragState | null) => {
    tabDragRef.current = next
    setTabDrag(next)
  }, [])

  /** Commit a drag move without changing which tab is active. */
  const commitTabMove = useCallback(
    (sourceId: string, targetId: string, edge: TabDropEdge) => {
      const next = moveWorkspaceTab(workspaceTabsRef.current, sourceId, targetId, edge)
      if (!next) return
      // Keep the ref in lockstep: another drop can fire before this state lands.
      workspaceTabsRef.current = next
      setWorkspaceTabs(next)
    },
    []
  )

  const onTabDragStart = useCallback(
    (e: ReactDragEvent<HTMLDivElement>, tabId: string) => {
      if (tabDragBlockedRef.current) {
        tabDragBlockedRef.current = false
        e.preventDefault()
        return
      }
      e.dataTransfer.effectAllowed = 'move'
      // A private MIME type: dropping a tab on the composer textarea or another
      // app must never paste the internal tab id as plain text.
      e.dataTransfer.setData('application/x-anybuff-tab', tabId)
      updateTabDrag({ sourceId: tabId, overId: null, edge: 'before' })
    },
    [updateTabDrag]
  )

  const onTabDragOver = useCallback(
    (e: ReactDragEvent<HTMLDivElement>, tabId: string) => {
      const drag = tabDragRef.current
      if (!drag) return
      if (drag.sourceId === tabId) {
        if (drag.overId) updateTabDrag({ ...drag, overId: null })
        return
      }
      e.preventDefault()
      e.dataTransfer.dropEffect = 'move'
      const edge = tabDropEdge(e)
      if (drag.overId === tabId && drag.edge === edge) return
      updateTabDrag({ ...drag, overId: tabId, edge })
    },
    [updateTabDrag]
  )

  const onTabDrop = useCallback(
    (e: ReactDragEvent<HTMLDivElement>, tabId: string) => {
      e.preventDefault()
      e.stopPropagation()
      const drag = tabDragRef.current
      updateTabDrag(null)
      if (!drag || drag.sourceId === tabId) return
      // Prefer the edge the indicator is showing; fall back to the pointer
      // position when the drop lands on a tab that never saw a dragover.
      const edge = drag.overId === tabId ? drag.edge : tabDropEdge(e)
      commitTabMove(drag.sourceId, tabId, edge)
    },
    [commitTabMove, updateTabDrag]
  )

  const onTabDragEnd = useCallback(() => updateTabDrag(null), [updateTabDrag])

  // Keep the active tab inside the (scrollbar-less) strip when it is created
  // or selected from the sidebar / keyboard shortcuts.
  useEffect(() => {
    if (!activeTabId) return
    const strip = tabStripRef.current
    const el = strip?.querySelector<HTMLElement>(`[data-tab-id="${activeTabId}"]`)
    if (!strip || !el) return
    const stripRect = strip.getBoundingClientRect()
    const elRect = el.getBoundingClientRect()
    if (elRect.left < stripRect.left) strip.scrollLeft -= stripRect.left - elRect.left
    else if (elRect.right > stripRect.right) strip.scrollLeft += elRect.right - stripRect.right
  }, [activeTabId, workspaceTabs.length])

  const chatScrollRef = useRef<HTMLDivElement>(null)
  const autoScrollRef = useRef(true)
  const changedFilesRef = useRef<string[]>([])
  const accumulatedFileChangesRef = useRef<FileChange[]>([])
  const settingsRef = useRef(settings)
  settingsRef.current = settings
  // Late-bound refresh for the global `task_title` event (the event effect is
  // registered before refreshProjects is declared).
  const refreshProjectsRef = useRef<() => void>(() => {})
  const titleBackfillCancelRef = useRef(false)
  // Synchronous guard: state updates are async, so a double click could
  // otherwise start two runners before `running` renders.
  const titleBackfillRunningRef = useRef(false)
  // #17: mirrors for stable callbacks without widening dep lists.
  const maxAgentStepsRef = useRef(maxAgentSteps)
  maxAgentStepsRef.current = maxAgentSteps
  const costModeRef = useRef(costMode)
  costModeRef.current = costMode
  const projectMenuRef = useRef<HTMLDivElement>(null)
  const msgRefs = useRef<(HTMLDivElement | null)[]>([])
  // Stable per-row ref: the index is read from data-index, so the callback
  // identity never changes between renders. A fresh `(el) => { msgRefs[i] = el }`
  // per render would force React to detach/reattach every row on every render
  // and defeat the memoized row components below.
  const setMsgRef = useCallback((el: HTMLDivElement | null) => {
    if (el) msgRefs.current[Number(el.dataset.index)] = el
  }, [])

  // #18 Theme mode switch: persist the user choice, resolve 'system' against
  // the OS preference, and keep following live OS changes while in system mode.
  // Round 12 (Android): the WebView's prefers-color-scheme is derived from the
  // Activity theme's android:isLightTheme attribute — NOT the system uiMode —
  // and with uiMode in android:configChanges it never live-updates (Chromium
  // aw_dark_mode.cc / DarkModeHelper.java; Google issuetracker 170328697;
  // react-native-webview#3013). The Kotlin shell therefore injects the true
  // system theme (window.__ANYBUFF_SYSTEM_THEME__) and pushes changes as
  // 'anybuff:system-theme-change' events; when the global is absent (desktop
  // Electron, browser preview) matchMedia remains the single source — zero
  // desktop behavior change.
  useEffect(() => {
    if (typeof window.matchMedia === 'undefined') return
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const apply = () => {
      setTheme((prev) => {
        // Shell-injected system theme wins when present (Android WebView).
        const native = getSystemTheme()
        const next = themeMode === 'system' ? (native ?? (mq.matches ? 'dark' : 'light')) : themeMode
        return next === prev ? prev : next
      })
    }
    apply()
    // Chrome/Chromium ≥ 84 supports addEventListener on MediaQueryList.
    mq.addEventListener?.('change', apply)
    // Android shell pushes system dark-mode toggles the WebView media query
    // cannot observe (round 12); never fired on desktop.
    const unsubSystemTheme = onSystemThemeChange(apply)
    return () => {
      mq.removeEventListener?.('change', apply)
      unsubSystemTheme()
    }
  }, [themeMode])

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    localStorage.setItem('AnyBuff-theme-mode', themeMode)
    localStorage.setItem('AnyBuff-theme', theme)
    // Forward the raw MODE (not the resolved theme): 'system' keeps the shell's
    // nativeTheme.themeSource tracking the OS setting, so Follow System works
    // live on Windows too (Android's WS shim no-ops this either way).
    if (!isPreview) window.AnyBuff.setTheme(themeMode)
  }, [theme, themeMode, isPreview])

  // Color theme switch
  useEffect(() => {
    document.documentElement.dataset.colorTheme = colorTheme
    localStorage.setItem('AnyBuff-color-theme', colorTheme)
  }, [colorTheme])

  // Conversation navigation preference (renderer-local, like the theme keys)
  useEffect(() => {
    localStorage.setItem('AnyBuff-chat-nav', chatNavButtons ? '1' : '0')
  }, [chatNavButtons])

  // Window maximize state (frameless title bar)
  useEffect(() => {
    if (isPreview) return
    void window.AnyBuff.windowIsMaximized().then(setIsMaximized)
    const unsub = window.AnyBuff.onWindowMaximizeChange(setIsMaximized)
    return unsub
  }, [isPreview])



  // Auto-dismiss notice
  useEffect(() => {
    if (notice) {
      const timer = setTimeout(() => {
        setNotice(null)
      }, 4000)
      return () => clearTimeout(timer)
    }
  }, [notice])

  // Close the project selector when clicking elsewhere
  useEffect(() => {
    if (!projectMenuOpen) return
    const onDown = (e: MouseEvent) => {
      if (projectMenuRef.current && !projectMenuRef.current.contains(e.target as Node)) {
        setProjectMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [projectMenuOpen])

  // #18: 'system' | 'dark' | 'light' — the Settings modal offers all three.
  const selectThemeMode = useCallback((mode: ThemeMode) => setThemeMode(mode), [])

  const selectNotificationSound = useCallback((on: boolean) => {
    setNotificationSound(on)
    setNotificationSoundEnabled(on)
  }, [])

  /**
   * Cold-start state load (round 12): pulled out of the mount effect so the
   * host-reconnected listener can re-run it. A getState that failed while the
   * WS socket was still CONNECTING (pre-round-12 shim fail-fast, or across a
   * mid-boot engine restart) used to strand the app on the welcome screen
   * with an empty sidebar — the only recovery was opening Settings and back
   * out (its close handler re-fetches state). Behavior is identical to the
   * old inline IIFE.
   */
  const loadInitialState = useCallback(() => {
    void (async () => {
      const state = (await window.AnyBuff.getState()) as {
        cwd: string | null
        running: boolean
        runningTaskId?: string | null
        runningTaskIds?: string[]
        settings: {
          providers: UiSettings['providers']
          activeModel: string
          reasoningEffort: string
          approvalMode: string
          hasProvider: boolean
          projects: ProjectRecord[]
          maxAgentSteps?: number
          costMode?: 'normal' | 'max' | 'lite'
          reasoningLadders?: Record<string, string[]>
        }
      }
      setCwd(state.cwd)
      if (state.cwd) {
        setLastProjectPath(state.cwd)
        lastProjectPathRef.current = state.cwd
      }
      const runningIds = Array.isArray(state.runningTaskIds)
        ? state.runningTaskIds
        : state.runningTaskId
          ? [state.runningTaskId]
          : []
      setRunningTaskIds(new Set(runningIds))
      // #22：重新載入時若 run 仍在進行，以載入時間為近似起點。
      setRunStartedAtByTask(
        runningIds.length > 0
          ? Object.fromEntries(runningIds.map((id) => [id, Date.now()]))
          : {}
      )
      setHasProvider(state.settings.hasProvider)
      setSettings({
        providers: state.settings.providers,
        activeModel: state.settings.activeModel,
        reasoningEffort: state.settings.reasoningEffort,
        approvalMode: state.settings.approvalMode,
        reasoningLadders: state.settings.reasoningLadders ?? {}
      })
      setProjects(state.settings.projects ?? [])
      // #17 restore persisted run guardrails
      setMaxAgentSteps(typeof state.settings.maxAgentSteps === 'number' ? state.settings.maxAgentSteps : 0)
      setCostMode(state.settings.costMode ?? 'normal')
    })()
  }, [])

  // Initial state
  useEffect(() => {
    if (isPreview) {
      setCwd('~/demo-project')
      setLastProjectPath('~/demo-project')
      lastProjectPathRef.current = '~/demo-project'
      setHasProvider(true)
      setSettings(PREVIEW_SETTINGS)
      setProjects([
        {
          path: '~/demo-project',
          name: 'demo-project',
          tasks: [
            {
              id: 't1',
              prompt: 'Add zero-division error handling to the divide function',
              createdAt: Date.now() - 3600_000,
              messages: [
                { kind: 'user', text: 'Add zero-division error handling to the divide function' },
                {
                  kind: 'assistant',
                  text: 'Done — `divide` now throws a `RangeError` when the divisor is 0, and the original calculation logic is preserved.'
                }
              ]
            }
          ]
        }
      ])
      setSkills(PREVIEW_SKILLS)
      setChatItems(PREVIEW_ITEMS)
      setEvents([
        { type: 'subagent_start', agentType: 'file-picker' },
        { type: 'tool_start', toolName: 'read_files' },
        { type: 'tool_result', toolName: 'read_files', status: 'done' },
        {
          type: 'tool_call',
          toolName: 'query_index',
          queryInput: { query: 'zero division error handling', mode: 'search', limit: 5 }
        },
        {
          type: 'tool_result',
          toolName: 'query_index',
          status: 'done',
          queryIndex: {
            kind: 'query_index_result',
            results: [
              {
                path: 'src/calculator.js',
                score: 8.4,
                matchedOn: ['symbol', 'path'],
                symbols: ['divide', 'multiply'],
                matchedSnippets: ['export function divide(a, b)']
              },
              {
                path: 'README.md',
                score: 2.1,
                matchedOn: ['concept'],
                relatedFiles: [{ path: 'src/calculator.js', score: 1.2, reason: 'references calculator module' }]
              }
            ],
            totalIndexed: 4,
            indexAge: 42_000,
            status: { state: 'ready', ready: true, semantic: 'disabled', totalIndexed: 4, indexAge: 42_000 }
          },
          message: 'Found 2 indexed file results.'
        },
        { type: 'tool_start', toolName: 'edit_transaction' },
        { type: 'tool_result', toolName: 'edit_transaction', status: 'done', message: 'applied 1 edit: src/calculator.js\n+  if (b === 0) {\n+    throw new RangeError(\'Cannot divide by zero\')\n+  }' },
        { type: 'finish' }
      ])
      return
    }
    loadInitialState()
  }, [isPreview, loadInitialState])

  // The tab strip starts with one draft for the restored (or freshly picked)
  // project — the "open and type" zero-click path. Runs at most once: after
  // the last tab is closed the app stays on the zero-tab home (see
  // `enterZeroTabHome`) instead of growing this bootstrap draft back.
  const tabsBootstrappedRef = useRef(false)
  useEffect(() => {
    if (tabsBootstrappedRef.current || !cwd) return
    tabsBootstrappedRef.current = true
    if (workspaceTabsRef.current.length === 0) createDraftTab(cwd)
  }, [cwd, createDraftTab])

  // Project name, git branch, @-file candidates, skills
  useEffect(() => {
    if (!cwd) {
      // Zero-tab home (or no projects yet): the topbar must not keep the
      // previous project's name / branch / completions.
      setProjectName('')
      setBranch('')
      setFileCandidates([])
      setSkills([])
      return
    }
    if (isPreview) {
      setProjectName('demo-project')
      setBranch('main')
      setFileCandidates(['src/calculator.js', 'src/index.js', 'README.md', 'package.json'])
      return
    }
    // Late replies from a project the user already left must not relabel the
    // new one (fast tab/project switching).
    let current = true
    void window.AnyBuff.projectName(cwd).then((v) => {
      if (current) setProjectName(v)
    })
    void window.AnyBuff.gitBranch(cwd).then((v) => {
      if (current) setBranch(v)
    })
    void window.AnyBuff.listFiles(cwd).then((t) => {
      if (current) setFileCandidates(flattenTree(t as TreeNode[], cwd))
    })
    void window.AnyBuff.listSkills(cwd).then((s) => {
      if (current) setSkills(s as SkillInfo[])
    })
    return () => {
      current = false
    }
  }, [cwd, isPreview])

  // #20/ADR-23 @-mention menu — the current MODE root's spawnable agents,
  // resolved host-side from the run's own merged agent definitions so the
  // menu can never offer an agent the root cannot spawn (upstream
  // loadLocalAgents(agentMode) semantics; .agents/ locals override bundled
  // ids with the same name). Re-resolves whenever the folder OR the mode
  // changes — Chat/Build/Plan roots have different spawnable sets.
  useEffect(() => {
    if (!cwd) {
      setAgentMentions([])
      return
    }
    if (isPreview) {
      setAgentMentions([
        { id: 'researcher-web', displayName: 'Web Researcher' },
        { id: 'researcher-docs', displayName: 'Docs Researcher' },
        { id: 'thinker', displayName: 'Thinker' }
      ])
      return
    }
    void window.AnyBuff
      .listMentionAgents(cwd, agentMode)
      // Guard the envelope: a failed dispatch / WS timeout resolves
      // { ok: false, error } (truthy) — without the Array.isArray check the
      // composer's agentMentions.filter would crash on a non-array.
      .then((res) => setAgentMentions(Array.isArray(res) ? (res as AgentMentionInfo[]) : []))
      .catch(() => setAgentMentions([]))
  }, [cwd, agentMode, isPreview])

  // Auto-scroll to bottom — paused while the user has scrolled up to read
  // history; scrolling back near the bottom resumes following the stream.
  useEffect(() => {
    if (!autoScrollRef.current) return
    chatScrollRef.current?.scrollTo({ top: chatScrollRef.current.scrollHeight })
  }, [chatItems])

  // The WS shim dispatches this when the engine socket closes (host process
  // died / was killed). Surface a restart overlay — otherwise the UI silently
  // freezes: every request times out and no events ever arrive again.
  useEffect(() => {
    if (isPreview) return
    const onDown = (): void => setHostDown(true)
    window.addEventListener('anybuff:host-disconnected', onDown)
    return () => window.removeEventListener('anybuff:host-disconnected', onDown)
  }, [isPreview])

  // Android: a folder picked in SAF while this page was being (re)created — the
  // requesting page died with the old WebView, so the shell stages the guest
  // path and pushes it here once the page can run JS. Applied via
  // applyOpenedFolder (declared below with the other handlers).
  // The pull below uses cwdRef (declared with the tab refs above) so it does
  // not re-fire on every cwd change mid-pick.

  /** Apply a host/task selection to the tab that owns it, without touching other tabs. */
  const updateTabSelectionForTask = useCallback(
    (taskId: string, selection: PartialTabSelection) => {
      const tabs = workspaceTabsRef.current
      const tab = tabs.find((item) => item.taskId === taskId)
      if (!tab) return
      const fallback: TabSelection = {
        mode: 'default',
        model: resolveDefaultMainModel(
          settingsRef.current.providers,
          settingsRef.current.activeModel
        ),
        reasoningEffort: settingsRef.current.reasoningEffort,
      }
      const current = resolveTabSelection(tab.selection, fallback)
      const next = mergeTabSelection(current, fallback, selection)
      if (sameTabSelection(current, next)) return
      const nextTabs = tabs.map((item) =>
        item.id === tab.id ? { ...item, selection: next } : item
      )
      workspaceTabsRef.current = nextTabs
      setWorkspaceTabs(nextTabs)
      if (tab.id === activeTabIdRef.current) newTabSelectionRef.current = next
    },
    []
  )

  /**
   * First prompt of a draft: turn a tab into a task tab. Existing task tabs
   * keep their title (a conversation is named by its first prompt). `tabId`
   * is explicit so a background queue dispatch can bind its own tab, while
   * the composer draft bucket is only moved when that tab is the visible one.
   */
  const bindTabToTask = useCallback(
    (tabId: string, taskId: string, title?: string, projectPath?: string | null) => {
      if (activeTabIdRef.current === tabId) {
        // The draft bucket `tab:<id>` (or the Android project bucket) ends
        // here: drop it before the key flips to the task id so its text
        // cannot leak back into a later new-chat tab.
        if (draftKeyRef.current === `tab:${tabId}` || draftKeyRef.current.startsWith('__new__:')) {
          draftsRef.current.delete(draftKeyRef.current)
          composerSessionsRef.current.delete(draftKeyRef.current)
          draftKeyRef.current = taskId
        }
      }
      // Messages queued while this tab was still a draft now belong to the
      // task that just started; otherwise they would wait for a draft that no
      // longer exists and never dispatch.
      setQueuedMessages((prev) =>
        prev.map((m) => (m.taskId == null && m.tabId === tabId ? { ...m, taskId } : m))
      )
      setWorkspaceTabs((prev) =>
        prev.map((tab) =>
          tab.id === tabId
            ? {
                ...tab,
                taskId: tab.taskId ?? taskId,
                projectPath: projectPath ?? cwdRef.current ?? tab.projectPath,
                title: tab.taskId ? tab.title : tabTitleFromPrompt(title, tab.title)
              }
            : tab
        )
      )
    },
    []
  )
  const bindActiveTabToTask = useCallback(
    (taskId: string, title?: string) => {
      const tabId = activeTabIdRef.current
      if (tabId) bindTabToTask(tabId, taskId, title)
    },
    [bindTabToTask]
  )
  useEffect(() => {
    if (isPreview) return
    const nativeTakeStagedFolder = (
      window as unknown as { __ANYBUFF_NATIVE__?: { takeStagedFolder?: () => Promise<string | null> } }
    ).__ANYBUFF_NATIVE__?.takeStagedFolder
    const onFolderPending = (ev: Event): void => {
      const path = (ev as CustomEvent<string>).detail
      if (typeof path !== 'string' || !path) return
      // The shell stages EVERY successful SAF copy and may flush it after the
      // live pickFolder() reply already applied the same path (dual delivery
      // by design — the staged copy is the self-healing fallback when the live
      // reply is lost). Deduplicate here: re-applying the folder we are
      // already in would reset the view and wipe an in-progress conversation.
      if (path === cwd) return
      applyOpenedFolderRef.current(path)
      // Mirror selectFolder's persistence so a later reload restores the project.
      void window.AnyBuff.saveCwd?.(path)
      void window.AnyBuff.touchProject?.(path)
      void window.AnyBuff.listProjects().then((p) => setProjects(p as ProjectRecord[]))
    }
    window.addEventListener('anybuff:folder-pending', onFolderPending)
    // PULL the staged pick once this page is ready to apply it. The shell's
    // PUSH (flushPendingFolder, from onPageFinished) can fire before the
    // freshly (re)created page's React app has mounted this listener —
    // onPageFinished races module evaluation — so a reload could silently
    // lose a pick. Pulling closes that hole; the shell delivers single-shot
    // (only the pull clears its holder) and the cwd dedupe above makes a
    // push+pull double delivery harmless.
    if (nativeTakeStagedFolder) {
      void nativeTakeStagedFolder().then((path) => {
        if (typeof path === 'string' && path && path !== cwdRef.current) onFolderPending(
          new CustomEvent('anybuff:folder-pending', { detail: path })
        )
      })
    }
    return () => window.removeEventListener('anybuff:folder-pending', onFolderPending)
  }, [isPreview, cwd])

  // Android shell pushes folder-import progress as DOM events during the SAF
  // copy (a large project can take minutes over DocumentsProvider IPC).
  // Surface it as a notice so silence never reads as "the pick did nothing".
  // §4.6 adds the 'direct' phase (AFA bind, no copy) — the notice states the
  // semantic differences up front instead of after the first surprising
  // failure (plan item 5: 語意差異明示，避免安靜損壞的感知落差).
  useEffect(() => {
    if (isPreview) return
    /**
     * §4.6 D4: explain a copy fallback. The shell reports WHY direct access
     * was unavailable (directSkip) so an imported-into-sandbox project never
     * silently contradicts the user's expectation of editing the original.
     */
    const skipNotice = (skip: string | undefined): string | null => {
      if (!skip) return null
      if (skip === 'paused') {
        return 'Copied into the app sandbox — in-place access is paused. Resume it in Settings → Engine → Direct Folder Access to edit folders in place again.'
      }
      if (skip === 'afa-off') {
        return 'Copied into the app sandbox — All-Files-Access is off. Enable it in Settings → Engine → Direct Folder Access, then re-pick this folder to edit it in place.'
      }
      return 'Copied into the app sandbox — this location cannot be opened directly, so agent edits apply to the copy only.'
    }
    const onProgress = (ev: Event): void => {
      const d = (
        ev as CustomEvent<{ phase?: string; copied?: number; error?: string; directSkip?: string }>
      ).detail
      if (!d || typeof d !== 'object') return
      if (d.phase === 'copying') {
        logPickOutcome('copy')
        setNotice(`Importing project folder… ${d.copied ?? 0} files copied`)
      } else if (d.phase === 'done') setNotice(skipNotice(d.directSkip))
      else if (d.phase === 'direct') {
        logPickOutcome('direct')
        setNotice(
          'Project opened via direct bind (no copy). Files live at their original location — in-place builds may hit noexec/symlink limits; failures are counted for the trial.'
        )
      } else if (d.phase === 'error' && d.error) setNotice(`Folder import failed: ${d.error}`)
    }
    window.addEventListener('anybuff:folder-progress', onProgress)
    return () => window.removeEventListener('anybuff:folder-progress', onProgress)
  }, [isPreview])

  // §4.6 direct-bind trial counters: pattern-match tool RESULT text for the
  // failure modes the trial measures (EPERM exec / symlink / read-only) and
  // push them into the on-device engine log via the native bridge. Desktop
  // and preview are untouched (no __ANYBUFF_NATIVE__ → logEvent no-ops).
  useEffect(() => {
    if (isPreview || !isAndroidShell) return
    const onResult = (event: UiEvent): void => {
      if (event.type !== 'tool_result') return
      const text = event.message ?? event.raw
      if (typeof text === 'string' && text) recordToolOutputForTrial(text)
    }
    const unsubscribe = window.AnyBuff.onEvent(onResult)
    return () => {
      unsubscribe()
    }
  }, [isPreview, isAndroidShell])

  // Mobile/WebView only: cap the in-view conversation so a long session cannot
  // balloon the renderer's DOM past what the device can hold — unbounded growth
  // is the classic trigger for render-process death (the app then white-screens
  // with no clicks). Full history stays in the host; switching tasks reloads it.
  useEffect(() => {
    if (!document.documentElement.classList.contains('is-webview')) return
    if (chatItems.length <= MAX_MOBILE_CHAT_ITEMS) return
    setChatItems((prev) => {
      if (prev.length <= MAX_MOBILE_CHAT_ITEMS) return prev
      const existing = prev.find((i) => i.kind === 'system' && i.text.startsWith('Older messages were trimmed'))
      const keep = prev.slice(-(MAX_MOBILE_CHAT_ITEMS - 1))
      if (existing) return [existing, ...keep]
      return [
        {
          kind: 'system',
          text: 'Older messages were trimmed to keep this device responsive. Full history stays in the sidebar.'
        },
        ...keep
      ]
    })
  }, [chatItems.length])

  /**
   * Slide the navigation panel in. This only runs for real user gestures, so
   * it also hands the reading anchor back to the viewport (a manual scroll
   * invalidates the last prev/next jump).
   */
  const revealChatNav = useCallback(() => {
    navAnchorUserRef.current = null
    chatNavRef.current?.reveal()
  }, [])

  const handleChatScroll = useCallback(() => {
    const el = chatScrollRef.current
    if (!el) return
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48
    autoScrollRef.current = nearBottom
    // Reading history reveals the stack whichever way the reader scrolls
    // (wheel, scrollbar drag, keys). Bottom-follow, restored positions and the
    // app's own nav jumps are excluded by the bottom check + grace window.
    if (!nearBottom && Date.now() > navScrollUntilRef.current) revealChatNav()
  }, [revealChatNav])

  // Tick while ANY auto-retry countdown is pending — not just the visible
  // tab's — so a background task's notice also reaches its deadline and can be
  // pruned. (The #22 elapsed timer is a self-contained component with its own
  // 1s clock — it must not re-render the whole App every second.)
  const hasPendingRetryNotice = Object.keys(retryNoticeByTask).length > 0
  useEffect(() => {
    if (!hasPendingRetryNotice) return
    // Seed the clock before the first tick: nowTick may be minutes old (it
    // stops advancing once every notice is pruned), which would otherwise
    // render a bogus "retrying in 600s" for up to one tick.
    setNowTick(Date.now())
    const timer = setInterval(() => setNowTick(Date.now()), 500)
    return () => clearInterval(timer)
  }, [hasPendingRetryNotice])

  // Prune EVERY stale notice as soon as its deadline passes, even when the
  // host reconnects without re-emitting a terminal `run_status`. Pruning only
  // the visible tab's notice used to leave a background task's expired entry
  // behind, which flashed a stale "retrying in Ns" when that tab was opened.
  useEffect(() => {
    if (!hasPendingRetryNotice) return
    setRetryNoticeByTask((prev) => pruneExpiredRetryNotices(prev, nowTick))
  }, [hasPendingRetryNotice, nowTick])

  // SDK events → UI
  useEffect(() => {
    if (isPreview) return
    const unsubscribe = window.AnyBuff.onEvent((event) => {
      /** Best available title for a task not currently on screen. */
      const titleForTask = (taskId: string | undefined): string | undefined => {
        if (!taskId) return undefined
        const tab = workspaceTabsRef.current.find((t) => t.taskId === taskId)
        if (tab?.title) return tab.title
        for (const project of projectsRef.current) {
          const task = project.tasks.find((t) => t.id === taskId)
          if (task) return taskTitle(task)
        }
        return undefined
      }

      // A generated title lands after the run settled; refresh the sidebar so
      // the row and any matching tab pick it up without reopening anything.
      if (event.type === 'task_title') {
        refreshProjectsRef.current()
        return
      }

      // The Files tree follows the working tree across background runs too, so
      // bump on any completed non-silent tool call — not just the visible tab.
      if (event.type === 'tool_result' && !isSilentTool(event.toolName)) {
        setFileStateVersion((v) => v + 1)
      }

      /* ── Global lifecycle events (apply regardless of visible conversation) ── */

      // Run ownership lives in the main process; every event carries its own
      // taskId, so one run can never clear another run's state.
      if (event.type === 'run_status') {
        const taskId = event.taskId
        if (!taskId) return
        if (event.status === 'running') {
          if (event.runId) runIdByTaskRef.current[taskId] = event.runId
          setRunningTaskIds((prev) => addTaskId(prev, taskId))
          // #22：計時起點。同一 run 的後續 running 事件（L3 retry / resume）
          // 保留第一個起點，避免重新計時。
          setRunStartedAtByTask((prev) =>
            Object.hasOwn(prev, taskId) ? prev : { ...prev, [taskId]: Date.now() }
          )
          setAttentionByTask((prev) => dropTaskValue(prev, taskId))
          // A legacy host without runId keys terminal notifications by task;
          // clear that task's old keys so its NEXT completion still chimes.
          for (const key of notifiedTerminalRef.current) {
            if (key.startsWith(`${taskId}:`)) notifiedTerminalRef.current.delete(key)
          }
        } else {
          // A duplicate terminal from an OLD run must never clear the newer
          // run that replaced it on the same task.
          const knownRunId = runIdByTaskRef.current[taskId]
          if (isStaleTerminalRun(knownRunId, event.runId)) return
          if (event.runId) delete runIdByTaskRef.current[taskId]
          setFileStateVersion((v) => v + 1)
          setRunningTaskIds((prev) => removeTaskId(prev, taskId))
          setStoppingTaskIds((prev) => removeTaskId(prev, taskId))
          setRunStartedAtByTask((prev) => dropTaskValue(prev, taskId))
          setRetryNoticeByTask((prev) => dropTaskValue(prev, taskId))
          setTodosByTask((prev) => dropTaskValue(prev, taskId))
          // The host settles any prompt owned by this run when it ends.
          setApprovalRequest((prev) => (prev?.taskId === taskId ? null : prev))
          setPendingAskUser((prev) => (prev?.taskId === taskId ? null : prev))

          // Play/toast each terminal transition once. A reconnecting host may
          // re-emit the terminal status; `runId + status` is the dedupe key.
          const terminalStatus = event.status === 'interrupted' ? 'interrupted' : 'idle'
          const terminalKey = terminalRunKey({ ...event, status: terminalStatus })
          if (terminalKey && !notifiedTerminalRef.current.has(terminalKey)) {
            notifiedTerminalRef.current.add(terminalKey)
            if (terminalStatus === 'interrupted') playRunInterruptedSound()
            else playRunFinishedSound()
            if (typeof document !== 'undefined' && !document.hasFocus()) {
              const title = event.title ?? titleForTask(taskId)
              try {
                const notify = window.AnyBuff.showNotification
                if (typeof notify === 'function') {
                  void notify
                    .call(window.AnyBuff, {
                      title: terminalRunHeading(terminalStatus),
                      body: terminalRunBody(title, terminalStatus),
                      taskId
                    })
                    .catch(() => {})
                }
              } catch {
                // An older preload/native shell may not expose notifications.
              }
            }
          }

          if (taskId !== currentTaskRef.current) {
            setAttentionByTask((prev) =>
              setTaskValue(prev, taskId, event.status === 'interrupted' ? 'error' : 'done')
            )
          } else {
            setAttentionByTask((prev) => dropTaskValue(prev, taskId))
            // Close out any card still marked running in the viewed
            // conversation (Stop mid-tool, a result event that never arrived).
            const endStatus: 'done' | 'interrupted' =
              event.status === 'interrupted' ? 'interrupted' : 'done'
            setChatItems((prev) => {
              const swept = sweepRunningCards(prev, endStatus)
              return swept === prev ? prev : [...swept]
            })
          }
          // A settled run frees its project for the next queued message.
          blockedQueueCwdsRef.current.clear()
          blockedQueueTaskIdsRef.current.delete(taskId)
          setQueueRetryTick((n) => n + 1)
        }
        return
      }

      // Approval / ask_user prompts are serialized by the host FIFO, so the
      // renderer still needs only one visible slot at a time.
      if ((event as any).type === 'ask_user') {
        playRunPausedSound()
        const qs = (event as any).raw
        setPendingAskUser(
          Array.isArray(qs) && qs.length > 0
            ? {
                questions: qs,
                promptId: event.promptId,
                taskId: event.taskId,
                runId: event.runId,
                title: event.title,
                seq: ++askPromptSeqRef.current
              }
            : null
        )
        setAskSelections({})
        setAskOther({})
        return
      }

      if (event.type === 'approval_request') {
        playRunPausedSound()
        setApprovalRequest({
          message: event.message ?? 'Permission requested',
          raw: event.raw,
          promptId: event.promptId,
          taskId: event.taskId,
          runId: event.runId,
          title: event.title
        })
        return
      }

      if (
        event.type === 'context_window' &&
        typeof event.used === 'number' &&
        typeof event.max === 'number'
      ) {
        // Per-task, like every other conversation event: a background run must
        // never overwrite the viewed conversation's context reading.
        if (!event.taskId || event.taskId !== currentTaskRef.current) return
        setTokenUsage({ used: event.used, max: event.max })
        return
      }

      // Per-task metadata is recorded even for background runs; only the
      // timeline below is view-gated.
      if (event.taskId) {
        const eventTaskId = event.taskId
        if (event.type === 'auto_retry') {
          setRetryNoticeByTask((prev) =>
            setTaskValue<RetryNotice>(prev, eventTaskId, {
              attempt: Number(event.attempt ?? 0),
              maxAttempts: Number(event.maxAttempts ?? 0),
              nextAt: Number(event.nextAt ?? Date.now()),
              reason: typeof event.status === 'string' ? event.status : undefined,
              headline: typeof event.message === 'string' ? event.message : undefined,
              detail: typeof event.text === 'string' ? event.text : undefined
            })
          )
          setNowTick(Date.now())
          return
        }
        if (event.type === 'finish') {
          setTodosByTask((prev) => dropTaskValue(prev, eventTaskId))
          if (typeof event.totalCost === 'number') {
            setTaskCosts((prev) => addTaskCost(prev, eventTaskId, event.totalCost))
          }
        }
        if (
          (event.type === 'tool_start' || event.type === 'tool_call') &&
          event.toolName === 'write_todos' &&
          Array.isArray(event.todos)
        ) {
          setTodosByTask((prev) =>
            setTaskValue(prev, eventTaskId, event.todos as TodoTodo[])
          )
        }
        if (
          event.toolName === 'suggest_followups' &&
          (event.type === 'tool_start' ||
            event.type === 'tool_call' ||
            event.type === 'tool_result')
        ) {
          const parsed = parseFollowups(event.message ?? event.raw ?? '')
          if (parsed.length > 0) {
            setFollowupsByTask((prev) => setTaskValue(prev, eventTaskId, parsed))
          }
        }
      }

      /* ── Conversation-scoped events ── */
      // Route by taskId so background runs never pollute the visible timeline.
      if (!event.taskId || event.taskId !== currentTaskRef.current) return

      if (event.type === 'auto_retry') return

      if (event.type === 'context_compaction') {
        setChatItems((prev) => [...prev, compactionNote(event)])
        return
      }

      if (event.type === 'reasoning_stream' || event.type === 'reasoning_delta') {
        const delta = event.text ?? ''
        if (!delta) return
        setChatItems((prev) => {
          const next = [...prev]
          if (next.length > 0 && next[next.length - 1].kind === 'assistant') {
            const last = next[next.length - 1] as { kind: 'assistant'; text: string; reasoning?: string; ts?: number }
            next[next.length - 1] = { kind: 'assistant', text: last.text, reasoning: (last.reasoning ?? '') + delta, ts: last.ts }
          } else {
            next.push({ kind: 'assistant', text: '', reasoning: delta })
          }
          return next
        })
        return
      }

      if (event.type === 'stream') {
        const chunk = event.text ?? ''
        if (!chunk) return

        // Check if stream contains followups
        const fnMatch =
          chunk.match(/function:suggest_followups\s*(\{[\s\S]*?\})/i) ||
          chunk.match(/<suggest_followups>([\s\S]*?)<\/suggest_followups>/i)
        if (fnMatch) {
          const parsed = parseFollowups(fnMatch[1])
          if (parsed.length > 0) {
            setFollowupsByTask((prev) => setTaskValue(prev, event.taskId, parsed))
          }
        }

        setChatItems((prev) => {
          const next = [...prev]
          if (next.length > 0 && next[next.length - 1].kind === 'assistant') {
            const last = next[next.length - 1] as { kind: 'assistant'; text: string; reasoning?: string; ts?: number }
            const newText = last.text + chunk
            const fullMatch =
              newText.match(/function:suggest_followups\s*(\{[\s\S]*?\})/i) ||
              newText.match(/<suggest_followups>([\s\S]*?)<\/suggest_followups>/i)
            if (fullMatch) {
              const parsed = parseFollowups(fullMatch[1])
              if (parsed.length > 0) {
                setFollowupsByTask((prev) => setTaskValue(prev, event.taskId, parsed))
              }
            }
            next[next.length - 1] = {
              kind: 'assistant',
              text: newText,
              reasoning: last.reasoning,
              ts: last.ts
            }
          } else {
            next.push({
              kind: 'assistant',
              text: chunk,
              reasoning: undefined
            })
          }
          return next
        })
        return
      }

      if (event.type === 'tool_start' || event.type === 'tool_call') {
        // Remember files mutated this run so the Revert button can undo them.
        if (event.files?.length) {
          changedFilesRef.current = [...new Set([...changedFilesRef.current, ...event.files])]
        }
        // Collect file changes with action types for the summary
        if (event.changedFiles && event.changedFiles.length > 0) {
          accumulatedFileChangesRef.current = [...accumulatedFileChangesRef.current, ...event.changedFiles]
        }
        if (event.toolName === 'query_index' && event.type === 'tool_call') {
          setEvents((prev) => [...prev.slice(-299), event])
        }
        // Silent background polling tools (e.g. git_status, suggest_followups, check_job) are hidden from the UI timeline
        if (isSilentTool(event.toolName)) {
          return
        }
        const tool: ToolItem = {
          toolName: event.toolName ?? 'tool',
          status: 'running',
          toolCallId: event.toolCallId,
          agentType: event.agentType,
          todos: event.toolName === 'write_todos' && Array.isArray(event.todos) ? event.todos : undefined,
          toolInput: event.toolInput,
          blockedPaths: event.blockedPaths
        }
        setChatItems((prev) => [...prev, { kind: 'tool', tool }])
        return
      }

      if (event.type === 'tool_result') {
        if (isSilentTool(event.toolName)) {
          return
        }
        // Match by toolCallId inside the updater so the lookup always sees the
        // latest items: batched tool calls resolve in any order, and no stale
        // index can bind a result to the wrong card.
        setChatItems((prev) => {
          const idx = findToolResultIndex(prev, { toolCallId: event.toolCallId, toolName: event.toolName })
          if (idx < 0) return prev
          const item = prev[idx]
          if (!item || item.kind !== 'tool') return prev
          const next = [...prev]
          next[idx] = { kind: 'tool', tool: { ...item.tool, status: 'done', detail: event.message ?? event.status, ...(event.image ? { image: event.image } : {}) } }
          return next
        })
        if (event.toolName === 'query_index') {
          setEvents((prev) => [...prev.slice(-299), event])
        }
        return
      }

      if (event.type === 'finish') {
        setFileStateVersion((v) => v + 1)
        // #21 訊息 footer 完成時間戳：stamp the assistant message that just finished.
        const completedAt = Date.now()
        setChatItems((prev) => {
          const next = [...prev]
          for (let i = next.length - 1; i >= 0; i--) {
            const item = next[i]
            if (item.kind === 'assistant') {
              next[i] = {
                ...item,
                ts: completedAt,
                // The completing run's model rides the finish event (host stamp).
                ...(event.model ? { model: event.model } : {}),
              }
              break
            }
          }
          return next
        })
        // Insert file changes summary if files were modified
        const fileChanges = accumulatedFileChangesRef.current
        if (fileChanges.length > 0) {
          // Deduplicate by path, keeping the most severe action
          const actionPriority: Record<string, number> = { delete: 3, create: 2, modify: 1 }
          const deduped = new Map<string, FileChange>()
          for (const fc of fileChanges) {
            const existing = deduped.get(fc.path)
            if (!existing || (actionPriority[fc.action] ?? 0) > (actionPriority[existing.action] ?? 0)) {
              deduped.set(fc.path, fc)
            }
          }
          const summaryFiles = Array.from(deduped.values())
          setChatItems((prev) => [...prev, { kind: 'file-changes', files: summaryFiles }])
        }
        accumulatedFileChangesRef.current = []
        return
      }

      if (event.type === 'subagent_start') {
        const agentType = event.agentType ?? 'subagent'
        const tool: ToolItem = {
          toolName: `agent:${agentType}`,
          status: 'running',
          agentType: agentType,
          agentName: event.agentName,
          detail: event.message
        }
        setChatItems((prev) => [...prev, { kind: 'tool', tool }])
        setEvents((prev) => [...prev.slice(-299), event])
        return
      }

      if (event.type === 'subagent_stream') {
        const agentType = event.agentType
        const text = event.text ?? ''
        if (text) {
          setChatItems((prev) => {
            const next = [...prev]
            for (let i = next.length - 1; i >= 0; i--) {
              const item = next[i]
              if (item.kind === 'tool' && item.tool.agentType === agentType && item.tool.status === 'running') {
                next[i] = {
                  kind: 'tool',
                  tool: {
                    ...item.tool,
                    detail: (item.tool.detail ?? '') + text
                  }
                }
                break
              }
            }
            return next
          })
        }
        return
      }

      if (event.type === 'subagent_finish') {
        const agentType = event.agentType
        setChatItems((prev) => {
          const next = [...prev]
          for (let i = next.length - 1; i >= 0; i--) {
            const item = next[i]
            if (item.kind === 'tool' && item.tool.agentType === agentType && item.tool.status === 'running') {
              next[i] = {
                kind: 'tool',
                tool: {
                  ...item.tool,
                  status: 'done',
                  detail: event.message || item.tool.detail || 'Completed'
                }
              }
              break
            }
          }
          return next
        })
        setEvents((prev) => [...prev.slice(-299), event])
        return
      }

      if (event.type === 'error') {
        setApprovalRequest((prev) => (prev?.taskId === event.taskId ? null : prev))
        const msg = event.message ?? 'An error occurred'
        if (
          msg.includes('suggest_followups already ended') ||
          msg.includes('No more non-terminal tools are available after followups')
        ) {
          return
        }
        setChatItems((prev) => [...prev, { kind: 'system', text: msg }])
        return
      }

      setEvents((prev) => [...prev.slice(-299), event])
    })
    return unsubscribe
  }, [isPreview])

  const refreshProjects = useCallback(() => {
    if (isPreview) return
    void window.AnyBuff.listProjects().then((p) => setProjects(p as ProjectRecord[]))
  }, [isPreview])
  refreshProjectsRef.current = refreshProjects

  const openAgentWizard = useCallback(() => {
    // On the zero-tab home the active tab has no project (`cwd` is null); fall
    // back to the remembered default so custom agents stay manageable there.
    const targetCwd =
      cwdRef.current ?? lastProjectPathRef.current ?? projectsRef.current[0]?.path ?? null
    if (!targetCwd) {
      setNotice('Select a project folder before creating a custom agent.')
      return
    }
    setShowSettings(false)
    setShowAgentWizard(true)
  }, [])

  /** #15：開啟診斷面板（Settings → About「Diagnostics」快捷按鈕）。
   *  Settings stays mounted underneath — the diagnostics modal (z-index 200)
   *  layers over it, so closing it returns to the About tab instead of the
   *  main page. */
  const openDiagnostics = useCallback(() => {
    setShowAgentWizard(false)
    setShowDiagnostics(true)
  }, [])

  // The local engine host (proot/Node) died or its socket broke: the WS shim
  // dispatched anybuff:host-disconnected and the recovery overlay is up. The
  // renderer cannot restart the host by itself — the shell tears the sandbox
  // down, boots it again and reloads this page with the fresh WS URL. In
  // shells without a native restart bridge (browser preview), fall back to a
  // page reload: it re-reads the ?ws= URL, and the shim's reconnect loop
  // finishes the job once the host is back.
  const retryEngine = useCallback(() => {
    const native = (window as unknown as { __ANYBUFF_NATIVE__?: { restartEngine?: () => void } }).__ANYBUFF_NATIVE__
    if (native?.restartEngine) {
      native.restartEngine()
      return
    }
    window.location.reload()
  }, [])

  // The shim dispatches this once a reconnect attempt succeeds. Dismiss the
  // overlay instead of trapping the user on it forever — a socket-only break
  // (engine alive) recovers with no reload, and a browser preview recovers
  // automatically when the host comes back up.
  useEffect(() => {
    if (isPreview) return
    const onUp = (): void => {
      setHostDown(false)
      // A retry countdown that barely started before the socket dropped is
      // meaningless once the host reconnects. Clear all stale notices so the
      // warning never survives a recovery (per-task, ADR-38).
      setRetryNoticeByTask({})
      // Rejected listDir/gitDiff calls during the outage left the right-panel
      // views on stale (or blank) data — re-read them now that the host is up.
      setFileStateVersion((v) => v + 1)
      // Round 12 symptom 3 self-heal: a cold-start getState that failed while
      // the socket was still connecting left the app on the welcome screen
      // with an empty sidebar even though the engine came up seconds later.
      // The socket is demonstrably open now — if the initial state was never
      // bootstrapped, re-fetch it. `tabsBootstrappedRef` (not just a null cwd)
      // keeps the ZERO-TAB home out: re-reading the persisted last project
      // there would resurrect a project view with no tab to own it.
      // cwdRef (not a cwd dep) avoids re-registering the listener on every
      // project switch.
      if (cwdRef.current == null && !tabsBootstrappedRef.current) loadInitialState()
    }
    window.addEventListener('anybuff:host-reconnected', onUp)
    return () => window.removeEventListener('anybuff:host-reconnected', onUp)
  }, [isPreview, loadInitialState])

  // Shared by selectFolder and the Android folder-pending push: reset the view
  // to a fresh conversation in the newly opened project. The ref lets the
  // folder-pending listener (declared earlier) reach it without a TDZ issue.
  const applyOpenedFolder = useCallback(
    (path: string, opts?: { keepCurrentTab?: boolean }) => {
      // Opening a folder starts a fresh conversation in its own tab. The New
      // Task page's project picker passes keepCurrentTab so the current DRAFT
      // tab is retargeted in place instead of stacking another tab.
      viewLoadSeqRef.current += 1
      if (
        (opts?.keepCurrentTab || (!isAndroidShell && isActiveTabPristine())) &&
        retargetActiveDraftTab(path)
      ) {
        // Attachments and pending `!command` output are project-relative.
        clearActiveComposerExtras()
      } else {
        // Reuse an existing empty draft for that project instead of piling up
        // blanks; existing conversations (and any background run) are left
        // untouched. Per-tab composer sessions restore the target's drafts.
        const existingDraft = findDraftTab(workspaceTabsRef.current, path)
        if (existingDraft) {
          setActiveTabId(existingDraft.id)
          activeTabIdRef.current = existingDraft.id
        } else createDraftTab(path)
      }
      cwdRef.current = path
      setCwd(path)
      setLastProjectPath(path)
      lastProjectPathRef.current = path
      autoScrollRef.current = true
      setChatItems([])
      setEvents([])
      setNotice(null)
      setTokenUsage(null)
      setHistoryTask(null)
      setResumeInfo(null)
      setViewTask(null)
    },
    [
      clearActiveComposerExtras,
      createDraftTab,
      isActiveTabPristine,
      isAndroidShell,
      retargetActiveDraftTab,
      setViewTask,
    ]
  )
  const applyOpenedFolderRef = useRef(applyOpenedFolder)
  applyOpenedFolderRef.current = applyOpenedFolder

  const selectFolder = useCallback(async (opts?: { keepCurrentTab?: boolean }) => {
    if (isPreview) return
    try {
      const path = await window.AnyBuff.selectFolder()
      if (!path) return
      applyOpenedFolder(path as string, opts)
      refreshProjects()
    } catch (err) {
      // Copy failures / picker errors surface instead of silently doing nothing
      // (the folder pick used to fail quiet — UI stayed on "no project yet").
      setNotice(err instanceof Error ? err.message : String(err))
    }
  }, [refreshProjects, applyOpenedFolder])

  // ADR-41: every local conversation is a possible `@conv:` reference. Built
  // from the existing listProjects payload — no extra channel or IPC surface.
  const conversationMentions = useMemo<MentionConversationInfo[]>(() => {
    const out: MentionConversationInfo[] = []
    for (const project of projects) {
      for (const task of project.tasks ?? []) {
        out.push({
          taskId: task.id,
          projectPath: project.path,
          projectName: project.name,
          title: tabTitleFromPrompt(taskTitle(task), 'Untitled'),
          updatedAt: task.updatedAt ?? task.createdAt
        })
      }
    }
    return out.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  }, [projects])

  // Title-less conversations that the Settings backfill can process. Running
  // tasks are excluded so an active first turn can finish and auto-name itself
  // instead of being named from a partial transcript.
  const titleBackfillCandidates = useMemo(
    () => collectTitleBackfillCandidates(projects, runningTaskIds),
    [projects, runningTaskIds],
  )

  const runTitleBackfill = useCallback(async () => {
    if (titleBackfillRunningRef.current) return
    if (isPreview || typeof window.AnyBuff?.generateTaskTitle !== 'function') return
    const taskIds = titleBackfillCandidates
    if (taskIds.length === 0) return
    titleBackfillRunningRef.current = true
    titleBackfillCancelRef.current = false
    const tally = { generated: 0, kept: 0, failed: 0 }
    setTitleBackfill({ running: true, total: taskIds.length, done: 0, ...tally })
    let cursor = 0
    const worker = async () => {
      while (!titleBackfillCancelRef.current) {
        const index = cursor
        cursor += 1
        if (index >= taskIds.length) return
        const taskId = taskIds[index]
        let outcome = 'failed'
        try {
          const res = (await window.AnyBuff.generateTaskTitle(taskId)) as
            | { ok?: boolean; outcome?: string }
            | undefined
          outcome = res?.outcome ?? (res?.ok ? 'generated' : 'failed')
        } catch {
          outcome = 'failed'
        }
        if (outcome === 'generated') tally.generated += 1
        else if (
          outcome === 'legacy-rename' ||
          outcome === 'no-text' ||
          outcome === 'already-titled'
        ) {
          tally.kept += 1
        } else if (outcome !== 'in-flight' && outcome !== 'missing') {
          // A task deleted mid-batch is skipped, not a failure (the candidate
          // list is recomputed from the refreshed projects).
          tally.failed += 1
        }
        setTitleBackfill((prev) =>
          prev ? { ...prev, done: prev.done + 1, ...tally } : prev,
        )
      }
    }
    try {
      await Promise.all([worker(), worker()])
    } finally {
      titleBackfillRunningRef.current = false
      setTitleBackfill((prev) => (prev ? { ...prev, running: false, ...tally } : prev))
      refreshProjects()
      const summary = `Generated ${tally.generated} · Kept ${tally.kept} · Failed ${tally.failed}`
      setNotice(titleBackfillCancelRef.current ? `Cancelled — ${summary}` : summary)
    }
  }, [isPreview, titleBackfillCandidates, refreshProjects])

  const cancelTitleBackfill = useCallback(() => {
    titleBackfillCancelRef.current = true
  }, [])

  // Compose final prompt: resolve @ files, /skills, and attachments
  const buildFinalPrompt = useCallback(
    async (
      raw: string,
      extraAttachments?: Attachment[]
    ): Promise<{ prompt: string; referencedTaskIds: string[] }> => {
      const lines: string[] = []
      // ADR-41: `@conv:` refs are stripped before sending (the root must never
      // read them as a spawn) and re-added as a reference index at the end. The
      // draft carries the conversation TITLE, so ids are resolved here against
      // the same list the menu offered (legacy id tokens still work).
      const referencedTaskIds = extractConversationRefs(raw, conversationMentions)
      let text = stripConversationTokens(raw, conversationMentions)

      // Resolve /skill:name token
      const skillTokens = text.match(/\/skill:([\w.-]+)/g) ?? []
      for (const token of skillTokens) {
        const name = token.replace('/skill:', '')
        const skill = skills.find((s) => s.name === name)
        if (skill && skill.path && !isPreview) {
          const res = (await window.AnyBuff.readSkillFile(skill.path)) as { ok: boolean; content?: string }
          if (res.ok) {
            lines.push(`I invoke the following skill: ${name}\n\n${res.content}`)
          }
        }
        text = text.split(token).join(' ')
      }

      // @-mention files → add to attachments
      const mentionPaths = new Set<string>()
      for (const token of text.split(/\s+/)) {
        if (token.startsWith('@')) {
          const rel = token.slice(1)
          if (cwd && fileCandidates.includes(rel)) mentionPaths.add(rel)
        }
      }
      // Read the synchronous commit ref (ADR-44): an ingest that finished
      // before this render owns the freshest list, not the render snapshot.
      const allAttachments = [...(extraAttachments ?? attachmentsRef.current)]
      for (const rel of mentionPaths) {
        // Resolved comparison (ADR-44): an image attached through the @ menu
        // keeps its relative path, so `a.path === rel` alone would miss an
        // absolute attachment of the same file and re-emit it as [unreadable].
        const target = cwd ? absPath(cwd, rel) : rel
        if (!allAttachments.some((a) => attachmentAbsPath(a, cwd) === target)) {
          allAttachments.push({ path: rel, name: basenameOf(rel), isDir: false, isRelative: true })
        }
      }

      if (allAttachments.length > 0 && cwd) {
        lines.push('## Attached files')
        for (const att of allAttachments) {
          const full = att.isRelative ? absPath(cwd, att.path) : att.path
          if (isPreview) {
            lines.push(`\n<file path="${att.path}">\n(preview content)\n</file>`)
            continue
          }
          // ADR-44: a skipped image must never look like an attached one, so
          // the skip branch has to come BEFORE the isImage marker.
          if (att.skipReason) {
            lines.push(`\n[image skipped (${att.skipReason}): ${att.name}]`)
            continue
          }
          // #4 image attachments ride the multimodal content channel (base64),
          // not the text prompt — recorded here only as a visible marker.
          if (att.isImage) {
            lines.push(`\n<image name="${att.name}">\n[attached image — sent to the model as image content]\n</image>`)
            continue
          }
          if (att.isDir) {
            const tree = (await window.AnyBuff.listFiles(full)) as TreeNode[]
            const files = flattenTree(tree, full)
            lines.push(`\n<folder path="${att.path}">\n${files.slice(0, 200).join('\n')}\n</folder>`)
          } else {
            // A hand-typed `@foo.png` never entered the attach-time pipeline,
            // so there are no normalized pixels to send. HEIC/TIFF keep their
            // structured reason; other image extensions point at the attach
            // path instead of feeding the bytes to [unreadable: Binary…].
            const imageKind = classifyImageExtension(att.path)
            if (imageKind === 'unsupported-heic' || imageKind === 'unsupported-tiff') {
              const code: ImageSkipCode =
                imageKind === 'unsupported-heic' ? 'image-unsupported-heic' : 'image-unsupported-tiff'
              lines.push(`\n[image skipped (${code}): ${att.name}]`)
            } else if (imageKind !== 'not-image') {
              lines.push(
                `\n<file path="${att.path}">\n[image not attached — use the attach button, drag & drop, or the @ menu so the model receives the image]\n</file>`
              )
            } else {
              const res = (await window.AnyBuff.readFile(full)) as { ok: boolean; content?: string; error?: string }
              if (res.ok) {
                const content = (res.content ?? '').slice(0, 120_000)
                lines.push(`\n<file path="${att.path}">\n${content}\n</file>`)
              } else {
                lines.push(`\n<file path="${att.path}">\n[unreadable: ${res.error}]\n</file>`)
              }
            }
          }
        }
      }

      const refsBlock = buildConversationRefsBlock(
        referencedTaskIds
          .map((id) => conversationMentions.find((item) => item.taskId === id))
          .filter((item): item is MentionConversationInfo => Boolean(item))
      )
      // A draft that holds ONLY references still needs a prompt: the host
      // rejects an empty one, so give the model a neutral read request.
      const body =
        text.trim() ||
        (referencedTaskIds.length > 0 ? 'Please read the referenced conversation(s).' : '')
      const final = [body, lines.join('\n\n'), refsBlock].filter(Boolean).join('\n\n')
      return { prompt: final, referencedTaskIds }
    },
    [skills, fileCandidates, cwd, conversationMentions]
  )

  /* ── #2 執行中訊息佇列：edit / reorder / delete / promote ── */

  const queueEdit = useCallback(
    async (id: string, text: string) => {
      // Re-bake using the attachments snapshot captured at enqueue time — the
      // global strip is cleared after send, so the queue owns its own copy.
      const msg = queuedMessages.find((m) => m.id === id)
      const baked = await buildFinalPrompt(text, msg?.attachments)
      setQueuedMessages((prev) =>
        prev.map((m) =>
          m.id === id
            ? { ...m, text, finalPrompt: baked.prompt, referencedTaskIds: baked.referencedTaskIds }
            : m
        )
      )
    },
    [buildFinalPrompt, queuedMessages]
  )

  const queueDelete = useCallback((id: string) => {
    setQueuedMessages((prev) => prev.filter((m) => m.id !== id))
  }, [])

  const queueMove = useCallback((id: string, direction: -1 | 1) => {
    setQueuedMessages((prev) => moveQueueItemWithinTarget(prev, id, direction))
  }, [])

  /** 插隊：promote a queued message to the front of its own conversation. */
  const queueSendNext = useCallback((id: string) => {
    setQueuedMessages((prev) => promoteQueueItemWithinTarget(prev, id))
  }, [])

  /**
   * ADR-30: steering entries the settled run never drained were submitted
   * after its last step boundary — the run never saw them. The host already
   * retracted their transcript echo rows; retract the live-view echo bubbles
   * here, then requeue the texts at the FRONT (block-prepend keeps arrival
   * order = FIFO; utils/send-routing) so nothing the user typed is dropped.
   *
   * `pausedByStop`: the leftovers were requeued because the user pressed Stop
   * (upstream 'pause-if-pending'). Pausing the queue keeps the texts held — a
   * fresh dispatch would instantly restart the turn the user just tried to
   * stop; a later send() clears the pause like any normal resume.
   */
  const handleSteeredLeftovers = useCallback(
    (
      leftovers: { pushId: string; text: string }[] | undefined,
      pausedByStop: boolean,
      target?: { taskId?: string | null; tabId?: string | null; cwd?: string }
    ) => {
      if (!leftovers || leftovers.length === 0) return
      const leftoverIds = new Set(leftovers.map((l) => l.pushId))
      setChatItems((prev) =>
        prev.filter(
          (item) => !(item.kind === 'user' && typeof (item as { steeringId?: string }).steeringId === 'string' && leftoverIds.has((item as { steeringId: string }).steeringId))
        )
      )
      // Prepend the leftover block (arrival order = FIFO; utils/send-routing).
      // They belong to the run that received them, not whichever tab happens
      // to be visible when they are requeued.
      setQueuedMessages((prev) => [
        ...leftoverRequeueItems(leftovers).map((item) => ({ ...item, ...target })),
        ...prev
      ])
      if (pausedByStop) {
        const key = queueTargetKey(target ?? {})
        setQueuePausedKeys((prev) => {
          if (prev.has(key)) return prev
          const next = new Set(prev)
          next.add(key)
          return next
        })
      }
    },
    []
  )

  const resumeQueueDispatch = useCallback(() => {
    const key = queueTargetKey({
      taskId: activeQueueTaskId ?? undefined,
      tabId: activeTabIdRef.current ?? undefined,
      cwd: activeQueueCwd ?? undefined
    })
    setQueuePausedKeys((prev) => {
      if (!prev.has(key)) return prev
      const next = new Set(prev)
      next.delete(key)
      return next
    })
  }, [activeQueueTaskId, activeQueueCwd])

  /** #4: turn image attachments into SDK RunImagePart base64 content. ADR-44:
   *  the media type was fixed at attach time — never re-sniff the bytes here. */
  const buildImageContent = useCallback(
    (atts: Attachment[]): Array<{ type: 'image'; image: string; mediaType: string }> => {
      const parts: Array<{ type: 'image'; image: string; mediaType: string }> = []
      for (const att of atts) {
        if (!att.isImage) continue
        if (att.skipReason) {
          // The composer already shows a warning chip; keep a diagnosable trace.
          console.warn(`[anybuff-image] skip code=${att.skipReason} name=${att.name}`)
          continue
        }
        if (!att.previewUrl) {
          // Silently dropping an attachment makes the model answer as if it had
          // seen the image; at minimum leave a diagnosable trace.
          console.warn('[anybuff-image] attached image has no preview; not sent to the model')
          continue
        }
        const commaIdx = att.previewUrl.indexOf(',')
        const base64 = commaIdx >= 0 ? att.previewUrl.slice(commaIdx + 1) : ''
        if (!base64) {
          console.warn('[anybuff-image] attached image preview is not a data URL; not sent to the model')
          continue
        }
        // Defensive only: this header is the one we generated from att.mediaType.
        const headerType = /^data:([^;,]+)/.exec(att.previewUrl)?.[1]
        parts.push({
          type: 'image',
          image: base64,
          mediaType: att.mediaType ?? headerType ?? 'image/png'
        })
      }
      return parts
    },
    []
  )

  /** #6：/init 的聊天氣泡標題（實際送出的 prompt 固定為 '/init'，用於觸發引擎
   *  內建 initPrompt——'User has typed "init"…'，讓 agent 分析專案後建立/更新
   *  根目錄 knowledge.md）。 */
  const INIT_DISPLAY_TEXT =
    'Initialize project knowledge base — analyze the repo and create/update knowledge.md'

  const send = useCallback(
    async (
      textOverride?: string,
      prebuiltPrompt?: string,
      opts?: {
        mode?: AgentMode
        steer?: boolean
        attachments?: Attachment[]
        /** Queue/dispatch snapshot: the tab's selection at composition time. */
        selection?: PartialTabSelection
      }
    ) => {
      let text = (textOverride ?? prompt).trim()
      if (!text || !cwd) return
      // The tab that submitted this prompt. Async completions must not drag the
      // view back if the user has since switched to another tab.
      const sendTabId = activeTabIdRef.current
      const sendDraftKey = draftKeyRef.current
      const sendCwd = cwd
      const sendAttachments = opts?.attachments ?? attachmentsRef.current
      const sendModel = opts?.selection?.model || activeModel
      const sendReasoningEffort = opts?.selection?.reasoningEffort || reasoningEffort
      const sendTaskId = currentTaskRef.current ?? (isPreview ? (sendTabId ?? 'preview') : null)
      const viewIsRunning = sendTaskId
        ? runningTaskIdsRef.current.has(sendTaskId)
        : false
      const sendQueueKey = queueTargetKey({
        taskId: sendTaskId,
        tabId: sendTabId,
        cwd: sendCwd
      })
      // ADR-30: an explicit user submit unpauses a queue that a Stop left
      // paused ('pause-if-pending') — the user is driving again.
      setQueuePausedKeys((prev) => {
        if (!prev.has(sendQueueKey)) return prev
        const next = new Set(prev)
        next.delete(sendQueueKey)
        return next
      })

      /* ── #6：/init → 專案知識庫初始化（取代舊的「開啟 Agent Workshop」快捷）──
       * 舊版把 bare `/init` 當作建立自訂 agent 精靈（Agent Workshop）的隱藏入口，
       * 與 init=知識庫初始化的概念撞名、易誤導新手（缺口表 #6 備註）；自訂 agent
       * 精靈改由 Settings → Custom Agents 進入。
       * 此處把 bare `/init` 轉成一則 prebuilt prompt 精確為 '/init' 的 run——引擎在
       * loopAgentSteps 偵測到 prompt === '/init' 時會注入 initPrompt，要求 agent
       * 分析專案並建立/更新根目錄 knowledge.md（若已存在則依現況補強）。
       * 寫入 knowledge.md 需要 write_file：非 Build（default）模式時，本輪改用
       * Build root（base2）執行，但不切換 UI 的模式狀態。 */
      let initRun = false
      // 注意：`/init` 執行中送出時會先佇列、稍後由 drain 以 send(標題, '/init')
      // 重新派送——若只認「原始文字恰為 /init」會在 drain 時漏判，Chat/Plan 模式下
      // 就會退回無 write_file 的 root，故 prebuiltPrompt === '/init' 也視為 init。
      if (prebuiltPrompt === '/init' || /^\/init(?:\s|$)/i.test(text)) {
        initRun = true
        if (prebuiltPrompt !== '/init' && !textOverride) {
          // 手打路徑：換成可讀標題，並把 prompt 精確設為 '/init' 以觸發引擎 initPrompt。
          setPrompt('')
          if (text.trim() !== '/init') {
            setNotice('`/init` takes no arguments — starting project knowledge-base init.')
          }
          text = INIT_DISPLAY_TEXT
          prebuiltPrompt = '/init'
        }
        if (agentMode !== 'default') {
          setNotice('`/init` needs file-write access to create/update knowledge.md — running this turn in Build mode.')
        }
      }

      /* ── #9 Bash mode: `!command` runs locally, output becomes context ── */
      if (!textOverride && !prebuiltPrompt && text.startsWith('!')) {
        const command = text.slice(1).trim()
        if (command) {
          setPrompt('')
          // Show the command as a user message immediately.
          setChatItems((prev) => [...prev, { kind: 'user', text: `$ ${command}`, ts: Date.now() }])
          autoScrollRef.current = true
          const result = isPreview
            ? { ok: true, command, cwd, stdout: `(preview output of ${command})`, stderr: '', exitCode: 0 }
            : ((await window.AnyBuff.runBashCommand({ command, cwd })) as {
                ok: boolean
                command: string
                cwd: string
                stdout: string
                stderr: string
                exitCode: number
                errorMessage?: string
              })
          if (!isPreview) setFileStateVersion((v) => v + 1)
          // A `!command` belongs to the tab AND project that submitted it. If
          // the user switched tabs while it ran, park the output with that
          // tab's session; if the same tab was retargeted at another project,
          // drop it rather than baking the old project's output into the new
          // project's next prompt. The transcript card is only appended when
          // this view is still the one that ran the command.
          const sameTab = draftKeyRef.current === sendDraftKey
          const sameView = sameTab && cwdRef.current === sendCwd
          if (sameView) {
            // Surface the output in the transcript (like the upstream CLI's
            // bash tool card) and stash it as context for the NEXT prompt.
            setChatItems((prev) => [
              ...prev,
              {
                kind: 'tool' as const,
                tool: {
                  toolName: 'run_terminal_command',
                  status: result.ok ? ('done' as const) : ('error' as const),
                  detail: [
                    result.stdout ? `stdout:\n${result.stdout}` : '',
                    result.stderr ? `stderr:\n${result.stderr}` : '',
                    result.errorMessage ? `error: ${result.errorMessage}` : ''
                  ]
                    .filter(Boolean)
                    .join('\n') || `exit code ${result.exitCode}`,
                  toolInput: { command: result.command, cwd: result.cwd, processType: 'SYNC' }
                }
              }
            ])
            pendingBashRef.current = [...pendingBashRef.current, result]
          } else if (!sameTab) {
            const parked = composerSessionsRef.current.get(sendDraftKey) ?? emptyComposerSession()
            composerSessionsRef.current.set(sendDraftKey, {
              ...parked,
              bashResults: [...parked.bashResults, result],
            })
          }
          if (sameView && activeTabIdRef.current === sendTabId) {
            setNotice(`Bash output captured — it will be attached to your next message (${result.exitCode === 0 ? 'exit 0' : `exit ${result.exitCode}`}).`)
          }
          return
        }
      }

      /* ── #5 第二批：/review 與 /interview 斜線指令 ── */
      let builtPrompt: string | undefined = prebuiltPrompt
      // Bare /review（或從清單選取）→ 開啟範圍選擇面板。
      if (/^\/review\s*$/i.test(text)) {
        setPrompt('')
        setReviewScopeOpen(true)
        return
      }
      const reviewArgs = /^\/review\s+([\s\S]+)$/i.exec(text)
      if (reviewArgs && !prebuiltPrompt) {
        // 直接帶參數：等同 CLI 的 /review foo，自訂焦點立即送出。
        builtPrompt = buildReviewPrompt('custom', reviewArgs[1])
        text = `Code review — custom focus: ${reviewArgs[1].trim()}`
      }
      // Bare /interview → 武裝包裝器，下一則訊息自動套用訪談提示詞。
      if (/^\/interview\s*$/i.test(text)) {
        setPrompt('')
        setInterviewArmed(true)
        return
      }
      const interviewArgs = /^\/interview\s+([\s\S]+)$/i.exec(text)
      let interviewWrap = false
      if (interviewArgs && !prebuiltPrompt) {
        // /interview <request>：立即包裝送出。
        text = interviewArgs[1].trim()
        interviewWrap = true
      } else if (interviewArmed && !textOverride && !builtPrompt) {
        // 已武裝：這則訊息就是訪談對象。
        interviewWrap = true
      }
      if (interviewWrap) setInterviewArmed(false)

      // Bake @file contents etc. in BEFORE queueing so a queued message keeps
      // exactly what was selected when it was written (#2 執行中訊息佇列).
      const baked = await buildFinalPrompt(text, sendAttachments)
      const bakedBody = baked.prompt
      const sendRefs = baked.referencedTaskIds
      // #9: prepend any captured `!command` outputs as <user_terminal_commands>
      // context, then clear the stash (they belong to this turn only).
      const bashContext =
        pendingBashRef.current.length > 0
          ? formatBashContext(pendingBashRef.current)
          : ''
      pendingBashRef.current = []
      const bakedWithContext = bashContext ? `${bashContext}${bakedBody}` : bakedBody
      const finalPrompt = interviewWrap
        ? `${buildInterviewPrompt('')}\n\n${bakedWithContext}`
        : (builtPrompt
            // 引擎 hook 是「prompt 精確等於 '/init'」的 key match——前面若又黏了
            // bash context 會把整串 prompt 弄髒導致 hook 失效；/init 本身就會讀檔
            // 分析專案，不需要帶上回合的 !command 輸出。
            ? (builtPrompt === '/init' ? builtPrompt : `${bashContext}${builtPrompt}`)
            : bakedWithContext)

      if (viewIsRunning) {
        if (isPreview) {
          setChatItems((prev) => [...prev, { kind: 'user', text, ts: Date.now() }])
          setPrompt('')
          return
        }
        // ADR-30 "Send now" (mid-turn steering): queue-first. An ordinary
        // submit (plain Enter / the primary button) is parked in the execution
        // queue exactly as before; `opts.steer` is set ONLY by the composer's
        // explicit Send now entry (Ctrl/Cmd+Enter or the Send now button). Even
        // then the upstream router.ts fallback list applies and anything the
        // steering hook cannot carry verbatim queues instead: attachments,
        // slash commands (incl. /init, whose baked /init prompt must go through
        // runPrompt) and pending `!` bash output baked into bashContext above
        // (only a runPrompt fold-in carries it faithfully). A non-empty queue
        // does NOT block it: Send now is the user asking for this text in the
        // LIVE turn, so it deliberately jumps ahead of messages parked for
        // after the turn. Gate logic: utils/send-routing.ts (unit-tested in
        // desktop/test/send-routing.test.ts).
        if (
          viewIsRunning &&
          canSteerRunningTurn({
            sendNowIntent: opts?.steer === true,
            text,
            prebuiltPrompt: builtPrompt,
            interviewWrap,
            bashContext,
            attachmentCount: sendAttachments.length,
            hasSendNowApi: typeof window.AnyBuff.sendNow === 'function'
          })
        ) {
          try {
            // Address the steer to THIS view's run. With concurrent tabs a
            // bare sendNow would be ambiguous (or hit another tab's run).
            const res = (await window.AnyBuff.sendNow({
              text,
              taskId: sendTaskId ?? undefined
            })) as {
              ok: boolean
              pushId?: string
              error?: string
            }
            if (res?.ok && res.pushId) {
              // Echo the user bubble — but only when the view IS the run's
              // conversation; from another view the steered text belongs to
              // the run's transcript (host-side echo), which that view loads
              // on switch. The steeringId lets handleSteeredLeftovers retract
              // the bubble when the run settles without draining the entry.
              if (sendTaskId === currentTaskRef.current) {
                setChatItems((prev) => [
                  ...prev,
                  { kind: 'user', text, ts: Date.now(), steeringId: res.pushId }
                ])
              }
              setPrompt('')
              return
            }
            // A refusal most plausibly means the run settled between our
            // `running` check and this call. Fall through to the queue so the
            // text is parked for the next turn instead of lost.
          } catch {
            // Transport-level failure (WS timeout, host down): fall through.
          }
        }
        // This view is already running → park the message for its own
        // conversation instead of rejecting it.
        const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
        setQueuedMessages((prev) => [
          ...prev,
          {
            id,
            text,
            finalPrompt,
            // Snapshot so an inline edit re-bakes with the same files.
            attachments: sendAttachments,
            // Route the message back to the conversation/project it was
            // composed in — tabs make cross-conversation queueing routine.
            taskId: currentTaskRef.current,
            tabId: sendTabId,
            cwd: sendCwd,
            mode: opts?.mode ?? (initRun ? 'default' : agentMode),
            model: sendModel,
            reasoningEffort: sendReasoningEffort,
            referencedTaskIds: sendRefs
          }
        ])
        setPrompt('')
        // The attachment strip belongs to the turn it was attached in — the
        // queued message already baked its contents into finalPrompt above.
        setAttachments([])
        // Keep the synchronous ingest ref in lockstep (ADR-44): an image that
        // finishes normalizing right now must not resurrect the cleared strip.
        attachmentsRef.current = []
        return
      }

      setPrompt('')
      // Attachments are per-turn: they are baked into finalPrompt above, so once
      // this message is submitted the strip clears instead of persisting into
      // the next turn (or next task).
      setAttachments([])
      attachmentsRef.current = []
      changedFilesRef.current = []
      accumulatedFileChangesRef.current = []
      autoScrollRef.current = true
      setChatItems((prev) => [...prev, { kind: 'user', text, ts: Date.now() }, { kind: 'assistant', text: '' }])
      setNotice(null)
      setHistoryTask(null)
      setResumeInfo(null)
      // New conversations get their id up front so streamed events route to
      // this view immediately; existing conversations reuse their id. The tab
      // that owned the draft becomes this task's tab (title = first prompt).
      let runTaskId = sendTaskId
      if (!runTaskId && !isPreview) {
        const newId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
        // A snapshot request from the previous view may still be in flight;
        // it must not overwrite the task this submit is about to start.
        viewLoadSeqRef.current += 1
        setViewTask(newId)
        bindActiveTabToTask(newId, text)
        runTaskId = newId
      }
      if (isPreview && !runTaskId) runTaskId = sendTabId ?? 'preview'
      const optimisticTaskId = runTaskId
      // A racing task-busy means another run already owns this task; remember
      // its local ownership so the loser does not clear the winner's state.
      const previousOwnership = optimisticTaskId
        ? {
            token: runTokenByTaskRef.current[optimisticTaskId],
            runId: runIdByTaskRef.current[optimisticTaskId],
            startedAt: runStartedAtByTask[optimisticTaskId]
          }
        : null
      if (optimisticTaskId) {
        setFollowupsByTask((prev) => dropTaskValue(prev, optimisticTaskId))
        setAttentionByTask((prev) => dropTaskValue(prev, optimisticTaskId))
        // Optimistic: this view owns the run until events say otherwise.
        setRunningTaskIds((prev) => addTaskId(prev, optimisticTaskId))
        // #22：從送出瞬間開始計時（之後的 run_status running 只會保留這個起點）。
        setRunStartedAtByTask((prev) => ({ ...prev, [optimisticTaskId]: Date.now() }))
      }

    if (isPreview) {
      const reply =
        'Got it! I will analyze the project first, then make the changes.\n\n```js\nconsole.log(\'hello\')\n```\n\nDoes this look right?'
      let i = 0
      const timer = setInterval(() => {
        i += 4
        if (i >= reply.length) {
          clearInterval(timer)
          setChatItems((prev) => {
            const next = [...prev]
            next[next.length - 1] = { kind: 'assistant', text: reply }
            return next
          })
          if (optimisticTaskId) {
            setRunningTaskIds((prev) => removeTaskId(prev, optimisticTaskId))
            setRunStartedAtByTask((prev) => dropTaskValue(prev, optimisticTaskId))
            setStoppingTaskIds((prev) => removeTaskId(prev, optimisticTaskId))
          }
        } else {
          setChatItems((prev) => {
            const next = [...prev]
            next[next.length - 1] = { kind: 'assistant', text: reply.slice(0, i) }
            return next
          })
        }
      }, 40)
      return
    }
    const taskIdAtSend = runTaskId
    const runToken = taskIdAtSend ? ++nextRunTokenRef.current : 0
    if (taskIdAtSend) {
      runTokenByTaskRef.current[taskIdAtSend] = runToken
      if (!isPreview) runIdByTaskRef.current[taskIdAtSend] = `starting:${runToken}`
    }
    try {
      // The main process owns the run and all conversation context. Passing the
      // existing taskId continues that conversation with full history; omitting
      // it starts (and names) a new one.
      const imageContent = buildImageContent(sendAttachments)
      const runPromise = window.AnyBuff.runPrompt({
        cwd,
        prompt: finalPrompt,
        displayText: text,
        taskId: taskIdAtSend ?? undefined,
        mode: opts?.mode ?? (initRun ? 'default' : agentMode),
        selection: { mode: agentMode, model: activeModel, reasoningEffort },
        ...(sendModel ? { model: sendModel } : {}),
        ...(sendReasoningEffort ? { reasoningEffort: sendReasoningEffort } : {}),
        // #4: pasted/attached images ride the multimodal content channel.
        ...(imageContent.length > 0 ? { content: imageContent } : {}),
        // ADR-41: `@conv:` ids for this turn (the host merges them into the
        // task's sticky allowlist, so later turns need no re-reference).
        ...(sendRefs.length > 0 ? { referencedTaskIds: sendRefs } : {})
      }) as Promise<{ ok: boolean; taskId?: string; error?: string; code?: string; interrupted?: boolean; reason?: string; errorMessage?: string; steeredLeftovers?: { pushId: string; text: string }[] }>
      // The task record is created synchronously at the start of the main-process
      // handler — refresh the sidebar immediately so the conversation shows up
      // (and is reachable) while it is still streaming.
      refreshProjects()
      const result = await runPromise
      if (!result.ok) {
        const busy = result.code === 'task-busy' || result.code === 'project-busy'
        if (busy) {
          // The host refused because another run owns this task/project. Roll
          // back the optimistic turn and park the message in its own queue.
          setChatItems((prev) => {
            const next = [...prev]
            const last = next[next.length - 1]
            if (last?.kind === 'assistant' && !last.text) next.pop()
            const lastUser = next[next.length - 1]
            if (lastUser?.kind === 'user' && lastUser.text === text) next.pop()
            return next
          })
          setQueuedMessages((prev) => [
            ...prev,
            {
              id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
              text,
              finalPrompt,
              attachments: sendAttachments,
              taskId: taskIdAtSend,
              tabId: sendTabId,
              cwd: sendCwd,
              mode: opts?.mode ?? (initRun ? 'default' : agentMode),
              model: sendModel,
              reasoningEffort: sendReasoningEffort,
              referencedTaskIds: sendRefs
            }
          ])
          if (result.code === 'task-busy') {
            // The task is still running elsewhere. Keep the live spinner and
            // put this attempt's ownership back the way we found it.
            if (taskIdAtSend && previousOwnership) {
              if (previousOwnership.token === undefined) delete runTokenByTaskRef.current[taskIdAtSend]
              else runTokenByTaskRef.current[taskIdAtSend] = previousOwnership.token
              if (previousOwnership.runId === undefined) delete runIdByTaskRef.current[taskIdAtSend]
              else runIdByTaskRef.current[taskIdAtSend] = previousOwnership.runId
              setRunStartedAtByTask((prev) => {
                const next = { ...prev }
                if (previousOwnership.startedAt === undefined) delete next[taskIdAtSend]
                else next[taskIdAtSend] = previousOwnership.startedAt
                return next
              })
            }
            setNotice('This conversation is already running — your message was queued.')
            if (taskIdAtSend) {
              blockedQueueTaskIdsRef.current.add(taskIdAtSend)
              window.setTimeout(() => {
                blockedQueueTaskIdsRef.current.delete(taskIdAtSend)
                setQueueRetryTick((n) => n + 1)
              }, 1500)
            }
          } else {
            // Legacy host fallback only; the current host is task-only.
            setNotice('Another chat in this project is running — your message was queued.')
            blockedQueueCwdsRef.current.add(sendCwd)
            window.setTimeout(() => {
              blockedQueueCwdsRef.current.delete(sendCwd)
              setQueueRetryTick((n) => n + 1)
            }, 1500)
          }
        } else {
          setChatItems((prev) => [...prev, { kind: 'system', text: result.error ?? 'Execution failed' }])
        }
      } else {
        // Only retarget the view if the submitting tab is still the visible
        // one — a run finishing in the background owns its own tab.
        if (result.taskId && activeTabIdRef.current === sendTabId) setViewTask(result.taskId)
        // Failed (stopped or API error) runs preserve their state; offer to resume.
        if (result.interrupted) {
          setResumeInfo({ prompt: text, reason: result.reason, errorMessage: result.errorMessage })
        }
      }
      handleSteeredLeftovers(
        result.steeredLeftovers,
        result.interrupted === true && result.reason === 'stopped',
        { taskId: result.taskId ?? taskIdAtSend, tabId: sendTabId, cwd: sendCwd }
      )
      void window.AnyBuff.gitBranch(sendCwd).then(setBranch)
    } catch (err) {
      setChatItems((prev) => [...prev, { kind: 'system', text: String(err) }])
    } finally {
      // A newer run on the same task may have started between the terminal
      // event and this promise resolving; only the latest owner may clear.
      if (taskIdAtSend && runTokenByTaskRef.current[taskIdAtSend] === runToken) {
        delete runTokenByTaskRef.current[taskIdAtSend]
        delete runIdByTaskRef.current[taskIdAtSend]
        setRunningTaskIds((prev) => removeTaskId(prev, taskIdAtSend))
        // #22：run 已結束（成功/失敗/中斷皆然），清除計時起點。
        setRunStartedAtByTask((prev) => dropTaskValue(prev, taskIdAtSend))
        setStoppingTaskIds((prev) => removeTaskId(prev, taskIdAtSend))
        setRetryNoticeByTask((prev) => dropTaskValue(prev, taskIdAtSend))
      }
      setNotice((prev) => (prev && prev.includes('Stop requested') ? null : prev))
    }
  }, [prompt, cwd, agentMode, activeModel, reasoningEffort, buildFinalPrompt, buildImageContent, refreshProjects, setViewTask, bindActiveTabToTask, interviewArmed])

  /** #5 第二批：/review 範圍選擇面板的送出入口 —— 以預建提示詞走正常送出流程。 */
  const runReviewScope = useCallback(
    (scope: ReviewScope, customInput?: string) => {
      setReviewScopeOpen(false)
      const option = REVIEW_SCOPE_OPTIONS.find((o) => o.id === scope)
      const display =
        scope === 'custom'
          ? `Code review — custom focus: ${(customInput ?? '').trim()}`
          : `Code review — ${option?.label.toLowerCase() ?? scope}`
      void send(display, buildReviewPrompt(scope, customInput))
    },
    [send]
  )

  /** #6：/init（由 / 清單選取）—— 送出一則 prebuilt prompt '/init' 的 run，引擎
   *  注入 initPrompt 後 agent 會分析專案並建立/更新根目錄 knowledge.md。
   *  知識庫寫檔需要檔案工具：非 Build 模式時本輪強制以 Build root（base2）執行
   *  （不切換 UI 的模式狀態）。 */
  const runInitKnowledge = useCallback(() => {
    setPrompt('')
    if (agentMode !== 'default') {
      setNotice('`/init` needs file-write access to create/update knowledge.md — running this turn in Build mode.')
    }
    void send(INIT_DISPLAY_TEXT, '/init', { mode: 'default' })
  }, [send, agentMode])

  /**
   * Start a queued message in its own conversation without touching the view.
   * The host already owns the transcript; the tab only needs its spinner, and
   * a terminal event clears that. Never call send() here: send() mutates the
   * visible chat/prompt and would stream a background run into the wrong tab.
   */
  const dispatchQueuedMessage = useCallback(
    async (item: QueuedMessage) => {
      const taskId = item.taskId
      const cwd = item.cwd
      if (!taskId || !cwd || !item.finalPrompt) return
      // A task-busy result means another run already owns this task; restore
      // its ownership instead of clearing the live run's spinner/tracking.
      const runToken = ++nextRunTokenRef.current
      const prevToken = runTokenByTaskRef.current[taskId]
      const prevRunId = runIdByTaskRef.current[taskId]
      const restorePreviousOwnership = (): void => {
        if (prevToken === undefined) delete runTokenByTaskRef.current[taskId]
        else runTokenByTaskRef.current[taskId] = prevToken
        if (prevRunId === undefined) delete runIdByTaskRef.current[taskId]
        else runIdByTaskRef.current[taskId] = prevRunId
      }
      const clearOwnership = (): void => {
        if (runTokenByTaskRef.current[taskId] !== runToken) return
        delete runTokenByTaskRef.current[taskId]
        delete runIdByTaskRef.current[taskId]
        setRunningTaskIds((prev) => removeTaskId(prev, taskId))
        setRunStartedAtByTask((prev) => dropTaskValue(prev, taskId))
        setStoppingTaskIds((prev) => removeTaskId(prev, taskId))
      }
      runTokenByTaskRef.current[taskId] = runToken
      runIdByTaskRef.current[taskId] = `starting:${runToken}`
      setRunningTaskIds((prev) => addTaskId(prev, taskId))
      setRunStartedAtByTask((prev) =>
        Object.hasOwn(prev, taskId) ? prev : { ...prev, [taskId]: Date.now() }
      )
      setAttentionByTask((prev) => dropTaskValue(prev, taskId))
      try {
        const imageContent = buildImageContent(item.attachments ?? [])
        const taskTabSelection = workspaceTabsRef.current.find((tab) => tab.taskId === taskId)?.selection
        const result = (await window.AnyBuff.runPrompt({
          cwd,
          prompt: item.finalPrompt,
          displayText: item.text,
          taskId,
          mode: item.mode,
          ...(taskTabSelection ? { selection: taskTabSelection } : {}),
          ...(item.model ? { model: item.model } : {}),
          ...(item.reasoningEffort ? { reasoningEffort: item.reasoningEffort } : {}),
          ...(imageContent.length > 0 ? { content: imageContent } : {}),
          ...(item.referencedTaskIds?.length
            ? { referencedTaskIds: item.referencedTaskIds }
            : {})
        })) as {
          ok: boolean
          error?: string
          code?: string
          interrupted?: boolean
          reason?: string
          steeredLeftovers?: { pushId: string; text: string }[]
        }
        if (!result.ok) {
          if (result.code === 'task-busy') restorePreviousOwnership()
          else clearOwnership()
          setQueuedMessages((prev) =>
            prev.some((m) => m.id === item.id) ? prev : [item, ...prev]
          )
          if (result.code === 'project-busy') {
            // Legacy host fallback only; the current host is task-only.
            blockedQueueCwdsRef.current.add(cwd)
            window.setTimeout(() => {
              blockedQueueCwdsRef.current.delete(cwd)
              setQueueRetryTick((n) => n + 1)
            }, 1500)
          } else {
            blockedQueueTaskIdsRef.current.add(taskId)
            window.setTimeout(() => {
              blockedQueueTaskIdsRef.current.delete(taskId)
              setQueueRetryTick((n) => n + 1)
            }, 1500)
          }
          if (result.code !== 'task-busy' && result.code !== 'project-busy') {
            setNotice(result.error ?? 'A queued message could not start.')
          }
        } else {
          // Preserve ADR-30 semantics for a run that was started from the
          // queue and later steered: retract/requeue undrained texts even
          // though this dispatch never owned the visible view.
          handleSteeredLeftovers(
            result.steeredLeftovers,
            result.interrupted === true && result.reason === 'stopped',
            { taskId, tabId: item.tabId, cwd }
          )
        }
      } catch (err) {
        clearOwnership()
        setQueuedMessages((prev) =>
          prev.some((m) => m.id === item.id) ? prev : [item, ...prev]
        )
        blockedQueueTaskIdsRef.current.add(taskId)
        setNotice(`Queued message failed to start: ${String(err)}`)
        window.setTimeout(() => {
          blockedQueueTaskIdsRef.current.delete(taskId)
          setQueueRetryTick((n) => n + 1)
        }, 1500)
      } finally {
        // The run is over; drop our token without touching a newer owner.
        if (runTokenByTaskRef.current[taskId] === runToken) {
          delete runTokenByTaskRef.current[taskId]
          delete runIdByTaskRef.current[taskId]
        }
      }
    },
    [buildImageContent, handleSteeredLeftovers]
  )

  // Dispatch queued messages to their OWN conversation/project. A background
  // task may start while another tab is streaming — even in the same project.
  // Only a draft (taskId null) needs its tab on screen, because only then can
  // the new task id be bound to it.
  useEffect(() => {
    if (isPreview) return
    const nextIdx = queuedMessages.findIndex((item) => {
      if (!item.cwd) return false
      if (queuePausedKeys.has(queueTargetKey(item))) return false
      if (blockedQueueCwdsRef.current.has(item.cwd)) return false
      if (item.taskId && blockedQueueTaskIdsRef.current.has(item.taskId)) return false
      if (item.taskId) {
        return (
          !runningTaskIds.has(item.taskId) &&
          !dispatchingTaskIdsRef.current.has(item.taskId)
        )
      }
      // A draft's task id is minted by runPrompt; only the visible tab can
      // receive that id and turn its draft into a task tab.
      if (!item.tabId || dispatchingTabIdsRef.current.has(item.tabId)) return false
      return item.tabId === activeTabIdRef.current && item.cwd === cwdRef.current
    })
    if (nextIdx < 0) return
    const next = queuedMessages[nextIdx]
    setQueuedMessages((prev) => prev.filter((m) => m.id !== next.id))
    if (next.taskId) dispatchingTaskIdsRef.current.add(next.taskId)
    if (next.tabId) dispatchingTabIdsRef.current.add(next.tabId)
    const finish = (): void => {
      if (next.taskId) dispatchingTaskIdsRef.current.delete(next.taskId)
      if (next.tabId) dispatchingTabIdsRef.current.delete(next.tabId)
      setQueueRetryTick((n) => n + 1)
    }
    if (next.taskId) {
      void dispatchQueuedMessage(next).finally(finish)
    } else {
      void send(next.text, next.finalPrompt, {
        mode: next.mode,
        attachments: next.attachments,
        selection: {
          model: next.model,
          reasoningEffort: next.reasoningEffort
        }
      }).finally(finish)
    }
  }, [
    isPreview,
    queuedMessages,
    queuePausedKeys,
    runningTaskIds,
    send,
    dispatchQueuedMessage,
    queueRetryTick,
    activeViewTaskId,
    activeTabId,
    cwd
  ])

  const stop = useCallback(() => {
    const stopTaskId = currentTaskRef.current ?? (isPreview ? activeTabIdRef.current : null)
    setApprovalRequest((prev) => (prev?.taskId === stopTaskId ? null : prev))
    setPendingAskUser((prev) => (prev?.taskId === stopTaskId ? null : prev))
    if (stopTaskId) {
      setStoppingTaskIds((prev) => addTaskId(prev, stopTaskId))
    }
    setNotice('Stop requested. Waiting for agent to safely halt...')
    if (!isPreview) {
      void window.AnyBuff.abort(stopTaskId ? { taskId: stopTaskId } : undefined)
    }
  }, [])

  // Resume an interrupted run from its preserved state (no re-appending the user prompt).
  const resumeRun = useCallback(async () => {
    const info = resumeInfo
    const taskId = currentTaskRef.current
    if (!info || !cwd || !taskId || runningTaskIds.has(taskId)) return
    const runToken = ++nextRunTokenRef.current
    runTokenByTaskRef.current[taskId] = runToken
    runIdByTaskRef.current[taskId] = `starting:${runToken}`
    setRunningTaskIds((prev) => addTaskId(prev, taskId))
    // #22：resume 時重新起算耗時。
    setRunStartedAtByTask((prev) => ({ ...prev, [taskId]: Date.now() }))
    setNotice(null)
    setResumeInfo(null)
    setChatItems((prev) => [...prev, { kind: 'assistant', text: '' }])
    if (isPreview) {
      if (runTokenByTaskRef.current[taskId] === runToken) {
        delete runTokenByTaskRef.current[taskId]
        delete runIdByTaskRef.current[taskId]
        setRunningTaskIds((prev) => removeTaskId(prev, taskId))
        setRunStartedAtByTask((prev) => dropTaskValue(prev, taskId))
        setStoppingTaskIds((prev) => removeTaskId(prev, taskId))
      }
      setNotice('Resume is available in the Electron app (preview mode does not persist run state).')
      return
    }
    try {
      // The main process resolves the best preserved state: the interrupted
      // run's own state, or a fresher mid-turn checkpoint after a crash.
      const result = (await window.AnyBuff.runPrompt({
        cwd,
        prompt: info.prompt,
        resume: true,
        taskId,
        mode: agentMode,
        selection: { mode: agentMode, model: activeModel, reasoningEffort },
        ...(activeModel ? { model: activeModel } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {})
      })) as { ok: boolean; taskId?: string; error?: string; interrupted?: boolean; reason?: string; errorMessage?: string; steeredLeftovers?: { pushId: string; text: string }[] }
      if (!result.ok) {
        setChatItems((prev) => [...prev, { kind: 'system', text: result.error ?? 'Resume failed' }])
      } else if (result.interrupted) {
        setResumeInfo({ prompt: info.prompt, reason: result.reason, errorMessage: result.errorMessage })
      }
      // ADR-30: a resumed run can be steered too — settle its leftovers exactly
      // like send()'s path (retract echo bubbles, requeue undrained texts,
      // pause-if-pending after a Stop) or the steered text is silently dropped.
      handleSteeredLeftovers(
        result.steeredLeftovers,
        result.interrupted === true && result.reason === 'stopped',
        { taskId, tabId: activeTabIdRef.current, cwd }
      )
      void window.AnyBuff.gitBranch(cwd).then(setBranch)
      refreshProjects()
    } catch (err) {
      setChatItems((prev) => [...prev, { kind: 'system', text: String(err) }])
    } finally {
      if (runTokenByTaskRef.current[taskId] === runToken) {
        delete runTokenByTaskRef.current[taskId]
        delete runIdByTaskRef.current[taskId]
        setRunningTaskIds((prev) => removeTaskId(prev, taskId))
        // #22：run 已結束，清除計時起點。
        setRunStartedAtByTask((prev) => dropTaskValue(prev, taskId))
        setStoppingTaskIds((prev) => removeTaskId(prev, taskId))
      }
      setNotice((prev) => (prev && prev.includes('Stop requested') ? null : prev))
    }
  }, [resumeInfo, cwd, runningTaskIds, agentMode, activeModel, reasoningEffort, refreshProjects, handleSteeredLeftovers])

  // Discard the banner; the preserved state simply stays on disk unused.
  const discardResume = useCallback(() => {
    setResumeInfo(null)
  }, [])

  /**
   * #7 對話框草稿記憶: the composer text survives switching conversations or
   * pages and comes back when the user returns — but never leaks into another
   * conversation's input box.
   *
   * Drafts are keyed by conversation id; the fresh-conversation view uses a
   * project-scoped `__new__:<cwd>` key so a new conversation's draft does not
   * follow the user into another project either. The sync effect below mirrors
   * the live prompt into the current key on every render and swaps in the
   * target conversation's draft whenever the view changes — the prompt state
   * read during the swap still belongs to the OLD view (the restore happens
   * inside the same effect run), which is exactly what stashing needs.
   *
   * The draft map/refs themselves are declared with the tab state above so tab
   * close/bind cleanup can reach them.
   */

  useEffect(() => {
    // Zero-tab home: there is no view to stash or restore. Early-returning
    // (instead of writing the empty prompt to a `__new__:` bucket) keeps an
    // already saved draft for a project intact and leaves the pure
    // `composerDraftKey` contract (and its tests) untouched.
    if (!isAndroidShell && !activeTabId) {
      draftKeyRef.current = ''
      return
    }
    // Drafts are keyed per TAB, not per project: two new-chat tabs in the same
    // project must not share (and overwrite) each other's composer text. The
    // Android WebView has one stable tab, so it keeps the pre-tabs
    // project-scoped key (a new chat in the same project restores its draft).
    const key = composerDraftKey({
      activeViewTaskId,
      activeTabId,
      cwd: cwdRef.current,
      isAndroidShell,
    })
    const prevKey = draftKeyRef.current
    draftKeyRef.current = key
    if (prevKey !== key) {
      // View switch: snapshot the LIVE textarea (text + caret + scroll) before
      // React replaces its value, then restore the target tab's own snapshot.
      const live = composerRef.current?.snapshot()
      // An empty prevKey = first mount or a just-closed tab: there is no old
      // view to stash, but the target tab still needs its draft restored.
      if (prevKey) {
        const prevText = live?.text ?? promptRef.current
        if (isComposerTextEmpty(prevText)) {
          draftsRef.current.delete(prevKey)
        } else {
          draftsRef.current.set(
            prevKey,
            createComposerDraft(
              prevText,
              live?.selectionStart ?? prevText.length,
              live?.selectionEnd ?? prevText.length,
              live?.scrollTop ?? 0
            )
          )
        }
        const session: ComposerSession = {
          attachments: attachmentsRef.current,
          interviewArmed: interviewArmedRef.current,
          bashResults: pendingBashRef.current,
        }
        if (isComposerSessionEmpty(session)) composerSessionsRef.current.delete(prevKey)
        else composerSessionsRef.current.set(prevKey, session)
      }
      const next = draftsRef.current.get(key) ?? EMPTY_COMPOSER_DRAFT
      const nextSession = composerSessionsRef.current.get(key) ?? emptyComposerSession()
      setAttachments(nextSession.attachments)
      attachmentsRef.current = nextSession.attachments
      setInterviewArmed(nextSession.interviewArmed)
      pendingBashRef.current = nextSession.bashResults
      setPrompt(next.text)
      pendingComposerRestoreRef.current = { draft: next, focus: live?.focused ?? false }
      // Signal even when both drafts share the same text: the caret/scroll still
      // need restoring after the value commits.
      setComposerRestoreSignal((n) => n + 1)
    } else {
      // Same view: keep the stored text in lockstep. The caret is snapshotted
      // lazily at the next switch (no per-keystroke DOM read).
      const existing = draftsRef.current.get(key)
      if (isComposerTextEmpty(promptRef.current)) {
        if (existing) draftsRef.current.delete(key)
      } else if (!existing || existing.text !== promptRef.current) {
        draftsRef.current.set(
          key,
          createComposerDraft(
            promptRef.current,
            existing?.selectionStart,
            existing?.selectionEnd,
            existing?.scrollTop
          )
        )
      }
    }
  })

  // Apply the restored caret/scroll AFTER the new draft's value is on the DOM.
  // The composer's auto-grow effect is a child effect, so it runs first.
  useEffect(() => {
    if (composerRestoreSignal === 0) return
    const pending = pendingComposerRestoreRef.current
    if (!pending) return
    pendingComposerRestoreRef.current = null
    composerRef.current?.restore(pending.draft, { focus: pending.focus })
  }, [composerRestoreSignal])

  const newTask = useCallback(() => {
    // Only resets the VIEW — any active run keeps going in the background and
    // its conversation stays fully persisted in the main-process session store.
    // The prompt is NOT cleared here: the draft-sync effect stashes the old
    // view's text and restores the fresh-conversation draft for this project.
    viewLoadSeqRef.current += 1
    setChatItems([])
    autoScrollRef.current = true
    setEvents([])
    changedFilesRef.current = []
    accumulatedFileChangesRef.current = []
    setTokenUsage(null)
    setHistoryTask(null)
    setResumeInfo(null)
    setViewTask(null)
  }, [setViewTask])

  /**
   * Leave the tab strip empty and show the minimal welcome page (desktop only).
   *
   * Shared by "closed the last tab" and "removed the last project": both must
   * end in exactly the same state. Runs in the background keep going (ADR-38) —
   * their approval / ask_user prompts still render on the home page.
   *
   * Preconditions on the CALLER: the tab strip is already emptied AND queued
   * messages for any discarded draft tab are already dropped (both current
   * callers do; `closeWorkspaceTab` drops a draft's queue items,
   * `onRemoveProject` filters the removed project's cwd/task ids). The
   * defensive re-clear below discards leftover drafts but deliberately not
   * queue items, so it must stay a backstop, not the primary path.
   *
   * Deliberately does NOT call `window.AnyBuff.saveCwd`: the host must keep the
   * last-opened project so a restart still bootstraps its New Task tab.
   */
  const enterZeroTabHome = useCallback(() => {
    // Cancel any in-flight snapshot / project lookup from the tab being left.
    viewLoadSeqRef.current += 1
    // Both callers already emptied the strip before arriving here; enforce the
    // "zero tabs" guarantee defensively so it cannot drift into a no-active-tab
    // strip if a future caller forgets.
    if (workspaceTabsRef.current.length > 0) {
      workspaceTabsRef.current.forEach(discardTabDraft)
      workspaceTabsRef.current = []
      setWorkspaceTabs([])
    }
    setActiveTabId(null)
    activeTabIdRef.current = null
    // Stop the draft-sync effect from writing the old text back into the map,
    // and clear the live composer state so nothing survives on the home page.
    draftKeyRef.current = ''
    pendingComposerRestoreRef.current = null
    setPrompt('')
    setAttachments([])
    attachmentsRef.current = []
    setInterviewArmed(false)
    interviewArmedRef.current = false
    pendingBashRef.current = []
    // Blank the view: no project name / branch, no floating panels.
    setCwd(null)
    cwdRef.current = null
    setPreviewFile(null)
    setFileMenu(null)
    setProjectMenuOpen(false)
    setNotice(null)
    // Land with the sidebar open: the home's only exits (New Task, project
    // history) live there, so the user should not have to reopen it by hand.
    // That includes a narrow window, where the drawer pushes (does not overlay)
    // the welcome and its close button is one click away. Closes the right
    // drawer like toggleLeft; Android keeps its implicit single-tab layout
    // untouched.
    if (!isAndroidShell) {
      setLeftOpen(true)
      if (
        typeof window.matchMedia !== 'undefined' &&
        window.matchMedia('(max-width: 640px)').matches
      ) {
        setRightOpen(false)
      }
    }
    newTask()
  }, [discardTabDraft, isAndroidShell, newTask])

  // Clicking Revert opens an in-app confirmation instead of blocking window.confirm.
  const requestRevert = useCallback(() => {
    // Find the last user message — the exchange being undone.
    let lastUserIdx = -1
    let lastUserText = ''
    for (let i = chatItems.length - 1; i >= 0; i--) {
      const item = chatItems[i]
      if (item.kind === 'user') {
        lastUserIdx = i
        lastUserText = item.text
        break
      }
    }
    const files = [...new Set(changedFilesRef.current)]
    if (files.length === 0 && lastUserIdx < 0) {
      setNotice('No file changes detected in this conversation.')
      return
    }
    setPendingRevert({ files, lastUserIdx, lastUserText })
  }, [chatItems])

  const confirmRevert = useCallback(async () => {
    const pending = pendingRevert
    setPendingRevert(null)
    if (!pending || !cwd) return
    // Revert rewrites the visible transcript/run state: any snapshot still in
    // flight belongs to the pre-revert conversation and must not win.
    viewLoadSeqRef.current += 1
    const { files, lastUserIdx, lastUserText } = pending
    // Update the UI immediately: drop the exchange and put the original message
    // back into the composer (unsent) so the user can edit it right away.
    if (lastUserIdx >= 0) {
      setChatItems((prev) => prev.slice(0, lastUserIdx))
      setPrompt(lastUserText)
    }
    setEvents([])
    changedFilesRef.current = []
    accumulatedFileChangesRef.current = []
    if (currentTaskRef.current) {
      setFollowupsByTask((prev) => dropTaskValue(prev, currentTaskRef.current))
    }
    setHistoryTask(null)
    setResumeInfo(null)
    // Undo the file changes in parallel so a large exchange doesn't stall the UI.
    let okCount = 0
    const errors: string[] = []
    if (!isPreview) {
      if (files.length > 0) setNotice(`Reverting ${files.length} file(s)…`)
      const results = await Promise.all(
        files.map(async (f) => {
          const res = (await window.AnyBuff.gitRevert({ cwd, file: f })) as { ok: boolean; error?: string }
          return { f, res }
        })
      )
      for (const { f, res } of results) {
        if (res.ok) okCount++
        else errors.push(`${f}: ${res.error ?? 'failed'}`)
      }
      void window.AnyBuff.gitBranch(cwd).then(setBranch)
    } else {
      okCount = files.length
    }
    setFileStateVersion((v) => v + 1)
    // Persisted history: trim the reverted turn (transcript + SDK run state)
    // so the conversation KEEPS its earlier context. The task record survives —
    // resending the edited message continues this same conversation.
    const taskId = currentTaskRef.current
    if (taskId && !isPreview) {
      if (lastUserText) {
        const res = (await window.AnyBuff.trimTaskLastTurn({ taskId, userText: lastUserText })) as {
          ok: boolean
          error?: string
        }
        if (res?.ok) {
          refreshProjects()
        } else {
          // Turn not found in the persisted state — remove the whole record.
          demoteActiveTabToDraft()
          setViewTask(null)
          setQueuedMessages((prev) => prev.filter((m) => m.taskId !== taskId))
          void window.AnyBuff.deleteTask(taskId)
          refreshProjects()
        }
      } else {
        // No user message to anchor the trim — remove the whole record.
        demoteActiveTabToDraft()
        setViewTask(null)
        setQueuedMessages((prev) => prev.filter((m) => m.taskId !== taskId))
        void window.AnyBuff.deleteTask(taskId)
        refreshProjects()
      }
    }
    if (errors.length > 0) {
      setNotice(`Reverted ${okCount}/${files.length} file(s). ${errors.slice(0, 3).join('; ')}`)
    } else if (files.length > 0) {
      setNotice(`Reverted ${okCount} file(s). Your original message is back in the input box — edit and resend.`)
    } else {
      setNotice('Exchange discarded. Your original message is back in the input box — edit and resend.')
    }
    // Focus the composer so the restored message is immediately editable.
    setFocusSignal((n) => n + 1)
  }, [pendingRevert, cwd, refreshProjects, demoteActiveTabToDraft])

  useEffect(() => {
    if (!pendingRevert) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        setPendingRevert(null)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [pendingRevert])

  /**
   * Gap #14: open the floating preview for a file path. FileTree / Changes
   * panel pass absolute paths; file-changes rows / search results are relative
   * and resolve against cwd.
   *
   * Mobile (≤640px): collapse the right panel when a preview opens. While the
   * panel is showing, the squeezed main column sits under the transparent
   * tap-catcher, so a preview fired now can only have come from inside that
   * panel — closing it hands the full width back to the preview/conversation.
   * Desktop keeps the panel docked (Windows parity).
   */
  const openPreviewByPath = useCallback(
    (path: string, name?: string) => {
      setPreviewFile({ path: resolveProjectPath(cwd, path), name: name ?? basenameOf(path) })
      setFileMenu(null)
      if (typeof window.matchMedia !== 'undefined' && window.matchMedia('(max-width: 640px)').matches) {
        setRightOpen(false)
      }
    },
    [cwd]
  )

  /* ── Gap #14 檔案動作（浮動預覽標頭與右鍵/長按選單共用）── */

  const doRevealFile = useCallback(
    (path: string) => {
      if (isPreview) {
        setNotice('File actions are available in the app only.')
        return
      }
      void window.AnyBuff.revealFile(path).then((res: { ok?: boolean; error?: string } | undefined) => {
        if (!res?.ok) setNotice(res?.error ?? 'Could not reveal the file.')
      })
    },
    [isPreview]
  )

  const doOpenExternal = useCallback(
    (path: string) => {
      if (isPreview) {
        setNotice('File actions are available in the app only.')
        return
      }
      void window.AnyBuff.openPathExternal(path).then((res: { ok?: boolean; error?: string } | undefined) => {
        if (!res?.ok) setNotice(res?.error ?? 'Could not open the file externally.')
      })
    },
    [isPreview]
  )

  const doDownload = useCallback(
    (path: string, name: string) => {
      if (isPreview) {
        setNotice('File actions are available in the app only.')
        return
      }
      void window.AnyBuff
        .saveFileCopy({ path })
        .then((res: { ok?: boolean; canceled?: boolean; path?: string; error?: string } | undefined) => {
          if (!res?.ok) {
            if (!res?.canceled) setNotice(res?.error ?? 'Failed to save the file.')
            return
          }
          setNotice(
            isAndroidShell ? `Saved to Downloads/AnyBuff/${name}` : `Saved a copy: ${res.path ?? name}`
          )
        })
    },
    [isPreview, isAndroidShell]
  )

  /** Open the file action menu at a screen position (menu state stores abs path). */
  const openFileMenu = useCallback(
    (path: string, name: string, x: number, y: number, longPress: boolean) => {
      if (isPreview) return // demo mode has no real shell actions
      setFileMenu({ path: resolveProjectPath(cwd, path), name, x, y, longPress })
    },
    [cwd, isPreview]
  )

  /**
   * Menu item activation. After a long-press the finger-lift click lands on
   * the item under the finger — swallow it (keep the menu open) so it can
   * never trigger an action accidentally. Desktop right-click menus act at
   * once.
   */
  const menuItemAction = useCallback(
    (fn: () => void) => {
      if (fileMenu?.longPress) {
        setFileMenu({ ...fileMenu, longPress: false })
        return
      }
      setFileMenu(null)
      fn()
    },
    [fileMenu]
  )

  // Close the file action menu on an outside press or Escape.
  useEffect(() => {
    if (!fileMenu) return
    const onDown = (): void => setFileMenu(null)
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setFileMenu(null)
    }
    window.addEventListener('pointerdown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('pointerdown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [fileMenu])

  /* ── 對話區右鍵編輯選單（Select All / Copy / Cut / Paste）── */

  const openEditMenu = useCallback(
    (
      x: number,
      y: number,
      target?: { editable?: boolean; msgIndex?: number | null; element?: HTMLElement | null }
    ) => {
      setFileMenu(null)
      const element = target?.element ?? null
      editMenuTargetRef.current = element
      const textInput =
        element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement ? element : null
      editMenuSelectionRef.current = textInput
        ? {
            start: textInput.selectionStart ?? 0,
            end: textInput.selectionEnd ?? 0
          }
        : null
      if (element?.isContentEditable) {
        const selection = window.getSelection()
        editMenuRangeRef.current =
          selection && selection.rangeCount > 0 ? selection.getRangeAt(0).cloneRange() : null
      } else {
        editMenuRangeRef.current = null
      }
      setEditMenu({ x, y, editable: target?.editable ?? false, msgIndex: target?.msgIndex ?? null })
    },
    []
  )

  /** Run an edit-menu command. Select All scopes to the menu's target: the
   *  right-clicked message when one was under the cursor, else the composer
   *  input. Cut/Paste only operate on editable targets (the composer). */
  const runEditCommand = useCallback(
    (cmd: 'copy' | 'cut' | 'paste' | 'selectAll') => {
      const target = editMenu
      const targetEl = editMenuTargetRef.current
      const textInput =
        targetEl instanceof HTMLTextAreaElement || targetEl instanceof HTMLInputElement
          ? targetEl
          : null
      const editable = Boolean(textInput || targetEl?.isContentEditable)
      const selection = editMenuSelectionRef.current
      setEditMenu(null)

      /** Put focus and the captured selection back on the right-clicked
       *  element. The menu buttons deliberately do not take focus
       *  (onMouseDown preventDefault), but keyboard activation still can. */
      const restoreTarget = () => {
        if (!targetEl) return
        targetEl.focus({ preventScroll: true })
        if (textInput) {
          if (selection && textInput.selectionStart !== null) {
            const { start, end } = clampComposerSelection(
              textInput.value,
              selection.start,
              selection.end
            )
            textInput.setSelectionRange(start, end)
          }
        } else if (targetEl.isContentEditable && editMenuRangeRef.current) {
          const sel = window.getSelection()
          sel?.removeAllRanges()
          sel?.addRange(editMenuRangeRef.current)
        }
      }

      if (cmd === 'paste') {
        if (!editable) return
        restoreTarget()
        const insert = (text: string) => {
          // The target may have been closed (or focus moved) while the async
          // clipboard read was pending — never type into a different field.
          if (!targetEl || !targetEl.isConnected || document.activeElement !== targetEl) return
          document.execCommand('insertText', false, text)
        }
        const clipboard = navigator.clipboard
        if (clipboard?.readText) {
          void clipboard.readText().then(insert, () => {})
        } else {
          // Some WebViews expose no async clipboard; this synchronous command
          // is the only fallback (Chromium may reject it without permission).
          document.execCommand('paste')
        }
        return
      }
      if (cmd === 'cut') {
        if (!editable) return
        restoreTarget()
        document.execCommand('cut')
        return
      }
      if (cmd === 'selectAll') {
        const idx = target?.msgIndex
        if (idx != null) {
          // Scope the selection to the right-clicked message row only — not
          // the whole document (which dragged in the title bar, sidebar, …).
          const el = msgRefs.current[idx]
          if (el) {
            const range = document.createRange()
            range.selectNodeContents(el)
            const sel = window.getSelection()
            sel?.removeAllRanges()
            sel?.addRange(range)
          }
          return
        }
        // Menu opened over the composer: select its text.
        if (textInput) {
          restoreTarget()
          if (textInput.selectionStart !== null) textInput.select()
          return
        }
        // Contenteditable target: select its contents, not the whole document.
        if (targetEl?.isContentEditable) {
          const range = document.createRange()
          range.selectNodeContents(targetEl)
          const sel = window.getSelection()
          sel?.removeAllRanges()
          sel?.addRange(range)
        }
        return
      }
      // Copy: editable targets need their selection restored; message text is
      // copied from the document selection the right-click preserved.
      if (editable) restoreTarget()
      const copied = document.execCommand('copy')
      if (!copied) {
        const fallback = textInput
          ? textInput.value.slice(selection?.start ?? 0, selection?.end ?? 0)
          : (window.getSelection()?.toString() ?? '')
        if (fallback) void navigator.clipboard?.writeText(fallback).catch(() => {})
      }
    },
    [editMenu]
  )

  // Close the edit menu on an outside press or Escape.
  useEffect(() => {
    if (!editMenu) return
    const onDown = (): void => setEditMenu(null)
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setEditMenu(null)
    }
    window.addEventListener('pointerdown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('pointerdown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [editMenu])

  const handleCloseSettings = useCallback(() => {
    setShowSettings(false)
    if (!isPreview) {
      void window.AnyBuff.getState().then((state) => {
        const s = (state as { settings: { activeModel: string; reasoningEffort: string; approvalMode: string; providers: UiSettings['providers']; hasProvider?: boolean; reasoningLadders?: Record<string, string[]> } }).settings
        if (s) {
          setHasProvider(Boolean(s.hasProvider))
          setSettings({ providers: s.providers, activeModel: s.activeModel, reasoningEffort: s.reasoningEffort, approvalMode: s.approvalMode, reasoningLadders: s.reasoningLadders ?? {} })
        }
      })
      refreshProjects()
    }
  }, [refreshProjects])

  // ── Android hardware back navigation ─────────────────────────────────
  // Layers ordered by visual stacking (z-order, topmost LAST — pop() scans
  // from the end). The layered modals repeat deliberately: diagnostics sits
  // at z-index 200 OVER the settings modal (z-index 100), and closing the
  // agent wizard drops back into the settings modal that launched it —
  // each repeated entry owns exactly ONE boolean, so one press pops one
  // layer. Kept in a ref so the back probe below stays live for the app's
  // whole life (no re-registration churn as overlays open/close).
  const backLayersRef = useRef<BackPopTarget[]>([])
  backLayersRef.current = [
    // Edge drawers first: they hug the screen edges and can coexist with the
    // right panel (mobile toggles them off on open, but both may be open on
    // wide screens), so the closest-to-content layers pop first.
    { open: leftOpen, close: () => (setLeftOpen(false), true) },
    { open: rightOpen, close: () => (setRightOpen(false), true) },
    // Panel-internal state.
    { open: todoPanelCollapsed, close: () => (setTodoPanelCollapsed(false), true) },
    { open: searchOpen, close: () => (setSearchOpen(false), true) },
    // Full-screen overlays, topmost of the stack last. The settings /
    // diagnostics pair can coexist (diagnostics z-index 200 layers OVER the
    // settings modal at 100) — diagnostics is LATER so it pops first.
    { open: showAgentWizard, close: () => (setShowAgentWizard(false), setShowSettings(true), true) },
    { open: showSettings, close: () => (handleCloseSettings(), true) },
    { open: showDiagnostics, close: () => (setShowDiagnostics(false), true) },
    { open: reviewScopeOpen, close: () => (setReviewScopeOpen(false), true) },
    { open: compactConfirmOpen, close: () => (setCompactConfirmOpen(false), true) },
    { open: exportRequest !== null, close: () => (setExportRequest(null), true) },
    { open: moveRequest !== null, close: () => (setMoveRequest(null), true) },
    { open: pendingRevert !== null, close: () => (setPendingRevert(null), true) },
    { open: previewFile !== null, close: () => (setPreviewFile(null), true) },
    { open: editMenu !== null, close: () => (setEditMenu(null), true) },
    { open: fileMenu !== null, close: () => (setFileMenu(null), true) },
    // Topbar project dropdown (z=200) — transient menu, same tier as the
    // context menus above. The titlebar File/Edit menus are desktop-only
    // (is-webview CSS hides the titlebar) so they need no layer.
    { open: projectMenuOpen, close: () => (setProjectMenuOpen(false), true) },
    // Floor of the stack (Android only): with every overlay closed, a
    // conversation page absorbs the press by switching to the New Task page
    // — the same view the sidebar's New Task button opens, seeded with the
    // conversation's project (the last opened one; newTab falls back to the
    // remembered default). The run keeps going in the background (ADR-38)
    // and its approval / ask-user prompts stay attached to the conversation
    // (hidden on the New Task page, like after tapping New Task). On the
    // New Task page itself this layer is closed, so back there falls through
    // to the system default (dismiss keyboard / exit home) — the exit point.
    { open: isAndroidShell && Boolean(activeTabTaskId), close: () => (newTab(), true) }
    // Deliberately NOT on the back stack: the approval / ask-user banners are
    // blocking prompts (not pages) — hiding them would only orphan the run's
    // pending question. Back on the New Task page (nothing else open) falls
    // through to the system default (dismiss keyboard / exit home), and the
    // run survives.
  ]

  useEffect(() => {
    if (!isAndroidShell) return
    const topOpenIndex = (layers: BackPopTarget[]): number => {
      for (let i = layers.length - 1; i >= 0; i--) {
        if (layers[i].open) return i
      }
      return -1
    }
    ;(window as unknown as { __ANYBUFF_BACK__?: AnyBuffBackProbe }).__ANYBUFF_BACK__ ??= {
      // Dynamic layers (e.g. the markdown image lightbox, rendered inside a
      // memoized message) are opened from the page content and always layer
      // OVER App's own overlays — pop them first.
      canPop: () => hasOverlayBackLayer() || topOpenIndex(backLayersRef.current) >= 0,
      pop: () => {
        if (popOverlayBackLayer()) return true
        const layers = backLayersRef.current
        const i = topOpenIndex(layers)
        // Invariant: ONE boolean flips per press — a duplicate consume
        // (double-fired gesture) can never tear down two layers at once.
        return i >= 0 ? layers[i].close() : false
      }
    }
    return () => {
      delete (window as unknown as { __ANYBUFF_BACK__?: AnyBuffBackProbe }).__ANYBUFF_BACK__
    }
  }, [isAndroidShell])

  const onSettingsSaved = useCallback(
    (saved: { hasProvider: boolean }) => {
      setHasProvider(saved.hasProvider)
      if (!isPreview) {
        void window.AnyBuff.getState().then((state) => {
          const s = (state as { settings: { activeModel: string; reasoningEffort: string; approvalMode: string; providers: UiSettings['providers']; reasoningLadders?: Record<string, string[]> } }).settings
          if (s) {
            setSettings({ providers: s.providers, activeModel: s.activeModel, reasoningEffort: s.reasoningEffort, approvalMode: s.approvalMode, reasoningLadders: s.reasoningLadders ?? {} })
          }
        })
        refreshProjects()
      }
    },
    [refreshProjects]
  )

  /**
   * Composer controls edit the ACTIVE TAB, never the global defaults or another
   * tab. Task tabs also persist the choice on the host so reopening the
   * conversation restores it.
   */
  const updateActiveTabSelection = useCallback(
    (patch: PartialTabSelection) => {
      const tabId = activeTabIdRef.current
      const tabs = workspaceTabsRef.current
      const tab = tabId ? tabs.find((item) => item.id === tabId) : undefined
      if (!tab) return
      const fallback: TabSelection = {
        mode: 'default',
        model: resolveDefaultMainModel(
          settingsRef.current.providers,
          settingsRef.current.activeModel
        ),
        reasoningEffort: settingsRef.current.reasoningEffort,
      }
      const current = resolveTabSelection(tab.selection, fallback)
      let next = mergeTabSelection(current, fallback, patch)
      // A model change can invalidate the old rung (e.g. DeepSeek → GPT).
      // Keep the visible value truthful by dropping back to `default`.
      if (patch.model !== undefined) {
        next = clampTabReasoningEffort(
          next,
          getReasoningOptionsForModel(
            next.model,
            settingsRef.current.reasoningLadders ?? {}
          )
        )
      }
      if (sameTabSelection(current, next)) return
      const nextTabs = tabs.map((item) =>
        item.id === tab.id ? { ...item, selection: next } : item
      )
      workspaceTabsRef.current = nextTabs
      setWorkspaceTabs(nextTabs)
      newTabSelectionRef.current = next
      if (tab.taskId && !isPreview) {
        void window.AnyBuff
          .setTaskSelection({ taskId: tab.taskId, selection: next })
          .then((res) => {
            const saved = res as { ok?: boolean; error?: string }
            if (saved?.ok === false) {
              console.warn('[anybuff] task selection not persisted:', saved.error)
            }
          })
          .catch((err) => console.warn('[anybuff] task selection not persisted:', err))
      }
    },
    [isPreview]
  )

  const onModelChange = useCallback(
    (model: string) => updateActiveTabSelection({ model }),
    [updateActiveTabSelection]
  )

  const onReasoningChange = useCallback(
    (reasoningEffort: string) => updateActiveTabSelection({ reasoningEffort }),
    [updateActiveTabSelection]
  )

  const onAgentModeChange = useCallback(
    (mode: AgentMode) => updateActiveTabSelection({ mode }),
    [updateActiveTabSelection]
  )

  // #17 保險絲: persist the per-run step cap / cost mode whenever changed.
  const persistRunGuardrails = useCallback((steps: number, mode: 'normal' | 'max' | 'lite') => {
    if (isPreview) return
    void window.AnyBuff.saveSettings({
      providers: settingsRef.current.providers,
      activeModel: resolveDefaultMainModel(
        settingsRef.current.providers,
        settingsRef.current.activeModel
      ),
      reasoningEffort: settingsRef.current.reasoningEffort,
      approvalMode: settingsRef.current.approvalMode,
      apiKeys: {},
      deleteKeys: [],
      maxAgentSteps: steps,
      costMode: mode
    })
  }, [isPreview])

  const onMaxAgentStepsChange = useCallback((steps: number) => {
    setMaxAgentSteps(steps)
    persistRunGuardrails(steps, costModeRef.current)
  }, [persistRunGuardrails])

  const onCostModeChange = useCallback((mode: 'normal' | 'max' | 'lite') => {
    setCostMode(mode)
    persistRunGuardrails(maxAgentStepsRef.current, mode)
  }, [persistRunGuardrails])

  /**
   * Attach-time commit (ADR-44): `attachmentsRef` is written synchronously so
   * two async ingests finishing in the same tick stay first-come-first-served
   * (the render-assigned mirror alone would let the second one clobber the first).
   */
  const commitAttachments = useCallback((add: (prev: Attachment[]) => Attachment[]) => {
    const next = add(attachmentsRef.current)
    if (next === attachmentsRef.current) return
    attachmentsRef.current = next
    setAttachments(next)
  }, [])

  /**
   * ADR-44 single encoding point: normalize image bytes, apply the per-message
   * budget, then commit. `path` is only set for path-backed attachments —
   * pasted images get a unique `clipboard:<counter>` key. Capturing the draft
   * key + cwd up front keeps a slow decode from landing in another tab.
   */
  const ingestImageAttachments = useCallback(
    async (
      entries: {
        bytes: Uint8Array
        name: string
        /** OS/clipboard declared type — logged only, magic bytes decide. */
        declaredMime?: string
        path?: string
        isRelative?: boolean
      }[]
    ) => {
      if (entries.length === 0) return
      const ingestDraftKey = draftKeyRef.current
      const ingestCwd = cwdRef.current
      const prepared: Attachment[] = []
      let rejected = 0
      for (const entry of entries) {
        const known = [...attachmentsRef.current, ...prepared]
        // A duplicate of an already-attached file is a silent no-op. This check
        // must come BEFORE the budget pre-flight: re-dropping the same images
        // at the 8-image cap must not report a bogus budget rejection.
        if (entry.path) {
          const entryKey = attachmentAbsPath(
            { path: entry.path, isRelative: entry.isRelative ?? false },
            ingestCwd
          )
          if (known.some((a) => attachmentAbsPath(a, ingestCwd) === entryKey)) continue
        }
        // Cheap pre-flight: never decode/encode an image the 8-image cap will
        // reject anyway (nine large screenshots used to be fully re-encoded
        // before six of them were thrown away). The exact char budget still
        // runs on the finished bytes below.
        const preflight = checkMessageBudget(known, { base64Chars: 0, isImage: true })
        if (!preflight.ok) {
          rejected += 1
          continue
        }
        const normalized = await normalizeImageBytes(entry.bytes, entry.name, {
          declaredMime: entry.declaredMime
        })
        prepared.push({
          path: entry.path ?? `clipboard:${++clipboardSeqRef.current}`,
          name: entry.name,
          isDir: false,
          isRelative: entry.isRelative ?? false,
          isImage: true,
          ...(normalized.ok
            ? {
                mediaType: normalized.mediaType,
                base64Chars: normalized.base64Chars,
                previewUrl: normalized.previewUrl
              }
            : { skipReason: normalized.code })
        })
      }
      if (draftKeyRef.current !== ingestDraftKey || cwdRef.current !== ingestCwd) {
        console.warn('[anybuff-image] attach discarded: the active draft changed while normalizing')
        setNotice('Images were not attached — the conversation changed while they were being prepared.')
        return
      }
      // Exact budget pass on the normalized bytes. Deliberately side-effect
      // free: the commit callback below must stay a pure list transform.
      const accepted: Attachment[] = []
      for (const attachment of prepared) {
        const known = [...attachmentsRef.current, ...accepted]
        const key = attachmentAbsPath(attachment, ingestCwd)
        if (known.some((a) => attachmentAbsPath(a, ingestCwd) === key)) continue
        const budget = checkMessageBudget(known, {
          base64Chars: attachment.base64Chars ?? 0,
          isImage: Boolean(attachment.isImage),
          skipReason: attachment.skipReason
        })
        if (!budget.ok) {
          rejected += 1
          continue
        }
        accepted.push(attachment)
      }
      if (accepted.length > 0) {
        commitAttachments((prev) =>
          appendUniqueAttachments(prev, accepted, (att) => attachmentAbsPath(att, ingestCwd))
        )
      }
      if (rejected > 0) {
        setNotice(
          `Image not attached — a message carries at most ${VISION_IMAGE_SPEC.maxImagesPerMessage} images ` +
            `within ${VISION_IMAGE_SPEC.maxMessageBase64Chars.toLocaleString()} base64 characters.`
        )
      }
    },
    [commitAttachments]
  )

  // Attachments (dialog picker + drag & drop both land here as absolute paths)
  const onAttachFilesPaths = useCallback(
    async (paths: string[]) => {
      if (isPreview) {
        // No preload bridge in browser preview — attach by display name only.
        commitAttachments((prev) =>
          appendUniqueAttachments(
            prev,
            paths.map((p) => ({ path: p, name: basenameOf(p), isDir: false, isRelative: true }))
          )
        )
        return
      }
      // Refs, not `cwd` deps: these callbacks stay stable, and the checks below
      // still catch a tab switch or project retarget while files are read.
      const ingestDraftKey = draftKeyRef.current
      const ingestCwd = cwdRef.current
      let failed = 0
      const plain: Attachment[] = []
      const images: { bytes: Uint8Array; name: string; path: string }[] = []
      for (const p of paths) {
        const imageKind = classifyImageExtension(p)
        if (imageKind === 'unsupported-heic' || imageKind === 'unsupported-tiff') {
          // Short-circuit BEFORE readFileData: the host would answer `binary`
          // (or `too-large`) and the structured chip would never show.
          plain.push({
            path: p,
            name: basenameOf(p),
            isDir: false,
            isRelative: false,
            isImage: true,
            skipReason:
              imageKind === 'unsupported-heic' ? 'image-unsupported-heic' : 'image-unsupported-tiff'
          })
          continue
        }
        if (imageKind === 'supported') {
          if (attachmentsRef.current.some((a) => attachmentAbsPath(a, ingestCwd) === p)) continue
          // A rejected IPC/WS read (host died mid-drop) becomes a structured
          // chip below instead of an unhandled rejection (ADR-44: never silent).
          const res = await readFileDataOrNull(p)
          if (!res?.ok || !res.base64) {
            if (!res) setNotice('Image not attached — the host did not respond.')
            plain.push({
              path: p,
              name: basenameOf(p),
              isDir: false,
              isRelative: false,
              isImage: true,
              skipReason: res?.code === 'too-large' ? 'image-too-large' : 'image-invalid'
            })
            continue
          }
          // `readFileData` already enforced its 8 MiB image ceiling (Gap #14);
          // no second constant here.
          images.push({ bytes: base64ToBytes(res.base64), name: basenameOf(p), path: p })
          continue
        }
        const info = await pathInfoOrNull(p)
        if (info?.ok) {
          plain.push({ path: p, name: info.name ?? basenameOf(p), isDir: Boolean(info.isDir), isRelative: false })
        } else {
          failed += 1
        }
      }
      if (draftKeyRef.current !== ingestDraftKey || cwdRef.current !== ingestCwd) {
        console.warn('[anybuff-image] attach discarded: the active draft changed while reading files')
        setNotice('Files were not attached — the conversation changed while they were being prepared.')
        return
      }
      if (failed > 0) setNotice(`${failed} file(s) could not be attached.`)
      if (plain.length > 0) commitAttachments((prev) => appendUniqueAttachments(prev, plain))
      await ingestImageAttachments(images)
    },
    [commitAttachments, ingestImageAttachments, isPreview]
  )

  const onAttachFiles = useCallback(async () => {
    if (isPreview) {
      commitAttachments((prev) =>
        appendUniqueAttachments(prev, [
          { path: 'src/calculator.js', name: 'calculator.js', isDir: false, isRelative: true }
        ])
      )
      return
    }
    const paths = (await window.AnyBuff.selectFiles()) as string[]
    if (paths.length > 0) await onAttachFilesPaths(paths)
  }, [commitAttachments, onAttachFilesPaths, isPreview])

  const onAttachFilesPath = useCallback(
    async (relPath: string) => {
      const imageKind = classifyImageExtension(relPath)
      if (imageKind === 'not-image') {
        commitAttachments((prev) =>
          prev.some((a) => a.path === relPath)
            ? prev
            : [...prev, { path: relPath, name: basenameOf(relPath), isDir: false, isRelative: true }]
        )
        return
      }
      if (imageKind === 'unsupported-heic' || imageKind === 'unsupported-tiff') {
        const skipReason: ImageSkipCode =
          imageKind === 'unsupported-heic' ? 'image-unsupported-heic' : 'image-unsupported-tiff'
        commitAttachments((prev) =>
          prev.some((a) => a.path === relPath)
            ? prev
            : [
                ...prev,
                {
                  path: relPath,
                  name: basenameOf(relPath),
                  isDir: false,
                  isRelative: true,
                  isImage: true,
                  skipReason
                }
              ]
        )
        return
      }
      // Project-relative @-menu image: read + normalize, but KEEP the relative
      // path — an absolute one would break buildFinalPrompt's mention dedupe
      // and re-emit the same file as an [unreadable] text attachment.
      const ingestDraftKey = draftKeyRef.current
      const ingestCwd = cwdRef.current
      const absolute = resolveProjectPath(ingestCwd, relPath)
      // Re-picking an already-attached image must not re-read/re-decode it.
      if (attachmentsRef.current.some((a) => attachmentAbsPath(a, ingestCwd) === absolute)) return
      const res = await readFileDataOrNull(absolute)
      if (!res?.ok || !res.base64) {
        if (!res) setNotice('Image not attached — the host did not respond.')
        commitAttachments((prev) =>
          prev.some((a) => a.path === relPath)
            ? prev
            : [
                ...prev,
                {
                  path: relPath,
                  name: basenameOf(relPath),
                  isDir: false,
                  isRelative: true,
                  isImage: true,
                  skipReason: res?.code === 'too-large' ? 'image-too-large' : 'image-invalid'
                }
              ]
        )
        return
      }
      if (draftKeyRef.current !== ingestDraftKey || cwdRef.current !== ingestCwd) {
        console.warn('[anybuff-image] attach discarded: the active draft changed while reading the image')
        setNotice('Image not attached — the conversation changed while it was being read.')
        return
      }
      await ingestImageAttachments([
        { bytes: base64ToBytes(res.base64), name: basenameOf(relPath), path: relPath, isRelative: true }
      ])
    },
    [commitAttachments, ingestImageAttachments]
  )

  /** ADR-44: dropped Files without a filesystem path (Android WebView / browser
   *  preview) join the same bytes entry as clipboard paste. */
  const onAttachImageFiles = useCallback(
    async (files: File[]) => {
      if (files.length === 0) return
      if (isPreview) {
        await onAttachFilesPaths(files.map((file) => file.name))
        return
      }
      const entries: { bytes: Uint8Array; name: string; declaredMime: string }[] = []
      for (const file of files) {
        if (!file.type.startsWith('image/')) continue
        try {
          entries.push({
            bytes: new Uint8Array(await file.arrayBuffer()),
            name: file.name || 'dropped-image',
            declaredMime: file.type
          })
        } catch (error) {
          // The drag source vanished mid-drop: keep it as a visible skip chip
          // instead of rejecting the whole (un-awaited) callback.
          console.warn(`[anybuff-image] read failed name=${file.name || 'dropped-image'}:`, error)
          entries.push({
            bytes: new Uint8Array(0),
            name: file.name || 'dropped-image',
            declaredMime: file.type
          })
        }
      }
      await ingestImageAttachments(entries)
    },
    [ingestImageAttachments, isPreview, onAttachFilesPaths]
  )

  const onRemoveAttachment = useCallback(
    (path: string) => {
      // `commitAttachments` (not a bare setAttachments) so an async image ingest
      // finishing in the same tick cannot re-add the attachment just removed.
      commitAttachments((prev) => {
        const next = prev.filter((a) => a.path !== path)
        return next.length === prev.length ? prev : next
      })
    },
    [commitAttachments]
  )

  /**
   * #4 圖片附件／剪貼簿貼圖: the composer hands over raw bytes and App is the
   * single normalize + budget gate (ADR-44). Every paste gets a unique
   * `clipboard:<counter>` key, so two screenshots both named `image.png` both
   * survive (name-based dedupe used to drop the second one silently).
   */
  const onPasteImages = useCallback(
    (images: { bytes: Uint8Array; name: string; declaredMime: string }[]) => {
      void ingestImageAttachments(
        images.map((image) => ({
          bytes: image.bytes,
          name: image.name,
          declaredMime: image.declaredMime
        }))
      )
    },
    [ingestImageAttachments]
  )

  // Right panel tab
  const onRightTab = useCallback((tab: RightTab) => {
    setRightTab(tab)
  }, [])

  // Debounced cross-task history search
  useEffect(() => {
    if (!searchQuery.trim()) {
      setHistoryResults([])
      return
    }
    const q = searchQuery.trim().toLowerCase()
    const timer = setTimeout(async () => {
      if (isPreview) {
        // Preview mode: search through preview projects' tasks (user and assistant only)
        const out: SearchResult[] = []
        for (const proj of projects) {
          for (const t of proj.tasks ?? []) {
            const msgs = (t.messages ?? []) as { kind?: string; text?: string }[]
            msgs.forEach((msg, idx) => {
              if (msg.kind !== 'user' && msg.kind !== 'assistant') return
              const rawText = msg.text || ''
              const text = rawText.replace(/\s+/g, ' ')
              const matchIdx = text.toLowerCase().indexOf(q)
              if (matchIdx >= 0) {
                const start = Math.max(0, matchIdx - 20)
                const snippet =
                  (start > 0 ? '...' : '') + text.slice(start, start + 100) + (start + 100 < text.length ? '...' : '')
                out.push({
                  index: idx,
                  kind: msg.kind === 'user' ? 'Msg' : 'AI',
                  text: snippet,
                  taskId: t.id,
                  taskPrompt: taskTitle(t),
                  projectPath: proj.path,
                  projectName: proj.name,
                  key: `prev-hist-${t.id}-${idx}`
                })
              }
            })
          }
        }
        setHistoryResults(out)
        return
      }

      try {
        const raw = (await window.AnyBuff.searchHistory(q)) as {
          taskId: string
          taskPrompt: string
          projectPath: string
          projectName: string
          messageIndex: number
          kind: 'user' | 'assistant'
          snippet: string
          createdAt: number
        }[]
        const out: SearchResult[] = (raw ?? []).map((r) => ({
          index: r.messageIndex,
          kind: r.kind === 'user' ? 'Msg' : 'AI',
          text: r.snippet,
          taskId: r.taskId,
          taskPrompt: r.taskPrompt,
          projectPath: r.projectPath,
          projectName: r.projectName,
          key: `hist-${r.taskId}-${r.messageIndex}`
        }))
        setHistoryResults(out)
      } catch {
        setHistoryResults([])
      }
    }, 200)

    return () => clearTimeout(timer)
  }, [searchQuery, projects])

  // Search chat messages (user & assistant across history and current conversation) AND file names
  const searchResults = useMemo<SearchResult[]>(() => {
    if (!searchQuery.trim()) return []
    const q = searchQuery.toLowerCase()
    const out: SearchResult[] = []

    // 1. Search current in-memory conversation (user and assistant only)
    chatItems.forEach((item, i) => {
      if (item.kind === 'user' || item.kind === 'assistant') {
        const rawText = item.text || ''
        const text = rawText.replace(/\s+/g, ' ')
        const matchIdx = text.toLowerCase().indexOf(q)
        if (matchIdx >= 0) {
          const start = Math.max(0, matchIdx - 20)
          const snippet =
            (start > 0 ? '...' : '') + text.slice(start, start + 100) + (start + 100 < text.length ? '...' : '')
          out.push({
            index: i,
            kind: item.kind === 'user' ? 'Msg' : 'AI',
            text: snippet,
            taskId: currentTaskRef.current ?? undefined,
            taskPrompt: historyTask?.title ?? undefined,
            projectPath: cwd ?? undefined,
            projectName: projectName || undefined,
            key: `current-${i}`
          })
        }
      }
    })

    // 2. Include historical search results (excluding the active current task to prevent duplicates)
    const activeTaskId = currentTaskRef.current
    for (const hr of historyResults) {
      if (activeTaskId && hr.taskId === activeTaskId) continue
      out.push(hr)
    }

    // 3. Also search file names
    fileCandidates.forEach((f) => {
      if (f.toLowerCase().includes(q)) out.push({ index: -1, kind: 'File', text: f, key: `file-${f}` })
    })
    return out
  }, [searchQuery, chatItems, historyResults, fileCandidates, historyTask, cwd, projectName])

  const onOpenProject = useCallback(
    async (path: string, opts?: { keepViewRequest?: boolean }) => {
      // Compare against the REF, not a render snapshot: the zero-tab home clears
      // `cwd` and a caller may immediately reopen the same project in the same
      // tick — a stale closure `cwd` would wrongly refuse that open.
      if (path === cwdRef.current) return
      if (isPreview) {
        // Browser demo: no host to persist to or query — move the demo view
        // only, so picking a project from the topbar menu still switches the
        // app instead of stranding a new tab on the welcome screen.
        cwdRef.current = path
        setCwd(path)
        setLastProjectPath(path)
        lastProjectPathRef.current = path
        return
      }
      // A task re-attach owns the sequence token itself; a standalone project
      // switch invalidates any snapshot that is still in flight.
      if (!opts?.keepViewRequest) viewLoadSeqRef.current += 1
      const projectSeq = viewLoadSeqRef.current
      // Switching projects only changes the view — a running task keeps going
      // in the background and its history stays persisted in the main process.
      cwdRef.current = path
      setCwd(path)
      setLastProjectPath(path)
      lastProjectPathRef.current = path
      // Persist the new project as the last-used one so a restart reopens it
      // instead of a stale/deleted folder (see the host-side cwd self-heal).
      void window.AnyBuff.saveCwd(path)
      void window.AnyBuff.touchProject(path)
      autoScrollRef.current = true
      setChatItems([])
      setEvents([])
      changedFilesRef.current = []
      accumulatedFileChangesRef.current = []
      setTokenUsage(null)
      setPreviewFile(null)
      setFileMenu(null)
      setHistoryTask(null)
      setResumeInfo(null)
      setViewTask(null)
      setProjectMenuOpen(false)
      setNotice(null)
      const pname = (await window.AnyBuff.projectName(path)) as string
      // A slower project-name lookup from a tab the user already left must not
      // relabel the newer project.
      if (viewLoadSeqRef.current === projectSeq) setProjectName(pname)
    },
    [setViewTask]
  )

  const onOpenTask = useCallback(
    async (project: ProjectRecord, task: TaskRecord) => {
      // Every re-attach owns a token from the moment it starts: a slow project
      // switch or snapshot from a tab the user already left must never
      // overwrite the newer view.
      const loadSeq = ++viewLoadSeqRef.current
      await onOpenProject(project.path, { keepViewRequest: true })
      if (viewLoadSeqRef.current !== loadSeq) return
      // Reset first: same-project switches skip onOpenProject's early return, so
      // a stale count from the previous task must never gate /compact below.
      setTokenUsage(null)
      const selectionFallback: TabSelection = {
        mode: 'default',
        model: resolveDefaultMainModel(
          settingsRef.current.providers,
          settingsRef.current.activeModel
        ),
        reasoningEffort: settingsRef.current.reasoningEffort,
      }
      // Apply the sidebar's persisted selection immediately; the full snapshot
      // below may refine it if the host has newer values.
      if (task.selection) updateTabSelectionForTask(task.id, task.selection)
      // If the user edits a selector while the snapshot is in flight, the late
      // host copy must not overwrite that newer choice.
      const selectionBeforeView = resolveTabSelection(
        workspaceTabsRef.current.find((tab) => tab.taskId === task.id)?.selection,
        selectionFallback
      )
      // Attachments/interview/bash context belong to the TAB's composer session;
      // the draft-sync effect swaps them in after the view id flips.
      if (isPreview) {
        setViewTask(task.id)
        setChatItems((task.messages ?? []) as ChatItem[])
        setHistoryTask({ id: task.id, title: taskTitle(task) })
        // No setPrompt('') — the draft-sync effect restores this
        // conversation's saved draft (and stashes the previous view's text).
        return
      }
      setHistoryTask({ id: task.id, title: taskTitle(task) })
      try {
        // Re-attach = load the full snapshot (transcript + status + resume info)
        // from the main-process session store. The event gate opens only AFTER
        // the snapshot lands so live deltas apply on top of it, never under it.
        const view = (await window.AnyBuff.getTaskView(task.id)) as {
          ok: boolean
          transcript?: ChatItem[]
          status?: string
          canResume?: boolean
          resumeReason?: string
          resumeErrorMessage?: string
          contextTokenCount?: number
          contextWindowTokensByMode?: Partial<Record<AgentMode, number>>
          selection?: PartialTabSelection
        }
        if (viewLoadSeqRef.current !== loadSeq) return
        const selectionAfterLoad = resolveTabSelection(
          workspaceTabsRef.current.find((tab) => tab.taskId === task.id)?.selection,
          selectionFallback
        )
        if (view.selection && sameTabSelection(selectionBeforeView, selectionAfterLoad)) {
          updateTabSelectionForTask(task.id, view.selection)
        }
        // #21 完成時間戳：歷史 transcript 以 updatedAt（完成）／createdAt（建立）補上 ts。
        const transcript = ((view.ok ? view.transcript ?? [] : []) as (ChatItem & { createdAt?: number; updatedAt?: number })[])
        const items = transcript.map((m) => {
          const ts = m.updatedAt ?? m.createdAt
          if (ts && (m.kind === 'user' || m.kind === 'assistant')) {
            return { ...m, ts }
          }
          return m
        }) as ChatItem[]
        setChatItems(items)
        setViewTask(task.id)
        // Hydrate the context reading from the persisted run state: without it a
        // reopened conversation shows 0/0 and `/compact` stays disabled until a
        // new run emits its first `context_window` event.
        if (typeof view.contextTokenCount === 'number') {
          const viewMode = resolveTabSelection(
            workspaceTabsRef.current.find((tab) => tab.taskId === task.id)?.selection,
            selectionFallback
          ).mode
          setTokenUsage({
            used: view.contextTokenCount,
            max: view.contextWindowTokensByMode?.[viewMode] ?? 0,
          })
        }
        if (view.ok && view.canResume && view.status !== 'running') {
          setResumeInfo({
            prompt: task.prompt,
            reason: view.resumeReason ?? 'error',
            errorMessage: view.resumeErrorMessage
          })
        } else {
          setResumeInfo(null)
        }
      } catch (err) {
        if (viewLoadSeqRef.current !== loadSeq) return
        // A malformed or legacy conversation must never white-screen the app:
        // surface the failure in the chat view so it stays navigable.
        console.error('[anybuff] failed to load conversation snapshot', task.id, err)
        setChatItems([{ kind: 'system', text: `Failed to load this conversation: ${String(err)}` }])
        setViewTask(task.id)
        setResumeInfo(null)
      }
      // No setPrompt('') — the draft-sync effect swaps in this conversation's
      // draft when the view id flips (per-conversation composer memory).
    },
    [onOpenProject, setViewTask, updateTabSelectionForTask]
  )

  /**
   * Switch the visible conversation to an existing tab. Task tabs reattach to
   * the host session (transcript + live run status); draft tabs just reset the
   * view. The host remains the single source of truth in both cases.
   */
  const activateWorkspaceTab = useCallback(
    async (tab: WorkspaceTab) => {
      if (!tab || tab.id === activeTabIdRef.current) return
      setActiveTabId(tab.id)
      // Mirror the selection immediately: batched close() calls in the same
      // tick must see which tab is active, not the previous render's value.
      activeTabIdRef.current = tab.id
      if (tab.taskId) {
        const project =
          projectsRef.current.find((p) => p.path === tab.projectPath && p.tasks.some((t) => t.id === tab.taskId)) ??
          projectsRef.current.find((p) => p.tasks.some((t) => t.id === tab.taskId))
        const task = project?.tasks.find((t) => t.id === tab.taskId)
        const projectForView: ProjectRecord | null =
          project ??
          (tab.projectPath ? { path: tab.projectPath, name: basenameOf(tab.projectPath), tasks: [] } : null)
        if (!projectForView) return
        // A task opened moments ago may not be in the refreshed sidebar list
        // yet — getTaskView only needs the id, so a synthetic record is enough.
        const taskForView: TaskRecord =
          task ?? { id: tab.taskId, prompt: tab.title, createdAt: Date.now() }
        await onOpenTask(projectForView, taskForView)
        return
      }
      // Draft tab: move to its project first (if different), then blank the view.
      if (tab.projectPath && tab.projectPath !== cwdRef.current) {
        await onOpenProject(tab.projectPath)
      }
      // The user may have picked another tab while the project switch was in
      // flight — never blank the view they are now looking at.
      if (activeTabIdRef.current !== tab.id) return
      newTask()
    },
    [newTask, onOpenProject, onOpenTask]
  )

  /**
   * New-chat action: create a draft tab (for `projectPath`, else the current
   * project, else the remembered one on the zero-tab home) and reset the view.
   * A run in another tab keeps going.
   *
   * `reusePristine` is the sidebar entry point: an already-empty draft can be
   * repointed instead of piling up another blank tab. The titlebar `+` and
   * Ctrl/Cmd+T deliberately leave it false — those are explicit "another tab"
   * gestures.
   */
  const newTab = useCallback(
    (projectPath?: string, opts?: { reusePristine?: boolean }) => {
      const path =
        projectPath ??
        cwdRef.current ??
        lastProjectPathRef.current ??
        projectsRef.current[0]?.path ??
        null
      if (!path && !isAndroidShell) return
      if (path && opts?.reusePristine && isActiveTabPristine()) {
        const active = workspaceTabsRef.current.find((t) => t.id === activeTabIdRef.current)
        if (active && active.projectPath !== path) {
          retargetActiveDraftTab(path)
          clearActiveComposerExtras()
          newTask()
        }
        if (cwdRef.current !== path) void onOpenProject(path)
        setFocusSignal((n) => n + 1)
        return
      }
      // A per-project "+" must always create a fresh draft, even when an empty
      // draft already exists for that project.
      createDraftTab(path)
      newTask()
      if (path && path !== cwdRef.current) void onOpenProject(path)
    },
    [
      clearActiveComposerExtras,
      createDraftTab,
      isActiveTabPristine,
      isAndroidShell,
      newTask,
      onOpenProject,
      retargetActiveDraftTab,
    ]
  )

  /**
   * Topbar project picker fallback when the current tab is a task tab: reuse
   * that project's draft tab or add one. The sidebar deliberately never routes
   * here — a project row click is a pure expand/collapse toggle, and tabs open
   * only from its New Task (+) button or a conversation row.
   */
  const openProjectInNewTab = useCallback(
    async (path: string) => {
      // The picker already skips the current project; guard here as well so a
      // programmatic call can never duplicate the visible view.
      if (path === cwdRef.current) return
      const existingDraft = findDraftTab(workspaceTabsRef.current, path)
      if (existingDraft) {
        setActiveTabId(existingDraft.id)
        activeTabIdRef.current = existingDraft.id
        newTask()
        await onOpenProject(path)
        return
      }
      createDraftTab(path)
      newTask()
      await onOpenProject(path)
    },
    [createDraftTab, newTask, onOpenProject]
  )

  /**
   * Topbar project picker on a New Task page: retarget the CURRENT draft tab so
   * the user stays where they are (and keeps the draft). Task tabs and a missing
   * tab fall back to the normal "open in a new tab" behavior.
   */
  const switchProjectInCurrentTab = useCallback(
    async (path: string) => {
      if (path === cwdRef.current) return
      if (retargetActiveDraftTab(path)) {
        // Attachments / bash output belong to the previous project.
        clearActiveComposerExtras()
        await onOpenProject(path)
        return
      }
      await openProjectInNewTab(path)
    },
    [clearActiveComposerExtras, onOpenProject, openProjectInNewTab, retargetActiveDraftTab]
  )

  /**
   * Sidebar / search entry point: focus the conversation's existing tab or
   * create one, then let `onOpenTask` reload its host snapshot.
   */
  const openTaskInTab = useCallback(
    async (project: ProjectRecord, task: TaskRecord) => {
      if (isAndroidShell) {
        // The WebView keeps one implicit tab; re-point it at the conversation
        // instead of stacking tabs that the hidden titlebar cannot show.
        const nextTabs = [
          {
            id: MOBILE_TAB_ID,
            taskId: task.id,
            projectPath: project.path,
            title: tabTitleFromPrompt(taskTitle(task), 'Untitled'),
            selection: task.selection
          }
        ]
        workspaceTabsRef.current = nextTabs
        setWorkspaceTabs(nextTabs)
        setActiveTabId(MOBILE_TAB_ID)
        activeTabIdRef.current = MOBILE_TAB_ID
        await onOpenTask(project, task)
        return
      }
      const existing = workspaceTabsRef.current.find((t) => t.taskId === task.id)
      if (existing) {
        if (existing.id !== activeTabIdRef.current) {
          setActiveTabId(existing.id)
          activeTabIdRef.current = existing.id
        }
        if (existing.projectPath !== project.path) {
          const nextTabs = workspaceTabsRef.current.map((t) =>
            t.id === existing.id ? { ...t, projectPath: project.path } : t
          )
          workspaceTabsRef.current = nextTabs
          setWorkspaceTabs(nextTabs)
        }
        await onOpenTask(project, task)
        return
      }
      // Pristine draft takeover: opening a history conversation from an
      // untouched New Task reuses that tab (id + strip slot) instead of
      // leaving a stray blank tab next to it. A dirty draft / task tab keeps
      // its own work and gets a new tab instead.
      const activeTab = workspaceTabsRef.current.find((t) => t.id === activeTabIdRef.current)
      if (activeTab && isActiveTabPristine()) {
        discardTabDraft(activeTab)
        const replaced = replaceDraftTabWithTask(workspaceTabsRef.current, activeTab.id, {
          taskId: task.id,
          projectPath: project.path,
          title: tabTitleFromPrompt(taskTitle(task), 'Untitled'),
          selection: task.selection,
        })
        if (replaced) {
          workspaceTabsRef.current = replaced
          setWorkspaceTabs(replaced)
          await onOpenTask(project, task)
          return
        }
      }
      const id = makeTabId()
      const nextTabs: WorkspaceTab[] = [
        ...workspaceTabsRef.current,
        {
          id,
          taskId: task.id,
          projectPath: project.path,
          title: tabTitleFromPrompt(taskTitle(task), 'Untitled'),
          selection: task.selection
        }
      ]
      workspaceTabsRef.current = nextTabs
      setWorkspaceTabs(nextTabs)
      setActiveTabId(id)
      activeTabIdRef.current = id
      await onOpenTask(project, task)
    },
    [discardTabDraft, isActiveTabPristine, isAndroidShell, onOpenTask]
  )

  // Socket-only reconnect resync: during the outage the WS host unsubscribed
  // from the event bus (no clients) and the shim resolved each in-flight
  // runPrompt as a transport error, while the host run kept going and kept
  // persisting. On reconnect: adopt the authoritative running set and reload
  // the visible conversation so the outage's output stops being invisible.
  // (Engine-death recovery reloads this page with a fresh URL; this covers
  // the socket-only path, where no reload happens.)
  useEffect(() => {
    if (isPreview) return
    const off = watchReconnectResync({
      isPreview,
      getCurrentTaskId: () => currentTaskRef.current,
      getProjects: () => projectsRef.current,
      getCwd: () => cwdRef.current,
      basenameOf,
      onOpenTask,
      setRunningTaskIds,
      setRunStartedAtByTask,
    })
    return () => off()
  }, [isPreview, onOpenTask])

  /**
   * Branch the visible conversation at a message (footer Fork button): the host
   * clones the transcript + its SDK context into a new task; we refresh the
   * sidebar and open that task in a new tab, like OmniChat's conversation fork.
   */
  const forkFromMessage = useCallback(
    async (messageIndex: number) => {
      const sourceTaskId = activeViewTaskId
      if (!sourceTaskId) return
      // The renderer timeline can hold ephemeral rows the host never persists
      // (`!command` echoes) — send the clicked bubble's text as the anchor so
      // the host can re-resolve the row if the index drifted.
      const clicked = chatItemsRef.current[messageIndex]
      const anchorText = clicked && clicked.kind === 'assistant' ? clicked.text : undefined
      try {
        const res = (await window.AnyBuff.forkTask({ taskId: sourceTaskId, messageIndex, anchorText })) as {
          ok: boolean
          taskId?: string
          task?: TaskRecord
          project?: ProjectRecord
          error?: string
        }
        if (!res.ok || !res.taskId) {
          setNotice(res.error ?? 'Could not fork this conversation')
          return
        }
        const listed = (await window.AnyBuff.listProjects()) as ProjectRecord[]
        setProjects(listed)
        const project =
          listed.find((p) => p.tasks.some((t) => t.id === res.taskId)) ?? res.project
        const task = project?.tasks.find((t) => t.id === res.taskId) ?? res.task
        if (!project || !task) {
          setNotice('Fork created — open it from the sidebar')
          return
        }
        await openTaskInTab(project, task)
        setNotice('Fork created')
      } catch (err) {
        setNotice(`Fork failed: ${String(err)}`)
      }
    },
    [activeViewTaskId, openTaskInTab]
  )

  /** Close a tab (run, if any, keeps going; its task stays in the sidebar). */
  const closeWorkspaceTab = useCallback(
    (tabId: string) => {
      const tabsNow = workspaceTabsRef.current
      const idx = tabsNow.findIndex((t) => t.id === tabId)
      if (idx < 0) return
      const closed = tabsNow[idx]
      discardTabDraft(closed)
      if (!closed.taskId) {
        // Closing a draft drops its queued messages: there is no conversation
        // left for them to dispatch into.
        setQueuedMessages((prev) =>
          prev.filter((m) => !(m.taskId == null && m.tabId === closed.id))
        )
      }
      const remaining = tabsNow.filter((t) => t.id !== tabId)
      // Keep the ref in lockstep with this synchronous removal: a second close
      // fired in the same tick (middle-click bursts, scripted batches) would
      // otherwise read the pre-close list and clobber this removal on render.
      workspaceTabsRef.current = remaining
      setWorkspaceTabs(remaining)
      if (activeTabIdRef.current !== tabId) return
      // Prevent the draft-sync effect from stashing the closed tab's text back
      // into the map after this render.
      draftKeyRef.current = ''
      pendingComposerRestoreRef.current = null
      setPrompt('')
      const next = neighborTabAfterClose(tabsNow, tabId)
      if (next) {
        void activateWorkspaceTab(next)
        focusWorkspaceTab(next.id)
      } else if (isAndroidShell) {
        // The WebView has no titlebar; keep its single implicit tab alive.
        newTab()
      } else {
        // Last tab closed: stay in the app on the minimal home page. NEVER
        // windowClose() here — `window-all-closed` would quit the app and kill
        // background runs (ADR-38).
        enterZeroTabHome()
      }
    },
    [
      activateWorkspaceTab,
      discardTabDraft,
      enterZeroTabHome,
      focusWorkspaceTab,
      isAndroidShell,
      newTab,
    ]
  )

  /**
   * User-initiated close. A running tab asks first: closing must not be a
   * hidden Stop. Forced closes (task/project deletion) still call
   * closeWorkspaceTab directly.
   */
  const requestCloseWorkspaceTab = useCallback(
    (tabId: string) => {
      const tab = workspaceTabsRef.current.find((t) => t.id === tabId)
      if (tab?.taskId && runningTaskIdsRef.current.has(tab.taskId)) {
        setCloseRunningTab({ tabId, title: tab.title || 'This task' })
        return
      }
      closeWorkspaceTab(tabId)
    },
    [closeWorkspaceTab]
  )

  // Browser-style tab shortcuts: Ctrl/Cmd+T (new), Ctrl/Cmd+W (close),
  // Ctrl+Tab / Ctrl+Shift+Tab (cycle). Ignored while a pure modifier is held.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return
      const key = e.key.toLowerCase()
      if (key === 't' && !e.shiftKey) {
        e.preventDefault()
        newTab()
        return
      }
      if (key === 'w' && !e.shiftKey) {
        e.preventDefault()
        if (activeTabIdRef.current) requestCloseWorkspaceTab(activeTabIdRef.current)
        return
      }
      if (e.key === 'Tab') {
        const tabsNow = workspaceTabsRef.current
        if (tabsNow.length < 2) return
        e.preventDefault()
        const currentIdx = tabsNow.findIndex((t) => t.id === activeTabIdRef.current)
        const step = e.shiftKey ? -1 : 1
        const next = tabsNow[(currentIdx + step + tabsNow.length) % tabsNow.length]
        if (next) void activateWorkspaceTab(next)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [activateWorkspaceTab, newTab, requestCloseWorkspaceTab])

  // Keep tab labels in lockstep with host records (rename, refreshed sidebar).
  useEffect(() => {
    setWorkspaceTabs((prev) => {
      let changed = false
      const next = prev.map((tab) => {
        if (!tab.taskId) return tab
        const project = projects.find((p) => p.tasks.some((t) => t.id === tab.taskId))
        if (!project) return tab
        const task = project.tasks.find((t) => t.id === tab.taskId)
        if (!task) return tab
        const title = tabTitleFromPrompt(taskTitle(task), tab.title)
        if (title === tab.title && project.path === tab.projectPath) return tab
        changed = true
        return { ...tab, title, projectPath: project.path }
      })
      return changed ? next : prev
    })
  }, [projects])

  const onRenameTask = useCallback(
    async (project: ProjectRecord, task: TaskRecord, newPrompt: string) => {
      const rawTitle = newPrompt.trim()
      if (!rawTitle || rawTitle === taskTitle(task)) return
      // Match the host's 120-char store cap so the optimistic row never shows a
      // longer title than the next refresh will.
      const nextTitle = capTaskTitle(rawTitle)
      if (!nextTitle) return
      if (!isPreview) {
        await window.AnyBuff.renameTask({ taskId: task.id, newPrompt: nextTitle })
      }
      setProjects((prev) =>
        prev.map((p) => {
          if (p.path !== project.path) return p
          return {
            ...p,
            tasks: p.tasks.map((t) => (t.id === task.id ? { ...t, title: nextTitle } : t))
          }
        })
      )
      setWorkspaceTabs((prev) =>
        prev.map((t) =>
          t.taskId === task.id ? { ...t, title: tabTitleFromPrompt(nextTitle, t.title) } : t
        )
      )
      if (historyTask?.id === task.id) {
        setHistoryTask((prev) => (prev ? { ...prev, title: nextTitle } : null))
      }
    },
    [historyTask]
  )

  const onDeleteTask = useCallback(
    async (project: ProjectRecord, task: TaskRecord) => {
      if (!isPreview) {
        const res = (await window.AnyBuff.deleteTask(task.id)) as { ok: boolean; error?: string }
        if (!res?.ok) {
          setNotice(res?.error ?? 'Failed to delete the task.')
          return
        }
      }
      setProjects((prev) =>
        prev.map((p) => {
          if (p.path !== project.path) return p
          return {
            ...p,
            tasks: p.tasks.filter((t) => t.id !== task.id)
          }
        })
      )
      setTaskCosts((prev) => removeTaskCost(prev, task.id))
      // Parked messages for a deleted conversation can never dispatch.
      setQueuedMessages((prev) => prev.filter((m) => m.taskId !== task.id))
      setAttentionByTask((prev) => dropTaskValue(prev, task.id))
      setFollowupsByTask((prev) => dropTaskValue(prev, task.id))
      setTodosByTask((prev) => dropTaskValue(prev, task.id))
      setRetryNoticeByTask((prev) => dropTaskValue(prev, task.id))
      setRunStartedAtByTask((prev) => dropTaskValue(prev, task.id))
      setStoppingTaskIds((prev) => removeTaskId(prev, task.id))
      setRunningTaskIds((prev) => removeTaskId(prev, task.id))
      delete runIdByTaskRef.current[task.id]
      const openTab = workspaceTabsRef.current.find((t) => t.taskId === task.id)
      setQueuePausedKeys((prev) => {
        const keys = new Set(prev)
        keys.delete(`task:${task.id}`)
        if (openTab) keys.delete(`tab:${openTab.id}`)
        return keys.size === prev.size ? prev : keys
      })
      if (openTab) {
        // Closing the tab picks the neighbouring tab (or the zero-tab home
        // when it was the last one); the deleted conversation can never be
        // re-opened from the strip.
        closeWorkspaceTab(openTab.id)
      } else if (historyTask?.id === task.id || currentTaskRef.current === task.id) {
        newTask()
      }
    },
    [closeWorkspaceTab, historyTask, newTask]
  )

  /** Sidebar → open the Move target picker; the host re-homes the task after a pick. */
  const onMoveTask = useCallback((project: ProjectRecord, task: TaskRecord) => {
    setMoveRequest({ project, task })
  }, [])

  /**
   * Move a conversation to another project (sidebar Move). Transcript and
   * run-state files are keyed by task id, so the host only re-homes the sidebar
   * record; a parked prompt and an open tab follow it, and the next turn runs
   * in the destination project's folder.
   */
  const performMoveTask = useCallback(
    async (project: ProjectRecord, task: TaskRecord, targetPath: string) => {
      if (!targetPath || targetPath === project.path) return
      let hostResult: { task?: TaskRecord; project?: ProjectRecord } | null = null
      if (!isPreview) {
        const res = (await window.AnyBuff.moveTask({ taskId: task.id, projectPath: targetPath })) as {
          ok: boolean
          error?: string
          task?: TaskRecord
          project?: ProjectRecord
        }
        if (!res?.ok) {
          setNotice(res?.error ?? 'Failed to move the conversation.')
          return
        }
        hostResult = res
      }
      // Mirror the host's re-home optimistically and carry every binding of
      // this conversation along: its open tab's project and any parked
      // prompt's cwd (they dispatch by cwd). The host path uses the functional
      // updater so a concurrently-landed refreshProjects() is merged instead of
      // overwritten by a stale snapshot; the browser demo (no host, no
      // background refreshes) uses its computed list directly.
      const localList = isPreview
        ? moveTaskBetweenProjects(projectsRef.current, task.id, targetPath)
        : null
      setProjects((prev) => localList ?? moveTaskBetweenProjects(prev, task.id, targetPath))
      setWorkspaceTabs((prev) => retargetTabProjectPath(prev, task.id, targetPath))
      setQueuedMessages((prev) => retargetQueuedCwd(prev, task.id, targetPath))
      // Re-attach from the host's authoritative records — the response already
      // carries the destination project with the moved task — so the active
      // tab never depends on the optimistic mirror.
      const targetProject =
        hostResult?.project ?? localList?.find((p) => p.path === targetPath)
      const targetTask =
        hostResult?.task ?? targetProject?.tasks.find((t) => t.id === task.id)
      // On screen? Re-attach under the new project so the current cwd (and the
      // next run) follows the move. `onOpenProject` clears the notice, so it
      // must be set AFTER this await.
      const openTab = workspaceTabsRef.current.find((t) => t.taskId === task.id)
      if (openTab && openTab.id === activeTabIdRef.current && targetProject && targetTask) {
        await openTaskInTab(targetProject, targetTask)
      }
      setNotice(`Moved conversation to ${targetProject?.name ?? targetPath}`)
    },
    [isPreview, openTaskInTab]
  )

  /** Sidebar → open the export options dialog; the file is written after confirmation. */
  const onExportTask = useCallback((project: ProjectRecord, task: TaskRecord) => {
    setExportRequest({ project, task })
  }, [])

  /** #8 對話匯出：把整段對話(含工具輸入與結果)序列化成 Markdown 檔存下來。 */
  const performExportTask = useCallback(
    async (project: ProjectRecord, task: TaskRecord, exportOptions: ExportOptions) => {
      // 1) Gather the full transcript — the sidebar list only carries titles.
      let transcript: ExportMessage[]
      if (isPreview) {
        transcript = (task.messages ?? []) as ExportMessage[]
      } else {
        const view = (await window.AnyBuff.getTaskView(task.id)) as {
          ok: boolean
          exists?: boolean
          transcript?: ExportMessage[]
          error?: string
        }
        if (!view?.ok || !view.exists) {
          setNotice(view?.error ?? 'Failed to load this conversation for export.')
          return
        }
        transcript = view.transcript ?? []
      }

      // 2) Serialize to Markdown (upstream /copy format, adapted — see
      //    utils/export-conversation.ts).
      const { text, messageCount, hasContent } = serializeConversationToMarkdown(
        transcript,
        exportOptions
      )
      if (!hasContent) {
        setNotice('Nothing to export — the conversation has no content with these options.')
        return
      }
      const defaultName = suggestExportFileName(taskTitle(task), project.name)

      // 3) Browser preview (no Electron shell): fall back to a client-side download.
      if (isPreview) {
        const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' })
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = defaultName
        document.body.appendChild(a)
        a.click()
        a.remove()
        // Revoke on the next tick so the download has a chance to start.
        setTimeout(() => URL.revokeObjectURL(url), 1000)
        setNotice(`Exported conversation (${messageCount} messages) — downloaded ${defaultName}`)
        return
      }

      // 4) Desktop: native save dialog owned by the Electron shell.
      const res = (await window.AnyBuff.exportConversationFile({
        content: text,
        defaultName,
        startDir: project.path
      })) as {
        ok: boolean
        canceled?: boolean
        path?: string
        /** Android shell: the file left through the share chooser (no path). */
        shared?: boolean
        error?: string
      }
      if (!res?.ok) {
        // A cancel is quiet; failures (incl. unsupported shells) surface.
        if (!res?.canceled) setNotice(res?.error ?? 'Failed to export the conversation.')
        return
      }
      setNotice(
        res.shared
          ? `Exported conversation (${messageCount} messages) — pick where to save it in the share sheet (${res.path ?? defaultName})`
          : `Exported conversation (${messageCount} messages): ${res.path ?? defaultName}`
      )
    },
    [isPreview]
  )

  const onRemoveProject = useCallback(
    async (project: ProjectRecord) => {
      if (!isPreview) {
        const res = (await window.AnyBuff.removeProject(project.path)) as { ok: boolean; error?: string }
        if (!res?.ok) {
          setNotice(res?.error ?? 'Failed to remove the project.')
          return
        }
      }
      setProjects((prev) => prev.filter((p) => p.path !== project.path))
      // Drop parked messages for the project's conversations (and prompts
      // baked against its cwd) before their tasks vanish.
      const removedTaskIds = new Set(project.tasks.map((t) => t.id))
      setQueuedMessages((prev) =>
        prev.filter(
          (m) => m.cwd !== project.path && !(m.taskId && removedTaskIds.has(m.taskId))
        )
      )
      const tabsBefore = workspaceTabsRef.current
      // A project can own several open tabs: remove exactly that set, drop
      // their cached drafts, and pick a neighbour that is NOT about to vanish
      // too (a plain close-neighbour pick could land on another doomed tab).
      const removedTabs = tabsBefore.filter((t) => t.projectPath === project.path)
      removedTabs.forEach(discardTabDraft)
      const removedIds = new Set(removedTabs.map((t) => t.id))
      const activeWasRemoved = removedIds.has(activeTabIdRef.current ?? '')
      const remainingTabs = tabsBefore.filter((t) => !removedIds.has(t.id))
      // Keep the ref in lockstep so an activation scheduled right below (and
      // any close fired before the render) sees the post-removal list.
      workspaceTabsRef.current = remainingTabs
      setWorkspaceTabs(remainingTabs)
      // A removed project may still be the remembered default for new tabs.
      if (lastProjectPathRef.current === project.path) {
        const fallback = projectsRef.current.find((p) => p.path !== project.path)?.path ?? null
        setLastProjectPath(fallback)
        lastProjectPathRef.current = fallback
      }
      if (activeWasRemoved) {
        const next = neighborTabAfterRemoval(tabsBefore, activeTabIdRef.current, removedIds)
        if (next) {
          void activateWorkspaceTab(next)
          focusWorkspaceTab(next.id)
        } else {
          // Nothing left to show: park on the zero-tab home. Deliberately no
          // `createDraftTab(null)` — a project-less New Task tab used to keep
          // a dead folder name in the topbar and could not happen anywhere
          // else once the zero-tab home owns this state.
          enterZeroTabHome()
        }
      }
    },
    [activateWorkspaceTab, discardTabDraft, enterZeroTabHome, focusWorkspaceTab]
  )

  const onSearchJump = useCallback(
    async (r: SearchResult) => {
      if (r.index < 0) {
        // File result: open the floating preview (gap #14 — previously the
        // right-panel inline preview).
        if (!cwd) return
        openPreviewByPath(absPath(cwd, r.text), basenameOf(r.text))
        return
      }

      // Check if the result belongs to the currently active task
      const isCurrentTask =
        (!r.taskId && !r.projectPath) ||
        (r.taskId === currentTaskRef.current && (!r.projectPath || r.projectPath === cwd))

      if (isCurrentTask) {
        // The delayed jump (below) also expands a collapsed process group
        // around the hit before scrolling to it.
        setPendingJump({ index: r.index })
        return
      }

      // Historical task: open it and set pending jump
      if (r.taskId && r.projectPath) {
        const targetProject = projects.find((p) => p.path === r.projectPath)
        const targetTask = targetProject?.tasks.find((t) => t.id === r.taskId)
        if (targetProject && targetTask) {
          setPendingJump({ taskId: r.taskId, index: r.index })
          await openTaskInTab(targetProject, targetTask)
          return
        }
      }

      setPendingJump({ index: r.index })
    },
    [cwd, projects, openTaskInTab, openPreviewByPath]
  )

  // Safe jump scrolling when loading a historical task from search — the
  // effect itself lives below, next to `jumpToRow` (which needs `chatNodes`).

  // Queued messages whose own conversation is currently on screen. The queue
  // dock is tab-local: items parked for another conversation must not appear
  // here even though the dispatch loop still starts them in the background.
  const viewQueueItems = useMemo(
    () =>
      queueItemsForView(queuedMessages, {
        taskId: activeQueueTaskId,
        tabId: activeTabId,
        cwd: activeQueueCwd,
      }),
    [queuedMessages, activeQueueTaskId, activeTabId, activeQueueCwd]
  )

  // View-scoped run state: only the conversation being VIEWED shows streaming
  // cursors, stop buttons, activity animations, and the topbar Working badge —
  // a background run elsewhere is surfaced by its own TAB spinner instead.
  const viewTaskKey = activeViewTaskId ?? (isPreview ? activeTabId : null)
  const viewRunning = viewTaskKey !== null && runningTaskIds.has(viewTaskKey)
  // An auto-retry notice is a transient warning, not a persistent run status.
  // When the countdown has elapsed the retry attempt is starting (or the host
  // already recovered), so the banner must disappear instead of freezing on
  // "retrying now…" until some later terminal event happens to arrive.
  const showAutoRetryStrip = isAutoRetryStripVisible(activeRetryNotice, viewRunning, nowTick)
  const viewStopping = viewTaskKey !== null && stoppingTaskIds.has(viewTaskKey)
  const activeRunStartedAt = viewTaskKey ? runStartedAtByTask[viewTaskKey] ?? null : null
  // Queue actions follow the active TAB, not the async-loaded view: sending a
  // queued item now must target this tab's run, even while its snapshot loads.
  const queueViewRunning =
    activeQueueTaskId !== null && runningTaskIds.has(activeQueueTaskId)
  const hasSendNowApi = !isPreview && typeof window.AnyBuff.sendNow === 'function'
  const queueSendNowIds = useMemo(() => {
    if (!queueViewRunning || !hasSendNowApi) return new Set<string>()
    return new Set(
      viewQueueItems
        .filter((item) =>
          canSteerQueuedMessage({
            text: item.text,
            finalPrompt: item.finalPrompt,
            attachmentCount: item.attachments?.length ?? 0,
            hasSendNowApi,
          })
        )
        .map((item) => item.id)
    )
  }, [queueViewRunning, hasSendNowApi, viewQueueItems])

  const queueSendNow = useCallback(
    async (id: string) => {
      if (!queueSendNowIds.has(id) || queueSendingNowRef.current.has(id)) return
      const item = queuedMessages.find((m) => m.id === id)
      if (!item) return
      // Draft items are not steerable. Never fall back to whichever task the
      // active tab happens to show — that could inject into the wrong chat.
      const targetTaskId = item.taskId
      if (!targetTaskId || !runningTaskIdsRef.current.has(targetTaskId)) {
        setNotice('This chat is no longer running.')
        return
      }
      queueSendingNowRef.current.add(id)
      try {
        const res = (await window.AnyBuff.sendNow({
          text: item.finalPrompt,
          taskId: targetTaskId,
        })) as { ok: boolean; pushId?: string; error?: string }
        if (!res?.ok || !res.pushId) {
          setNotice(res?.error ?? 'Could not send this queued message now.')
          return
        }
        setQueuedMessages((prev) => prev.filter((m) => m.id !== id))
        // The user is driving again, so any Stop-pause on this chat no longer
        // applies to the rest of its queue.
        setQueuePausedKeys((prev) => {
          const key = queueTargetKey({
            taskId: targetTaskId,
            tabId: item.tabId ?? undefined,
            cwd: item.cwd,
          })
          if (!prev.has(key)) return prev
          const next = new Set(prev)
          next.delete(key)
          return next
        })
        if (targetTaskId === currentTaskRef.current) {
          setChatItems((prev) => [
            ...prev,
            { kind: 'user', text: item.text, ts: Date.now(), steeringId: res.pushId },
          ])
        }
      } catch (err) {
        setNotice(`Could not send this queued message now: ${String(err)}`)
      } finally {
        queueSendingNowRef.current.delete(id)
      }
    },
    [queueSendNowIds, queuedMessages]
  )
  const activeTodos = activeViewTaskId ? todosByTask[activeViewTaskId] ?? [] : []
  const followups = activeViewTaskId ? followupsByTask[activeViewTaskId] ?? [] : []
  const viewQueueKey = queueTargetKey({
    taskId: activeQueueTaskId ?? undefined,
    tabId: activeTabId ?? undefined,
    cwd: activeQueueCwd ?? undefined
  })
  const viewQueuePaused = queuePausedKeys.has(viewQueueKey)
  const pausedQueueIds = new Set(
    viewQueueItems
      .filter((m) => queuePausedKeys.has(queueTargetKey(m)))
      .map((m) => m.id)
  )
  // ADR-30: the composer offers its separate "Send now" entry whenever the
  // running turn could take a plain-text steer. This MIRRORS every refusal in
  // the send() routing gate (utils/send-routing.ts) — no slash command / bash
  // draft, nothing staged for the bake (interview wrapper / pending `!command`
  // output), and a shell that actually exposes the channel. An empty draft
  // keeps the button visible but disabled so the action is discoverable; the
  // queued messages deliberately do NOT hide it. Anything short of the list
  // below would advertise a steer that silently queues instead.
  const composerSteerable =
    viewRunning &&
    hasSendNowApi &&
    !prompt.trim().startsWith('!') &&
    !prompt.trim().startsWith('/') &&
    !interviewArmed &&
    pendingBashRef.current.length === 0 &&
    attachments.length === 0

  const streaming = viewRunning && chatItems.length > 0
  // 過程收闔 (process folding): every non-prose block (thinking + tool cards) is
  // collected into a collapsible `> Working…` / `> Worked` group. A group the
  // user has never touched follows the run — open while it works, folded again
  // once it finishes; an explicit toggle pins that group for good. Keyed by the
  // group's first timeline index.
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({})
  const openGroupsRef = useRef(openGroups)
  openGroupsRef.current = openGroups
  const groupOpen = (key: string, live: boolean): boolean => isGroupOpen(openGroups[key], live)
  const toggleGroup = useCallback((key: string, live: boolean) => {
    setOpenGroups((prev) => ({ ...prev, [key]: !isGroupOpen(prev[key], live) }))
  }, [])
  const chatNodes = useMemo(() => buildChatNodes(chatItems, { streaming }), [chatItems, streaming])
  // Mini map turns (question + answer preview); built only while the map is
  // open — a streaming conversation recomputes on every delta.
  const chatMapRows = useMemo(
    () => (miniMapOpen ? buildChatMap(chatItems) : []),
    [chatItems, miniMapOpen]
  )
  const chatUserWaypoints = useMemo(() => userWaypoints(chatItems), [chatItems])
  // Group keys are index-based — one conversation's expansion must never leak
  // into another (task switch, project switch, New Task).
  const viewIdentity = activeViewTaskId ?? historyTask?.id ?? 'draft'
  useEffect(() => {
    setOpenGroups({})
  }, [viewIdentity])
  // Navigation state is per conversation: never carry a mini map or a reading
  // anchor across a task/tab switch, and let the restored scroll position land
  // before scroll events may reveal the stack.
  useEffect(() => {
    setMiniMapOpen(false)
    navAnchorUserRef.current = null
    navScrollUntilRef.current = Date.now() + 600
  }, [viewIdentity])

  // Opening a task consumes its background-completion dot.
  useEffect(() => {
    if (!activeViewTaskId) return
    setAttentionByTask((prev) => dropTaskValue(prev, activeViewTaskId))
  }, [activeViewTaskId])

  /**
   * Search / history jumps. A hit inside a collapsed process group has no mounted
   * DOM, so the group covering it is expanded first and the caller retries.
   * Returns true once the row was found and scrolled to.
   */
  const jumpToRow = useCallback(
    (index: number): boolean => {
      const row = msgRefs.current[index]
      const flash = (el: HTMLDivElement): void => {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' })
        el.classList.add('search-flash')
        setTimeout(() => el.classList.remove('search-flash'), 1500)
      }
      const group = findProcessGroup(chatNodes, index)
      if (group) {
        // Stale ref from a previous expansion: it is never connected while closed.
        if (row?.isConnected && row.closest('.process-group.open')) {
          flash(row)
          return true
        }
        if (!isGroupOpen(openGroupsRef.current[group.key], group.live)) {
          setOpenGroups((prev) => ({ ...prev, [group.key]: true }))
        }
        return false
      }
      if (!row?.isConnected) return false
      flash(row)
      return true
    },
    [chatNodes]
  )

  // Delayed jump after a search hit opens a (possibly historical) conversation.
  // Polls instead of relying on `chatItems` identity: a hit can sit in a group we
  // just expanded (or in a timeline still loading), neither of which is a
  // dependable trigger, so retry on a short timer with a bounded budget.
  useEffect(() => {
    if (!pendingJump) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let tries = 0
    const attempt = (): void => {
      if (cancelled) return
      if (jumpToRow(pendingJump.index) || ++tries > 25) {
        setPendingJump(null)
        return
      }
      timer = setTimeout(attempt, 80)
    }
    timer = setTimeout(attempt, 100)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [pendingJump, jumpToRow])

  /** Scroll a timeline row to the top of the conversation view. */
  const scrollChatRowToTop = useCallback((index: number): boolean => {
    const el = chatScrollRef.current
    const row = msgRefs.current[index]
    if (!el || !row || !row.isConnected) return false
    const box = el.getBoundingClientRect()
    const top = el.scrollTop + row.getBoundingClientRect().top - box.top - 12
    el.scrollTo({ top: Math.max(0, top), behavior: 'smooth' })
    return true
  }, [])

  const scrollChatToTop = useCallback(() => {
    navAnchorUserRef.current = null
    chatScrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' })
  }, [])

  const scrollChatToBottom = useCallback(() => {
    navAnchorUserRef.current = null
    autoScrollRef.current = true
    const el = chatScrollRef.current
    el?.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
  }, [])

  /**
   * Previous / next user question (OmniChat jumpToPrevious/NextQuestion).
   * Chains from the last jump, otherwise from the question above the reading
   * line; with no earlier/later question it falls back to top/bottom.
   */
  const navToQuestion = useCallback(
    (dir: -1 | 1) => {
      const el = chatScrollRef.current
      if (!el || chatUserWaypoints.length === 0) return
      let currentPos =
        navAnchorUserRef.current != null ? chatUserWaypoints.indexOf(navAnchorUserRef.current) : -1
      if (currentPos < 0) {
        const readingLine = el.getBoundingClientRect().top + NAV_READING_LINE_PX
        const tops = chatUserWaypoints.map(
          (index) => msgRefs.current[index]?.getBoundingClientRect().top ?? null
        )
        currentPos = resolveWaypoint(tops, readingLine)
      }
      const targetPos = stepWaypoint(currentPos, dir, chatUserWaypoints.length)
      if (targetPos == null) {
        if (dir < 0) scrollChatToTop()
        else scrollChatToBottom()
        return
      }
      const target = chatUserWaypoints[targetPos]
      navAnchorUserRef.current = target
      navScrollUntilRef.current = Date.now() + 900
      chatNavRef.current?.reveal()
      if (!scrollChatRowToTop(target)) setPendingJump({ index: target })
    },
    [chatUserWaypoints, scrollChatToTop, scrollChatToBottom, scrollChatRowToTop]
  )

  /** Mini-map row pick: reuse the search-jump path (group expansion + flash). */
  const jumpToChatMapRow = useCallback(
    (row: ChatMapRow) => {
      setMiniMapOpen(false)
      const index = row.userIndex ?? row.assistantIndex
      if (index == null) return
      if (row.userIndex != null) navAnchorUserRef.current = row.userIndex
      navScrollUntilRef.current = Date.now() + 900
      if (!jumpToRow(index)) setPendingJump({ index })
    },
    [jumpToRow]
  )

  const currentStage = deriveStage(events, viewRunning)
  // Runs live in the main process now — navigating is always safe.
  const canSwitchProject = chatItems.length === 0 && !historyTask
  /**
   * Zero-tab home with projects: the topbar project field doubles as the
   * "open a project" guidance — its label reads as an affordance instead of
   * the brand wordmark. First run (no projects) keeps the central "Select a
   * Project Folder" CTA plus the topbar "Select Folder" button instead.
   */
  const showProjectPickerPlaceholder = !cwd && projects.length > 0 && canSwitchProject

  const models = settings.providers

  /**
   * Settings / AgentWizard project context: the active tab's project, else the
   * remembered default — a user on the zero-tab home must still be able to
   * manage the default project's Local Agents, MCP servers and Skills.
   */
  const effectiveSettingsCwd = cwd ?? defaultProjectPath

  /**
   * Blocking prompts from runs that no longer own a tab (ADR-38), in ONE place.
   * A run may outlive its tab, so these banners must also mount on the
   * zero-tab home: closing the last tab while a run waits for approval / an
   * ask_user answer must never strand it behind an invisible UI.
   */
  const interactivePromptBanners = (
    <>
      {visibleApprovalRequest && (
        <div className="resume-banner">
          <span className="resume-icon" style={{ color: '#f59e0b' }}>🛡</span>
          <span className="resume-text">
            <strong>
              Action requires approval
              {visibleApprovalRequest.title ? ` · ${visibleApprovalRequest.title}` : ''}:
            </strong>{' '}
            {visibleApprovalRequest.message}
          </span>
          <button
            className="btn primary small"
            onClick={() => {
              const target = visibleApprovalRequest
              setApprovalRequest(null)
              void window.AnyBuff.respondApproval({
                approved: true,
                promptId: target.promptId,
                taskId: target.taskId,
                runId: target.runId
              })
            }}
          >
            Allow
          </button>
          <button
            className="btn ghost small"
            onClick={() => {
              const target = visibleApprovalRequest
              setApprovalRequest(null)
              void window.AnyBuff.respondApproval({
                approved: false,
                promptId: target.promptId,
                taskId: target.taskId,
                runId: target.runId
              })
            }}
          >
            Deny
          </button>
        </div>
      )}

      {visibleAskUser && visibleAskUser.questions.length > 0 && (
        <AskUserBanner
          key={visibleAskUser.seq}
          questions={visibleAskUser.questions}
          contextTitle={visibleAskUser.title}
          onRespond={(payload) => {
            const target = visibleAskUser
            setPendingAskUser(null)
            void window.AnyBuff.respondAskUser({
              answers: payload.answers,
              skipped: payload.skipped,
              promptId: target.promptId,
              taskId: target.taskId,
              runId: target.runId
            })
          }}
        />
      )}
    </>
  )

  // True when the shell injected a native restart bridge (Android WebView).
  // Without it (browser preview) the Restart Engine button reloads the page
  // instead, and the hint below explains that reconnect is automatic.
  const hasNativeRestart =
    typeof (window as unknown as { __ANYBUFF_NATIVE__?: { restartEngine?: () => void } }).__ANYBUFF_NATIVE__
      ?.restartEngine === 'function'

  // Index of the last user message — computed once per render instead of a
  // `chatItems.slice(i + 1).every(...)` scan per user row (O(n²) on long chats,
  // re-run on every keystroke while the conversation is open).
  let lastUserIdx = -1
  for (let i = chatItems.length - 1; i >= 0; i--) {
    if (chatItems[i].kind === 'user') {
      lastUserIdx = i
      break
    }
  }

  return (
    <div className="app">
      <header className="titlebar">
        <div className="titlebar-left">
          <AppIcon size={16} />
          <div
            ref={tabStripRef}
            className="titlebar-tabs"
            role="tablist"
            aria-label="Open conversations"
            onWheel={(e) => {
              // Hidden scrollbar: map the wheel to horizontal scrolling so a
              // long strip stays reachable with the mouse too.
              const el = e.currentTarget
              if (el.scrollWidth <= el.clientWidth) return
              el.scrollLeft += e.deltaY
            }}
            onDragOver={(e) => {
              // Edge auto-scroll keeps off-screen tabs reachable while dragging.
              if (!tabDragRef.current) return
              e.preventDefault()
              const el = e.currentTarget
              const rect = el.getBoundingClientRect()
              const margin = 36
              if (e.clientX < rect.left + margin) el.scrollLeft -= 14
              else if (e.clientX > rect.right - margin) el.scrollLeft += 14
            }}
            onDragLeave={(e) => {
              if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
              const drag = tabDragRef.current
              if (drag?.overId) updateTabDrag({ ...drag, overId: null })
            }}
            onDrop={(e) => {
              // Tabs handle their own drops; an empty strip area appends to the end.
              if ((e.target as HTMLElement).closest('[data-tab-id]')) return
              e.preventDefault()
              const drag = tabDragRef.current
              updateTabDrag(null)
              if (!drag) return
              const last = workspaceTabsRef.current[workspaceTabsRef.current.length - 1]
              if (last && last.id !== drag.sourceId) commitTabMove(drag.sourceId, last.id, 'after')
            }}
            onKeyDown={(e) => {
              if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home' && e.key !== 'End') return
              const tabsNow = workspaceTabsRef.current
              if (tabsNow.length === 0) return
              e.preventDefault()
              const currentIdx = tabsNow.findIndex((t) => t.id === activeTabIdRef.current)
              const nextIdx =
                e.key === 'Home'
                  ? 0
                  : e.key === 'End'
                    ? tabsNow.length - 1
                    : (currentIdx + (e.key === 'ArrowRight' ? 1 : -1) + tabsNow.length) % tabsNow.length
              const next = tabsNow[nextIdx]
              if (!next) return
              void activateWorkspaceTab(next)
              focusWorkspaceTab(next.id)
            }}
          >
            {workspaceTabs.map((tab) => {
              const isActive = tab.id === activeTabId
              const isRunningTab = Boolean(tab.taskId && runningTaskIds.has(tab.taskId))
              const tabAttention = tab.taskId ? attentionByTask[tab.taskId] : undefined
              const tabNeedsInput = Boolean(tab.taskId && inputNeededTaskId === tab.taskId)
              return (
                <div
                  key={tab.id}
                  data-tab-id={tab.id}
                  role="tab"
                  aria-selected={isActive}
                  tabIndex={isActive ? 0 : -1}
                  draggable={workspaceTabs.length > 1}
                  className={`titlebar-tab${isActive ? ' active' : ''}${isRunningTab ? ' running' : ''}${
                    tabAttention ? ' attention' : ''
                  }${tabDrag?.sourceId === tab.id ? ' dragging' : ''}${
                    tabDrag?.overId === tab.id ? ` drop-${tabDrag.edge}` : ''
                  }`}
                  title={`${tab.title}${tab.projectPath ? `\n${tab.projectPath}` : ''}`}
                  onClick={() => void activateWorkspaceTab(tab)}
                  onDragStart={(e) => onTabDragStart(e, tab.id)}
                  onDragOver={(e) => onTabDragOver(e, tab.id)}
                  onDrop={(e) => onTabDrop(e, tab.id)}
                  onDragEnd={onTabDragEnd}
                  onMouseDown={(e) => {
                    // Suppress Windows middle-click autoscroll; the aux click
                    // below is the actual close action.
                    if (e.button === 1) e.preventDefault()
                    // Dragstart's target is always the draggable tab, so the
                    // press target has to be remembered here.
                    tabDragBlockedRef.current =
                      e.button === 0 && Boolean((e.target as HTMLElement).closest('.titlebar-tab-close'))
                  }}
                  onAuxClick={(e) => {
                    // Middle-click closes, like a browser tab.
                    if (e.button === 1) {
                      e.preventDefault()
                      requestCloseWorkspaceTab(tab.id)
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      void activateWorkspaceTab(tab)
                    }
                  }}
                >
                  {isRunningTab && (
                    <span className="spinner-ring titlebar-tab-spinner" role="status" aria-label="Running" />
                  )}
                  {tabNeedsInput && (
                    <span
                      className="titlebar-tab-attention input"
                      role="status"
                      aria-label="Waiting for your answer"
                      title="This tab is waiting for your answer"
                    />
                  )}
                  {tabAttention && (
                    <span
                      className={`titlebar-tab-attention ${tabAttention}`}
                      role="status"
                      aria-label={tabAttention === 'error' ? 'Finished with errors' : 'Finished in the background'}
                      title={
                        tabAttention === 'error'
                          ? 'This background run ended with an error'
                          : 'This background run finished — open the tab to review it'
                      }
                      style={{
                        width: 7,
                        height: 7,
                        borderRadius: '50%',
                        flex: '0 0 auto',
                        background: tabAttention === 'error' ? '#ef4444' : '#f59e0b'
                      }}
                    />
                  )}
                  {tab.projectPath ? (
                    <span className="titlebar-tab-avatar" aria-hidden="true">
                      {projectInitial(tab.projectPath)}
                    </span>
                  ) : (
                    <span className="titlebar-tab-icon titlebar-tab-icon-new" aria-hidden="true">
                      <FolderPlusIcon size={14} />
                    </span>
                  )}
                  <span className="titlebar-tab-title">{tab.title || 'New Task'}</span>
                  <button
                    type="button"
                    className="titlebar-tab-close"
                    title="Close tab"
                    aria-label={`Close ${tab.title || 'tab'}`}
                    draggable={false}
                    onKeyDown={(e) => {
                      // Enter/Space belong to the close button; without this
                      // they would bubble to the tab and re-activate it first.
                      if (e.key === 'Enter' || e.key === ' ') e.stopPropagation()
                    }}
                    onClick={(e) => {
                      e.stopPropagation()
                      requestCloseWorkspaceTab(tab.id)
                    }}
                  >
                    <XIcon size={11} />
                  </button>
                </div>
              )
            })}
          </div>
          <button
            type="button"
            className="titlebar-new-tab"
            onClick={() => newTab()}
            disabled={!defaultProjectPath}
            title={defaultProjectPath ? 'New tab (Ctrl+T)' : 'Select a project folder first'}
            aria-label="New tab"
          >
            <PlusIcon size={14} />
          </button>
        </div>
        <div className="titlebar-drag-region" />
        {!isPreview && (
          <div className="window-controls">
            <button className="window-control-btn" onClick={() => window.AnyBuff.windowMinimize()} title="Minimize">
              <WindowMinimizeIcon size={12} />
            </button>
            <button className="window-control-btn" onClick={() => window.AnyBuff.windowMaximize()} title={isMaximized ? 'Restore' : 'Maximize'}>
              {isMaximized ? <WindowRestoreIcon size={12} /> : <WindowMaximizeIcon size={12} />}
            </button>
            <button className="window-control-btn window-close-btn" onClick={() => window.AnyBuff.windowClose()} title="Close">
              <WindowCloseIcon size={12} />
            </button>
          </div>
        )}
      </header>
      <div className="app-body">
        {showAgentWizard && effectiveSettingsCwd ? (
          <AgentWizardModal
            cwd={effectiveSettingsCwd}
            onClose={() => {
              setShowAgentWizard(false)
              setShowSettings(true)
              setSettingsTab('agents')
            }}
            onCreated={({ id, filePath }) => {
              setShowAgentWizard(false)
              setShowSettings(true)
              setSettingsTab('agents')
              setNotice(`Created ${id}. Reload Custom Agents in Settings to use it. (${filePath})`)
            }}
          />
        ) : showSettings ? (
          <>
            <SettingsModal
              onClose={handleCloseSettings}
              onCreateAgent={openAgentWizard}
              onOpenDiagnostics={openDiagnostics}
              onSaved={onSettingsSaved}
              theme={theme}
              themeMode={themeMode}
              onSelectThemeMode={selectThemeMode}
              colorTheme={colorTheme}
              onSelectColorTheme={setColorTheme}
              notificationSound={notificationSound}
              onSelectNotificationSound={selectNotificationSound}
              chatNavButtons={chatNavButtons}
              onSelectChatNavButtons={setChatNavButtons}
              initialTab={settingsTab}
              cwd={effectiveSettingsCwd}
              maxAgentSteps={maxAgentSteps}
              onSelectMaxAgentSteps={onMaxAgentStepsChange}
              costMode={costMode}
              onSelectCostMode={onCostModeChange}
              titleBackfill={titleBackfill}
              titleBackfillCandidates={isPreview ? 0 : titleBackfillCandidates.length}
              onRunTitleBackfill={() => void runTitleBackfill()}
              onCancelTitleBackfill={cancelTitleBackfill}
            />
            {/* Layered over Settings (z-index 200 vs 100): closing the
                diagnostics modal returns to the Settings → About tab that
                launched it, instead of dropping back to the main page. */}
            {showDiagnostics && <DiagnosticsModal onClose={() => setShowDiagnostics(false)} />}
          </>
        ) : (
          <>
            {reviewScopeOpen && (
              <ReviewScopePanel onClose={() => setReviewScopeOpen(false)} onRun={runReviewScope} />
            )}
            {compactConfirmOpen && (
              <CompactConfirmModal
                used={tokenUsage?.used ?? 0}
                max={tokenUsage?.max ?? 0}
                usageKnown={tokenUsage !== null}
                hasConversation={chatItems.some(
                  (item) =>
                    item.kind === 'user' || item.kind === 'assistant',
                )}
                running={viewRunning}
                onClose={() => setCompactConfirmOpen(false)}
                onConfirm={() => {
                  setCompactConfirmOpen(false)
                  void send('/compact', '/compact')
                }}
              />
            )}
            {showDiagnostics && <DiagnosticsModal onClose={() => setShowDiagnostics(false)} />}
            {exportRequest && (
              <ExportConversationModal
                onCancel={() => setExportRequest(null)}
                onExport={(options) => {
                  const request = exportRequest
                  setExportRequest(null)
                  void performExportTask(request.project, request.task, options)
                }}
              />
            )}
            {moveRequest && (
              <MoveConversationModal
                task={moveRequest.task}
                currentProjectPath={moveRequest.project.path}
                projects={projects}
                onCancel={() => setMoveRequest(null)}
                onMove={(targetPath) => {
                  const request = moveRequest
                  setMoveRequest(null)
                  void performMoveTask(request.project, request.task, targetPath)
                }}
              />
            )}
            <Sidebar
              open={leftOpen}
              onClose={() => setLeftOpen(false)}
              onNewTask={(projectPath) => newTab(projectPath, { reusePristine: true })}
              searchOpen={searchOpen}
              onToggleSearch={() => setSearchOpen((v) => !v)}
              searchQuery={searchQuery}
              onSearchQuery={setSearchQuery}
              searchResults={searchResults}
              onSearchJump={onSearchJump}
              projects={projects}
              runningTaskIds={runningTaskIds}
              onNewProject={() => void selectFolder()}
              onOpenTask={(p, t) => void openTaskInTab(p, t)}
              onRenameTask={onRenameTask}
              onExportTask={onExportTask}
              onMoveTask={onMoveTask}
              onDeleteTask={onDeleteTask}
              onRemoveProject={onRemoveProject}
              onSettings={() => setShowSettings(true)}
              currentProjectPath={cwd}
              activeTaskId={activeViewTaskId}
            />

            {(leftOpen || rightOpen) && (
              <div
                className="drawer-backdrop"
                onClick={() => {
                  setLeftOpen(false)
                  setRightOpen(false)
                }}
              />
            )}

            <main
              className="main"
              onContextMenu={(e) => {
                // Right-click anywhere in the chat area: offer the generic
                // edit menu. Rows that carry their own action menu (file
                // trees / changes / preview) stopPropagation in their own
                // contextmenu handler, so those menus never double-open.
                e.preventDefault()
                const t = e.target instanceof HTMLElement ? e.target : null
                const editableEl = (t?.closest('textarea, input, [contenteditable="true"]') as HTMLElement | null) ?? null
                const editable = Boolean(editableEl)
                // Select All scope: the message row under the cursor, or the
                // composer when the right-click landed there.
                const row = editable ? null : t?.closest('[data-index]')
                const msgIndex = row && row instanceof HTMLElement && row.dataset.index != null ? Number(row.dataset.index) : null
                openEditMenu(e.clientX, e.clientY, { editable, msgIndex, element: editableEl })
              }}
            >
              <header className="topbar">
                <div className="topbar-left">
                  <button
                    className="btn icon-only panel-toggle"
                    onClick={toggleLeft}
                    title={leftOpen ? 'Collapse sidebar' : 'Open sidebar'}
                  >
                    <PanelLeftIcon size={15} />
                  </button>
                  <div className="project-select" ref={projectMenuRef}>
                    <button
                      className={`project-name-btn${
                        showProjectPickerPlaceholder ? ' placeholder' : ''
                      }${canSwitchProject ? '' : ' locked'}`}
                      onClick={canSwitchProject ? () => setProjectMenuOpen((v) => !v) : undefined}
                      title={
                        canSwitchProject
                          ? showProjectPickerPlaceholder
                            ? 'Choose a project to continue'
                            : 'Choose project'
                          : 'Project is locked while a conversation is active'
                      }
                    >
                      {projectName || showProjectPickerPlaceholder ? (
                        <FolderIcon size={13} />
                      ) : (
                        <AppIcon size={14} />
                      )}
                      <span
                        className={`project-name${showProjectPickerPlaceholder ? ' placeholder' : ''}`}
                      >
                        {projectName || (showProjectPickerPlaceholder ? 'Select a Project' : 'AnyBuff')}
                      </span>
                      {canSwitchProject && <ChevronDownIcon size={12} />}
                    </button>
                    {projectMenuOpen && canSwitchProject && (
                      <div className="project-menu">
                        {projects.length === 0 && <div className="mention-empty">No projects yet</div>}
                        {projects.slice(0, 15).map((p) => (
                          <button
                            key={p.path}
                            className={`project-menu-item${p.path === cwd ? ' current' : ''}`}
                            onClick={() => {
                              setProjectMenuOpen(false)
                              if (p.path !== cwd) void switchProjectInCurrentTab(p.path)
                            }}
                            title={p.path}
                          >
                            {p.path === cwd ? <FolderOpenIcon size={13} /> : <FolderIcon size={13} />}
                            <span className="pm-name">{p.name}</span>
                          </button>
                        ))}
                        {projects.length > 0 && <div className="project-menu-sep" />}
                        <button
                          className="project-menu-item add"
                          onClick={() => {
                            setProjectMenuOpen(false)
                            void selectFolder({ keepCurrentTab: true })
                          }}
                        >
                          <FolderPlusIcon size={13} />
                          <span className="pm-name">Add Project…</span>
                        </button>
                      </div>
                    )}
                  </div>
                  {branch && <span className="branch-badge">⎇ {branch}</span>}
                  {viewRunning && (
                    <span
                      className="running-badge"
                      title="Agent is working on this conversation"
                    >
                      <span className="spinner-ring" /> {currentStage ?? 'Working'}
                      {activeRunStartedAt && <RunElapsed startedAt={activeRunStartedAt} />}
                    </span>
                  )}
                </div>
                <div className="topbar-right">
                  {/* First-run affordance only: once projects exist the
                      zero-tab home owns the single central "Select a Project
                      Folder" button instead of duplicating it up here. */}
                  {!cwd && projects.length === 0 && (
                    <button className="btn primary topbar-select-folder-btn" onClick={() => void selectFolder()} title="Select Folder">
                      <FolderIcon size={14} /> <span className="topbar-btn-text">Select Folder</span>
                    </button>
                  )}
                  {!hasProvider && (
                    <button className="btn warn topbar-set-key-btn" onClick={() => setShowSettings(true)} title="Set API Key">
                      <AlertCircleIcon size={14} /> <span className="topbar-btn-text">Set API Key</span>
                    </button>
                  )}
                  <button
                    className="btn icon-only panel-toggle"
                    onClick={toggleRight}
                    title={rightOpen ? 'Collapse panel' : 'Open panel'}
                  >
                    <PanelRightIcon size={15} />
                  </button>
                </div>
              </header>

              {notice && (() => {
                const lower = notice.toLowerCase()
                const isWarning = lower.includes('stop') || lower.includes('failed') || lower.includes('error') || lower.includes('select a project')
                const isSuccess = lower.includes('saved') || lower.includes('created') || lower.includes('accepted') || lower.includes('reverted')
                return (
                  <div
                    className={`notice-toast ${isWarning ? 'warning' : isSuccess ? 'success' : 'info'}`}
                    onClick={() => setNotice(null)}
                    title="Click to dismiss"
                  >
                    {isWarning ? (
                      <AlertCircleIcon size={15} className="notice-toast-icon warning" />
                    ) : isSuccess ? (
                      <CheckCircleIcon size={15} className="notice-toast-icon success" />
                    ) : (
                      <InfoIcon size={15} className="notice-toast-icon info" />
                    )}
                    <span>{notice}</span>
                  </div>
                )
              })()}

              {!cwd ? (
                <>
                  {/* Zero-tab home. First run (no projects): the central
                      "Select a Project Folder" CTA. With projects: the
                      topbar project field reads "Select a Project" and the
                      auto-opened sidebar carries the entry points. */}
                  <div className="welcome">
                    <div className="welcome-logo">
                      <AppIcon size={72} />
                    </div>
                    <h1>AnyBuff</h1>
                    <p className="welcome-sub">Build with any model, powered by a team of specialized agents.</p>
                    {projects.length === 0 && (
                      <button className="btn primary big" onClick={() => void selectFolder()}>
                        <FolderIcon size={16} /> Select a Project Folder
                      </button>
                    )}
                    {!hasProvider && (
                      <button className="link-btn" onClick={() => setShowSettings(true)}>
                        No provider configured? Open Settings →
                      </button>
                    )}
                  </div>
                  {interactivePromptBanners}
                </>
              ) : (
                <>
                  <div className="chat-scroll-wrap">
                  <div
                    className="chat-scroll"
                    ref={chatScrollRef}
                    onScroll={handleChatScroll}
                    onWheel={revealChatNav}
                    onTouchMove={revealChatNav}
                  >
                    {!hasProvider && (
                      <div className="provider-warn">
                        <span>No provider configured. Please set up your API key and model in Settings.</span>
                        <button className="btn" onClick={() => setShowSettings(true)}>Open Settings</button>
                      </div>
                    )}

                    {chatItems.length === 0 && historyTask && (
                      <div className="panel-empty history-empty">This conversation has no saved messages yet.</div>
                    )}

                    {chatItems.length === 0 && !historyTask && (
                      <div className="welcome chat-welcome">
                        <div className="welcome-logo">
                          <AppIcon size={72} />
                        </div>
                        <h1>What are we building today?</h1>
                      </div>
                    )}

                    {/* key: remount on conversation switch so a stale boundary error never blocks healthy conversations */}
                    <ErrorBoundary key={activeViewTaskId ?? historyTask?.id ?? 'chat'}>
                    {chatNodes.map((node) => {
                      if (node.type === 'process') {
                        // 過程收闔: the thinking + tool cards of one
                        // work segment, behind one `> Working…` / `> Worked` head.
                        const open = groupOpen(node.key, node.live)
                        return (
                          <div key={node.key} data-index={node.index} ref={setMsgRef}>
                            <ProcessGroup live={node.live} open={open} onToggle={() => toggleGroup(node.key, node.live)}>
                              {node.entries.map((entry) => {
                                if (entry.type === 'tool') {
                                  const tool = (entry.item as Extract<ChatItem, { kind: 'tool' }>).tool
                                  if (!tool) return null
                                  return (
                                    <div key={entry.key} className="process-entry" data-index={entry.index} ref={setMsgRef}>
                                      <ToolCard tool={tool} isLast={entry.index === chatItems.length - 1 && viewRunning} />
                                    </div>
                                  )
                                }
                                if (entry.type === 'thought') {
                                  return (
                                    <div key={entry.key} className="process-entry" data-index={entry.index} ref={setMsgRef}>
                                      <ThoughtBlock reasoning={entry.reasoning} streaming={entry.streaming} />
                                    </div>
                                  )
                                }
                                return (
                                  <div key={entry.key} className="process-entry" data-index={entry.index} ref={setMsgRef}>
                                    <ThinkingDots />
                                  </div>
                                )
                              })}
                            </ProcessGroup>
                          </div>
                        )
                      }

                      if (node.type === 'body') {
                        return (
                          <div key={node.key} data-index={node.index} ref={setMsgRef}>
                            <AssistantBubble
                              text={node.text}
                              plan={node.plan}
                              ts={node.ts}
                              model={node.model}
                              streaming={node.streaming}
                              isFinal={node.isFinal && !node.streaming}
                              onFork={
                                !isPreview && activeViewTaskId && !viewRunning
                                  ? forkFromMessage
                                  : undefined
                              }
                              messageIndex={node.index}
                            />
                          </div>
                        )
                      }

                      if (node.type === 'image') {
                        // Derived from the tool result, not a timeline row: do not
                        // register data-index/ref here — it would overwrite the
                        // tool entry's scroll/search ref (same source index).
                        return <ImageMessage key={node.key} image={node.image} />
                      }

                      const item = node.item
                      const i = node.index
                      if (item.kind === 'user') {
                        const isLastUser = i === lastUserIdx
                        return (
                          <div key={i} data-index={i} ref={setMsgRef}>
                            <UserBubble
                              text={item.text ?? ''}
                              ts={item.ts}
                              onRevert={isLastUser && !viewRunning && !historyTask ? () => void requestRevert() : undefined}
                            />
                          </div>
                        )
                      }
                      if (item.kind === 'file-changes') {
                        return (
                          <div key={i} data-index={i} ref={setMsgRef}>
                            <FileChangesSummary
                              files={item.files}
                              onPreviewFile={openPreviewByPath}
                              onMenuFile={openFileMenu}
                              longPressEnabled={longPressEnabled}
                            />
                          </div>
                        )
                      }
                      if (item.kind === 'compaction') {
                        return (
                          <div key={i} className="msg-row system" data-index={i} ref={setMsgRef}>
                            <span className="system-bubble compaction-note">ℹ {item.text}</span>
                          </div>
                        )
                      }
                      const itemText = (item as { text?: string }).text ?? ''
                      if (
                        itemText.includes('suggest_followups already ended') ||
                        itemText.includes('No more non-terminal tools are available after followups') ||
                        itemText.includes('Invalid parameters for') ||
                        itemText.includes('Raw validation issues:') ||
                        itemText.includes('Stop requested. Waiting for agent to safely halt')
                      ) {
                        return null
                      }
                      return (
                        <div key={i} className="msg-row system" data-index={i} ref={setMsgRef}>
                          <span className="system-bubble"><span className="system-warn">⚠</span> {itemText}</span>
                        </div>
                      )
                    })}
                    </ErrorBoundary>

                    {followups.length > 0 && (
                      <div className="followups">
                        <span className="followups-label">Suggested next steps</span>
                        {followups.map((f, i) => (
                          <button
                            key={i}
                            className="followup-card"
                            disabled={viewRunning}
                            onClick={() => setPrompt(f.prompt)}
                            title={f.label && f.label !== f.prompt ? f.prompt : undefined}
                          >
                            {f.label || f.prompt}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  {chatNavButtons && chatItems.length > 0 && (
                    <ChatNav
                      ref={chatNavRef}
                      holdVisible={miniMapOpen}
                      miniMapOpen={miniMapOpen}
                      rows={chatMapRows}
                      onOpenMiniMap={() => setMiniMapOpen(true)}
                      onCloseMiniMap={() => setMiniMapOpen(false)}
                      onSelectRow={jumpToChatMapRow}
                      onScrollToTop={scrollChatToTop}
                      onPrevious={() => navToQuestion(-1)}
                      onNext={() => navToQuestion(1)}
                      onScrollToBottom={scrollChatToBottom}
                    />
                  )}
                  </div>

                  {showAutoRetryStrip && activeRetryNotice && (
                    <div
                      className={`retry-strip reason-${activeRetryNotice.reason ?? 'network'}`}
                      key={`${activeRetryNotice.nextAt}:${activeRetryNotice.attempt}`}
                    >
                      <span className="spinner-ring retry-spinner" />
                      <span className="resume-text">
                        <span className="resume-text-main">{autoRetryStripText(activeRetryNotice, nowTick)}</span>
                        {activeRetryNotice.detail && (
                          <span className="resume-text-detail" title={activeRetryNotice.detail}>
                            {activeRetryNotice.detail.length > 220 ? `${activeRetryNotice.detail.slice(0, 220)}…` : activeRetryNotice.detail}
                          </span>
                        )}
                      </span>
                    </div>
                  )}

                  {resumeInfo && !viewRunning && (
                    <div className={`resume-banner reason-${resumeInfo.reason ?? 'error'}`}>
                      <span className="resume-icon">{resumeInfo.reason === 'rate-limit' ? '⚠' : '↻'}</span>
                      <span className="resume-text">
                        <span className="resume-text-main">{resumeBannerText(resumeInfo.reason)}</span>
                        {resumeInfo.errorMessage && (
                          <span className="resume-text-detail" title={resumeInfo.errorMessage}>
                            {resumeInfo.errorMessage.length > 220 ? `${resumeInfo.errorMessage.slice(0, 220)}…` : resumeInfo.errorMessage}
                          </span>
                        )}
                      </span>
                      <button className="btn primary small" onClick={() => void resumeRun()}>
                        Resume
                      </button>
                      <button className="btn ghost small" onClick={discardResume} title="Discard the preserved state and start fresh">
                        Discard
                      </button>
                    </div>
                  )}

                  {interactivePromptBanners}
                  {activeTodos.length > 0 && viewRunning && (
                    <div className="todo-panel-dock">
                      <TodoCard todos={activeTodos} collapsed={todoPanelCollapsed} onToggleCollapse={() => setTodoPanelCollapsed((c) => !c)} />
                    </div>
                  )}

                  <MessageQueuePanel
                    key={activeTabId ?? viewQueueKey}
                    items={viewQueueItems}
                    pausedIds={pausedQueueIds}
                    paused={viewQueuePaused}
                    running={queueViewRunning}
                    sendNowIds={queueSendNowIds}
                    onResume={() => resumeQueueDispatch()}
                    onEdit={(id, text) => void queueEdit(id, text)}
                    onDelete={queueDelete}
                    onMove={queueMove}
                    onSendNext={queueSendNext}
                    onSendNow={(id) => void queueSendNow(id)}
                  />
                  <Composer
                    ref={composerRef}
                    prompt={prompt}
                    onChange={setPrompt}
                    onSend={() => void send()}
                    onSendNow={() => void send(undefined, undefined, { steer: true })}
                    onStop={stop}
                    onReviewRequest={() => setReviewScopeOpen(true)}
                    onArmInterview={() => setInterviewArmed(true)}
                    onDisarmInterview={() => setInterviewArmed(false)}
                    interviewArmed={interviewArmed}
                    onInitKnowledge={runInitKnowledge}
                    onCompactRequest={() => {
                      if (!viewRunning) setCompactConfirmOpen(true)
                    }}
                    running={viewRunning}
                    stopping={viewStopping}
                    steerable={composerSteerable}
                    disabled={!hasProvider}
                    attachments={attachments}
                    onAttachFiles={() => void onAttachFiles()}
                    onAttachFilesPath={(relPath) => void onAttachFilesPath(relPath)}
                    onAttachFilesPaths={(paths) => void onAttachFilesPaths(paths)}
                    onAttachImageFiles={(files) => void onAttachImageFiles(files)}
                    onPasteImages={onPasteImages}
                    onRemoveAttachment={onRemoveAttachment}
                    providers={models}
                    activeModel={activeModel}
                    onModelChange={onModelChange}
                    reasoningEffort={reasoningEffort}
                    reasoningLadders={settings.reasoningLadders ?? {}}
                    onReasoningChange={onReasoningChange}
                    agentMode={agentMode}
                    onAgentModeChange={onAgentModeChange}
                    tokenUsage={tokenUsage}
                    taskCostUsd={taskCostUsd(taskCosts, activeViewTaskId)}
                    fileCandidates={fileCandidates}
                    skills={skills}
                    agentMentions={agentMentions}
                    conversationMentions={isPreview ? [] : conversationMentions}
                    currentProjectPath={cwd}
                    focusSignal={focusSignal}
                  />
                </>
              )}
            </main>

            <RightPanel
              open={rightOpen}
              onClose={() => setRightOpen(false)}
              tab={rightTab}
              onTab={onRightTab}
              cwd={cwd}
              selectedPath={previewFile?.path ?? null}
              onPreviewFile={(node) => openPreviewByPath(node.path, node.name)}
              onMenuFile={(node, x, y, longPress) => openFileMenu(node.path, node.name, x, y, longPress)}
              longPressEnabled={longPressEnabled}
              onOpenFile={(path) => openPreviewByPath(path)}
              events={events}
              fileStateVersion={fileStateVersion}
              hasProjects={projects.length > 0}
            />
          </>
        )}
      </div>

      {/* 對話區右鍵編輯選單：Select All / Copy / Cut / Paste。命令作用在
          右鍵瞄準的元素（輸入框會保留焦點與選取範圍）。 */}
      {editMenu && (
        <div
          className="file-context-menu slim"
          role="menu"
          aria-label="Edit actions"
          style={{
            left: Math.min(editMenu.x, Math.max(0, window.innerWidth - 170)),
            top: Math.min(editMenu.y, Math.max(0, window.innerHeight - 180))
          }}
          onPointerDown={(e) => e.stopPropagation()}
          // Keep focus (and the textarea selection) where the right-click
          // landed — execCommand/copy/paste act on the focused element.
          onMouseDown={(e) => e.preventDefault()}
          onContextMenu={(e) => e.preventDefault()}
        >
          <button type="button" className="context-menu-item" role="menuitem" onClick={() => runEditCommand('selectAll')}>
            <ListIcon size={14} />
            <span>Select All</span>
          </button>
          <button type="button" className="context-menu-item" role="menuitem" onClick={() => runEditCommand('copy')}>
            <CopyIcon size={14} />
            <span>Copy</span>
          </button>
          {/* Cut / Paste only make sense in the composer (the editable target);
              right-clicking messages offers just Select All / Copy. */}
          {editMenu.editable && (
            <button type="button" className="context-menu-item" role="menuitem" onClick={() => runEditCommand('cut')}>
              <EditIcon size={14} />
              <span>Cut</span>
            </button>
          )}
          {editMenu.editable && (
            <button type="button" className="context-menu-item" role="menuitem" onClick={() => runEditCommand('paste')}>
              <PaperclipIcon size={14} />
              <span>Paste</span>
            </button>
          )}
        </div>
      )}

      {/* Gap #14: file action menu — right-click (desktop) / long-press (touch). */}
      {fileMenu && (
        <div
          className="file-context-menu"
          role="menu"
          aria-label="File actions"
          style={{
            left: Math.min(fileMenu.x, Math.max(0, window.innerWidth - 200)),
            top: Math.min(fileMenu.y, Math.max(0, window.innerHeight - (isAndroidShell ? 96 : 132)))
          }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          {!isAndroidShell && (
            <button
              type="button"
              className="context-menu-item"
              role="menuitem"
              onClick={() => menuItemAction(() => doRevealFile(fileMenu.path))}
            >
              <FolderOpenIcon size={14} />
              <span>Open folder</span>
            </button>
          )}
          <button
            type="button"
            className="context-menu-item"
            role="menuitem"
            onClick={() => menuItemAction(() => doOpenExternal(fileMenu.path))}
          >
            <ExternalLinkIcon size={14} />
            <span>Open externally</span>
          </button>
          <button
            type="button"
            className="context-menu-item"
            role="menuitem"
            onClick={() => menuItemAction(() => doDownload(fileMenu.path, fileMenu.name))}
          >
            <DownloadIcon size={14} />
            <span>Download</span>
          </button>
        </div>
      )}

      {/* Gap #14: floating file preview (was the right-panel inline preview).
          File actions live on the row's right-click / long-press menu. */}
      <FilePreviewModal file={previewFile} onClose={() => setPreviewFile(null)} />

      {pendingRevert && (
        <div className="modal-backdrop revert-modal-backdrop" onClick={() => setPendingRevert(null)}>
          <div className="modal revert-modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-labelledby="revert-modal-title">
            <div className="revert-modal-header">
              <div className="revert-modal-title" id="revert-modal-title">
                <div className="revert-modal-icon-badge">
                  <UndoIcon size={16} />
                </div>
                <span>Revert this exchange?</span>
              </div>
              <button
                type="button"
                className="mini-btn revert-modal-close-btn"
                onClick={() => setPendingRevert(null)}
                title="Cancel"
                aria-label="Close"
              >
                <XIcon size={14} />
              </button>
            </div>

            <div className="revert-modal-body">
              <p className="revert-modal-desc">
                {pendingRevert.files.length > 0
                  ? `This will undo the changes made to ${pendingRevert.files.length} file${pendingRevert.files.length === 1 ? '' : 's'} in this conversation:`
                  : 'This will discard this exchange from the conversation.'}
              </p>

              {pendingRevert.files.length > 0 && (
                <div className="revert-file-list">
                  {pendingRevert.files.slice(0, 8).map((f) => (
                    <div key={f} className="revert-file">
                      <span className="revert-file-bullet">−</span>
                      <span className="revert-file-path">{f}</span>
                    </div>
                  ))}
                  {pendingRevert.files.length > 8 && (
                    <div className="revert-file more">… and {pendingRevert.files.length - 8} more files</div>
                  )}
                </div>
              )}

              <div className="revert-restore-note">
                <InfoIcon size={14} className="revert-note-icon" />
                <span>Your original message will be restored in the input box as unsent text, so you can edit and resend it.</span>
              </div>
            </div>

            <div className="revert-modal-footer">
              <button type="button" className="btn ghost revert-cancel-btn" onClick={() => setPendingRevert(null)}>
                Cancel
              </button>
              <button type="button" className="btn btn-revert-confirm" onClick={() => void confirmRevert()}>
                <UndoIcon size={13} />
                <span>Revert</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {closeRunningTab && (
        <div className="modal-backdrop" onClick={() => setCloseRunningTab(null)}>
          <div
            className="modal confirm-modal"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-labelledby="close-running-title"
          >
            <h3 id="close-running-title">Close a running tab?</h3>
            <p className="hint">
              “{closeRunningTab.title}” is still running. Closing the tab keeps the run going in
              the background; you can reopen it from the sidebar.
            </p>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
              <button
                type="button"
                className="btn ghost"
                onClick={() => setCloseRunningTab(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn primary"
                onClick={() => {
                  const tabId = closeRunningTab.tabId
                  setCloseRunningTab(null)
                  closeWorkspaceTab(tabId)
                }}
              >
                Keep running &amp; close
              </button>
            </div>
          </div>
        </div>
      )}

      {hostDown && (
        <div className="engine-down-overlay">
          <div className="engine-down-card">
            <div className="welcome-logo">
              <AppIcon size={56} />
            </div>
            <h2>Engine connection lost</h2>
            <p className="hint">
              The local engine stopped responding. Your projects and conversations are preserved — restarting the engine brings everything back.
            </p>
            <button className="btn primary big" onClick={retryEngine}>
              Restart Engine
            </button>
            {hasNativeRestart ? (
              <p className="hint engine-down-hint">
                The engine restarts automatically — this screen dismisses itself when it's back.
              </p>
            ) : (
              <p className="hint engine-down-hint">
                This page reconnects automatically as soon as the engine is back.
              </p>
            )}
            <button className="btn engine-down-secondary" onClick={() => window.location.reload()}>
              Reload Page
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
