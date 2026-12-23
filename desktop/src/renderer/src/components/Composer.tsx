import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from 'react'
import { ArrowUpIcon, ChatIcon, FolderIcon, FolderOpenIcon, HammerIcon, LightbulbIcon, ListIcon, PaperclipIcon, PlusIcon, SpecialistIcon, SparklesIcon, StopIcon, XIcon } from './Icons'
import CustomSelect from './CustomSelect'
import { buildConversationMenu, conversationToken, defaultExpandedProject, filterConversations, groupConversationsByProject, isCompleteConversationToken, type MentionConversationInfo } from '../utils/conversation-mentions'
import { timeAgo } from '../utils/time-ago'
import { chatModelOptionList } from '../utils/chat-models'
import type { ImageSkipCode } from '../utils/image-normalize'

export interface Attachment {
  path: string
  name: string
  isDir: boolean
  /** true = path relative to cwd (@ reference); false = absolute path (file picker) */
  isRelative: boolean
  /** #4 set for image attachments (rendered as thumbnails, sent as base64). */
  isImage?: boolean
  /** #4 preview data URL for image attachments (renderer-side only). */
  previewUrl?: string
  /** ADR-44: media type fixed at attach time (magic bytes win over the name). */
  mediaType?: string
  /** ADR-44: base64 length of the normalized bytes (the single-image budget unit). */
  base64Chars?: number
  /** ADR-44: set when normalization refused the image — it is never sent. */
  skipReason?: ImageSkipCode
}

/** ADR-44: short hover copy for an image that will not reach the model. */
const SKIP_REASON_LABELS: Record<ImageSkipCode, string> = {
  'image-invalid': 'Not a readable image',
  'image-too-large': 'Image file is too large',
  'image-too-many-pixels': 'Image resolution is too large',
  'image-unsupported-heic': 'HEIC/HEIF is not supported — convert it to PNG or JPEG',
  'image-unsupported-tiff': 'TIFF is not supported — convert it to PNG or JPEG',
  'image-decode-failed': 'The image could not be decoded',
  'image-unreachable-size': 'The image could not be compressed below the size limit'
}

export interface SkillInfo {
  name: string
  description: string
  path: string
  source: 'project' | 'home'
}

/** Root agent mode shown in the composer toggle. 'default' runs the
 *  full-access base2 root (Build); 'plan' runs the read-only base2-plan
 *  agent (Plan); 'chat' runs the lightweight no-filesystem Buffy Chat
 *  (base-chat) root. */
export type AgentMode = 'default' | 'plan' | 'chat'

interface ProviderOption {
  id: string
  label: string
  models: string[]
  /** ADR-43 image-generation declarations (custom image model opt-in). */
  modelCapabilities?: Record<string, { image?: unknown }>
}

/** Imperative bridge for per-tab drafts: snapshot the live textarea before a
 *  tab switch, restore the target draft's caret/scroll after it is committed. */
export interface ComposerHandle {
  snapshot: () => ComposerDraft & { focused: boolean }
  restore: (draft: ComposerDraft, options?: { focus?: boolean }) => void
}

export interface AgentMentionInfo {
  id: string
  displayName: string
  description?: string
}

interface ComposerProps {
  prompt: string
  onChange: (v: string) => void
  onSend: () => void
  /** ADR-30: the explicit "Send now" entry (Ctrl/Cmd+Enter or the Send now
   *  button) — injects the draft into the running turn. The primary button and
   *  plain Enter keep QUEUEING while a run is in flight. */
  onSendNow?: () => void
  onStop: () => void
  running: boolean
  stopping?: boolean
  /** ADR-30: this conversation's running turn can take a plain-text "Send
   *  now" steer (no attachments/no slash/no bash draft) — shows the additive
   *  Send now button next to the queue button. It stays visible but disabled
   *  while the draft is empty. */
  steerable?: boolean
  disabled: boolean
  attachments: Attachment[]
  onAttachFiles: () => void
  onAttachFilesPath: (relPath: string) => void
  /** Attach one or more absolute paths (e.g. files dropped from the OS file explorer). */
  onAttachFilesPaths: (paths: string[]) => void
  /** #4 paste image(s) from the clipboard: raw bytes, normalized by App. */
  onPasteImages: (images: { bytes: Uint8Array; name: string; declaredMime: string }[]) => void
  /** ADR-44: dropped image Files with no filesystem path (Android WebView,
   *  browser preview). App reads the bytes through the same normalize gate. */
  onAttachImageFiles: (files: File[]) => void
  onRemoveAttachment: (path: string) => void
  providers: ProviderOption[]
  activeModel: string
  onModelChange: (model: string) => void
  reasoningEffort: string
  onReasoningChange: (effort: string) => void
  /** ADR-25 per-model reasoning ladders (`${providerId}/${model}` and bare-id keys), from host settings. */
  reasoningLadders?: Record<string, string[]>
  agentMode: AgentMode
  onAgentModeChange: (mode: AgentMode) => void
  tokenUsage: { used: number; max: number } | null
  /** USD cost accumulated for the conversation currently on screen (0 hides it). */
  taskCostUsd: number
  fileCandidates: string[]
  skills: SkillInfo[]
  /** #20 custom agents offered by the @-mention menu (mode-root spawnables).
   *  ADR-23: picking one only inserts `@id ` into the draft — the ROOT stays
   *  the mode's agent and spawns the mention as a sub-agent (upstream
   *  "Spawn mentioned agents" semantics; no per-turn root override). */
  agentMentions: AgentMentionInfo[]
  /** ADR-41: conversations offered by the @-mention menu (all projects). An
   *  empty list hides the "Conversations…" entry (e.g. browser preview). */
  conversationMentions: MentionConversationInfo[]
  /** ADR-41: the project on screen — its conversations are listed first in the
   *  menu, marked as the current project. */
  currentProjectPath?: string
  /** Increment to programmatically focus the textarea (e.g. after Revert restores a message). */
  focusSignal?: number
  /** Open the /review scope picker (#5 第二批). */
  onReviewRequest: () => void
  /** Arm interview mode — the next sent message is wrapped in the interview prompt. */
  onArmInterview: () => void
  /** Disarm interview mode without sending. */
  onDisarmInterview: () => void
  /** Whether interview mode is currently armed (drives the chip indicator). */
  interviewArmed?: boolean
  /** #6: /init — analyze the project and create/update the root knowledge.md. */
  onInitKnowledge: () => void
  /** Manual /compact — opens the confirmation modal. */
  onCompactRequest: () => void
}

import { getReasoningOptionsForModel, hasKnownLadderForModel } from '../utils/reasoning'
import { SLASH_COMMANDS } from '../utils/composer-commands'
import { clampComposerSelection, type ComposerDraft } from '../utils/composer-draft'

type Mention =
  | { kind: 'file'; query: string }
  | { kind: 'agent'; query: string }
  | { kind: 'conversation'; query: string }
  | { kind: 'skill'; query: string }
  | null

/** Mention token ending at the caret: @file, @agent or /skill. A conversation
 *  token is handled by CONVERSATION_DETECT_RE (a superset) before this one. */
const MENTION_TOKEN_RE = /(@[\w./\\\- ]*|\/[\w:./\\-]*)$/i

/** ADR-41: a conversation reference carries the TITLE, so its trigger may span
 *  spaces and any script. It runs to the end of the line. */
const CONVERSATION_DETECT_RE = /(?<![\w@])@conv:([^\n]*)$/i

/** One row of the @ menu's agent section: the Conversations… entry or an agent. */
type AgentMentionRow = { type: 'conversations' } | { type: 'agent'; agent: AgentMentionInfo }

/** Span of the mention token ending at the caret (conversation first), or null. */
function tokenStartBeforeCaret(before: string): number | null {
  const conversation = before.match(CONVERSATION_DETECT_RE)
  if (conversation) return before.length - conversation[0].length
  const match = before.match(MENTION_TOKEN_RE)
  if (!match) return null
  return before.length - match[1].length
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}

/** ADR-30: label the Send now keyboard twin for the host platform. */
function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } }
  const hint = nav.userAgentData?.platform || navigator.platform || navigator.userAgent || ''
  return /mac/i.test(hint)
}

function useIsWebView(): boolean {
  if (typeof document === 'undefined') return false
  return (
    document.documentElement.classList.contains('is-webview') ||
    typeof (window as unknown as { __ANYBUFF_WS_URL__?: string }).__ANYBUFF_WS_URL__ !== 'undefined'
  )
}

function TokenRing({
  used,
  max,
  running,
  costUsd = 0
}: {
  used: number
  max: number
  running: boolean
  /** Conversation cost in USD. Only rendered on the WebView shell, inside
   *  this pill — see the one-row comment in the body. */
  costUsd?: number
}) {
  const isWebView = useIsWebView()
  const [expanded, setExpanded] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!isWebView || !expanded) return
    function handleClickOutside(e: MouseEvent | TouchEvent) {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setExpanded(false)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    document.addEventListener('touchstart', handleClickOutside)
    return () => {
      document.removeEventListener('mousedown', handleClickOutside)
      document.removeEventListener('touchstart', handleClickOutside)
    }
  }, [isWebView, expanded])

  const pct = max > 0 ? Math.min(100, (used / max) * 100) : 0
  const colorClass = pct >= 90 ? 'tok-danger' : pct >= 70 ? 'tok-warn' : 'tok-normal'

  const size = isWebView ? 18 : 15
  const strokeWidth = isWebView ? 2.6 : 2.2
  const center = size / 2
  const radius = center - strokeWidth / 2
  const circumference = 2 * Math.PI * radius
  const offset = circumference - (pct / 100) * circumference

  const title = `Context: ${used.toLocaleString()} / ${max.toLocaleString()} tokens (${pct.toFixed(1)}%)`
  const text = `${formatTokens(used)}/${formatTokens(max)}`

  return (
    <div
      ref={wrapRef}
      className={`token-ring-wrap ${isWebView ? 'is-touchable' : ''} ${isWebView ? (expanded ? 'expanded' : 'collapsed') : ''}`}
      title={isWebView ? undefined : title}
      onClick={() => {
        if (isWebView) {
          setExpanded((prev) => !prev)
        }
      }}
      role={isWebView ? 'button' : undefined}
      tabIndex={isWebView ? 0 : undefined}
      aria-haspopup={isWebView ? 'dialog' : undefined}
      aria-expanded={isWebView ? expanded : undefined}
      onKeyDown={(e) => {
        if (isWebView && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault()
          setExpanded((prev) => !prev)
        }
      }}
    >
      <svg className={`token-ring-svg${running ? ' pulsing' : ''}`} width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
        <circle
          className="token-ring-bg"
          cx={center}
          cy={center}
          r={radius}
          strokeWidth={strokeWidth}
        />
        <circle
          className={`token-ring-bar ${colorClass}`}
          cx={center}
          cy={center}
          r={radius}
          strokeWidth={strokeWidth}
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          strokeLinecap="round"
          transform={`rotate(-90 ${center} ${center})`}
        />
      </svg>
      {!isWebView && <span className="token-text">{text}</span>}

      {/* Android one-row discipline: the cost lives INSIDE this pill (stacked
          under the ring) instead of as a second toolbar item, so the bottom
          row can never wrap onto a second line — however large the amount or
          the system font scale. The popover carries the value in full. */}
      {isWebView && costUsd > 0 && (
        <span className="token-cost-mini">${costUsd.toFixed(2)}</span>
      )}

      {isWebView && expanded && (
        <div className="token-ring-popover" role="tooltip" onClick={(e) => e.stopPropagation()}>
          <div className="token-popover-header">
            <span className="token-popover-title">Token Usage</span>
            <span className={`token-popover-badge ${colorClass}`}>{pct.toFixed(1)}%</span>
          </div>
          <div className="token-popover-bar-track">
            <div className={`token-popover-bar-fill ${colorClass}`} style={{ width: `${Math.min(100, pct)}%` }} />
          </div>
          <div className="token-popover-detail">
            <span className="token-popover-counts">
              <strong>{used.toLocaleString()}</strong> / {max.toLocaleString()}
            </span>
            <span className="token-popover-unit">tokens</span>
          </div>
          {costUsd > 0 && (
            <div className="token-popover-cost">
              <span>Conversation cost</span>
              <span className="token-popover-cost-value">${costUsd.toFixed(2)}</span>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export default function Composer({ ref, ...props }: ComposerProps & { ref?: Ref<ComposerHandle> }) {
  const isWebView = useIsWebView()
  const {
    prompt,
    onChange,
    onSend,
    onSendNow,
    onStop,
    running,
    stopping,
    steerable,
    disabled,
    attachments,
    onAttachFiles,
    onAttachFilesPath,
    onAttachFilesPaths,
    onAttachImageFiles,
    onPasteImages,
    onRemoveAttachment,
    providers,
    activeModel,
    onModelChange,
    reasoningEffort,
    onReasoningChange,
    reasoningLadders,
    agentMode,
    onAgentModeChange,
    tokenUsage,
    taskCostUsd,
    fileCandidates,
    skills,
    agentMentions,
    focusSignal,
    onReviewRequest,
    onArmInterview,
    onDisarmInterview,
    interviewArmed,
    onInitKnowledge,
    onCompactRequest
  } = props

  const shortcutLabel = useMemo(() => (isMacPlatform() ? '\u2318+Enter' : 'Ctrl+Enter'), [])

  // Android one-row discipline: when the token pill is on screen it absorbs
  // the cost (see TokenRing) so `.toolbar-right` stays a single ~44px item.
  // Desktop keeps the standalone badge beside the ring.
  const hasTokenRing = Boolean(tokenUsage && tokenUsage.max > 0)
  const ringOwnsCost = isWebView && hasTokenRing

  const textareaRef = useRef<HTMLTextAreaElement>(null)
  /** Latest prompt for the snapshot fallback when the textarea is unmounted. */
  const promptRef = useRef(prompt)
  promptRef.current = prompt
  /** True when the current prompt came from the user (onChange), not a draft swap. */
  const lastLocalPromptRef = useRef(prompt)
  const menuItemRefs = useRef<(HTMLButtonElement | null)[]>([])
  const [mention, setMention] = useState<Mention>(null)
  const [mentionIndex, setMentionIndex] = useState(0)
  // ADR-41: sidebar-style accordion state — which project's conversations are
  // open. undefined = no pick yet (the project on screen opens by default);
  // null = the user collapsed everything; otherwise a project group key.
  const [pickedProject, setPickedProject] = useState<string | null | undefined>(undefined)

  // Per-tab composer state (utils/composer-draft.ts): text is controlled by App,
  // but the caret/selection and textarea scroll are DOM-only — App grabs them
  // through this handle immediately before switching tabs.
  const snapshot = useCallback((): ComposerDraft & { focused: boolean } => {
    const el = textareaRef.current
    const text = el?.value ?? promptRef.current
    return {
      text,
      selectionStart: el?.selectionStart ?? text.length,
      selectionEnd: el?.selectionEnd ?? text.length,
      scrollTop: el?.scrollTop ?? 0,
      focused: typeof document !== 'undefined' && document.activeElement === el,
    }
  }, [])

  const restore = useCallback((draft: ComposerDraft, options?: { focus?: boolean }) => {
    const el = textareaRef.current
    if (!el) return
    const { start, end } = clampComposerSelection(
      el.value,
      draft.selectionStart,
      draft.selectionEnd
    )
    if (options?.focus) el.focus({ preventScroll: true })
    el.setSelectionRange(start, end)
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight)
    el.scrollTop = Math.min(Math.max(0, draft.scrollTop), maxScroll)
    // A tab swap must not leave the previous draft's mention menu open.
    setMention(null)
    setMentionIndex(0)
  }, [])

  useImperativeHandle(ref, () => ({ snapshot, restore }), [snapshot, restore])
  /** #9: the draft is a bash command (first non-space char is `!`). */
  const isBashMode = prompt.trimStart().startsWith('!')
  /** True while the user is dragging files over the composer (drop overlay). */
  const [dragOver, setDragOver] = useState(false)
  const dragDepthRef = useRef(0)
  /** Safety net: dragover fires at least every ~350ms, so a 1s silence means
   *  the drag left or was cancelled (ESC) even if enter/leave events got
   *  unbalanced (e.g. the overlay mounting mid-drag). */
  const dragSilenceTimerRef = useRef<number | null>(null)
  const clearDragTimer = useCallback(() => {
    if (dragSilenceTimerRef.current !== null) {
      window.clearTimeout(dragSilenceTimerRef.current)
      dragSilenceTimerRef.current = null
    }
  }, [])
  const armDragTimer = useCallback(() => {
    clearDragTimer()
    dragSilenceTimerRef.current = window.setTimeout(() => {
      dragDepthRef.current = 0
      setDragOver(false)
    }, 1000)
  }, [clearDragTimer])

  useEffect(() => () => clearDragTimer(), [clearDragTimer])

  // Focus the input when asked (e.g. after Revert restores the message for editing)
  useEffect(() => {
    if (!focusSignal) return
    const el = textareaRef.current
    if (!el) return
    el.focus()
    const len = el.value.length
    el.setSelectionRange(len, len)
  }, [focusSignal])

  // Keep the highlighted item in view when navigating with arrow keys
  useEffect(() => {
    menuItemRefs.current[mentionIndex]?.scrollIntoView({ block: 'nearest' })
  }, [mentionIndex, mention?.kind])

  // Reset the accordion whenever the conversation menu is NOT on screen so
  // every new open lands on the default (the project on screen expanded)
  // instead of the previous draft's pick. Resetting while hidden avoids a
  // flash of the stale state on the next open.
  useEffect(() => {
    if (mention?.kind !== 'conversation') setPickedProject(undefined)
  }, [mention?.kind])

  // Auto-grow with text lines (max 184px, then scroll internally)
  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 184)}px`
  }, [prompt])

  // A prompt change that did not come from onChange is a tab/draft swap (or a
  // programmatic restore) — close the previous draft's mention menu instead of
  // letting it float over unrelated text.
  useEffect(() => {
    if (prompt === lastLocalPromptRef.current) return
    lastLocalPromptRef.current = prompt
    setMention(null)
    setMentionIndex(0)
  }, [prompt])

  // Detect the @file / @agent or /skill token being typed before the caret.
  // The @-query may contain dots, dashes, slashes and spaces inside paths —
  // but a trailing space (or the caret sitting after one) ends the token.
  const detectMention = (value: string, caret: number): Mention => {
    const before = value.slice(0, caret)
    // ADR-41: a conversation reference carries the conversation TITLE, so it is
    // detected before the file/agent token (whose query cannot hold spaces). A
    // finished reference followed by prose is NOT a trigger — otherwise the
    // menu would re-open on every keystroke after picking one.
    if (props.conversationMentions.length > 0) {
      const conversationMatch = before.match(CONVERSATION_DETECT_RE)
      if (conversationMatch) {
        const query = conversationMatch[1]
        if (query.trim() && isCompleteConversationToken(query, props.conversationMentions)) {
          return null
        }
        return { kind: 'conversation', query: query.trim().toLowerCase() }
      }
    }
    const wordMatch = before.match(MENTION_TOKEN_RE)
    if (!wordMatch) return null
    const token = wordMatch[1]
    if (token.startsWith('@')) {
      const query = token.slice(1).toLowerCase()
      // #20 @agent: leading '@' and the query looks like an id (no path
      // separators, no dots with extensions) — otherwise it's a file path.
      // '@agent ' (trailing space) keeps working as a file ref.
      if (!query.includes('/') && !query.includes('\\') && !query.includes('.') && !query.includes(' ')) {
        return { kind: 'agent', query }
      }
      return { kind: 'file', query }
    }
    if (token.startsWith('/') && (caret === token.length || before[caret - token.length - 1] === '\n' || /\s$/.test(before.slice(0, caret - token.length) || ' '))) {
      return { kind: 'skill', query: token.slice(1).toLowerCase() }
    }
    return null
  }

  const update = (value: string, caret: number) => {
    lastLocalPromptRef.current = value
    onChange(value)
    const next = detectMention(value, caret)
    setMention(next)
    setMentionIndex(0)
  }

  // Replace the token before the caret
  const replaceToken = (replacement: string) => {
    const el = textareaRef.current
    if (!el) return
    const caret = el.selectionStart
    const before = el.value.slice(0, caret)
    const after = el.value.slice(caret)
    const start = tokenStartBeforeCaret(before)
    if (start === null) return
    const value = before.slice(0, start) + replacement + after
    lastLocalPromptRef.current = value
    onChange(value)
    setMention(null)
    // Restore focus after updating the caret
    requestAnimationFrame(() => {
      el.focus()
      const pos = start + replacement.length
      el.setSelectionRange(pos, pos)
    })
  }

  const filteredFiles = mention?.kind === 'file' ? fileCandidates.filter((f) => f.toLowerCase().includes(mention.query.trim())) : []
  const filteredAgents =
    mention?.kind === 'agent'
      ? props.agentMentions.filter((a) => a.id.toLowerCase().includes(mention.query) || a.displayName.toLowerCase().includes(mention.query))
      : []
  // Built-in slash commands come FIRST so they always sit at the top of the
  // menu regardless of how many skills match (they only ever match on prefix/
  // substring of their short ids). The full list is shown — the menu scrolls.
  const filteredSkills =
    mention?.kind === 'skill'
      ? [...SLASH_COMMANDS.filter((c) => c.id.includes(mention.query)), ...skills.filter((s) => s.name.toLowerCase().includes(mention.query))]
      : []
  const conversationQuery = mention?.kind === 'conversation' ? mention.query.trim() : ''
  // ADR-41: sidebar-style accordion — one project open at a time (the project
  // on screen by default), so a huge project can never bury the next one under
  // an endless scroll. Search overrides the accordion: every project with
  // matches shows them grouped under a plain label; projects without matches
  // are hidden. Unlike the guarded event-time call sites, this runs on every
  // render — some test harnesses render without this prop, so default it here.
  const conversationMentions = props.conversationMentions ?? []
  const searchingConversations =
    mention?.kind === 'conversation' && conversationQuery !== ''
  const conversationGroups =
    mention?.kind === 'conversation'
      ? groupConversationsByProject(conversationMentions, props.currentProjectPath)
      : []
  const searchConversationGroups = searchingConversations
    ? groupConversationsByProject(
        filterConversations(conversationMentions, conversationQuery),
        props.currentProjectPath
      )
    : []
  const expandedConversationKey =
    pickedProject !== undefined
      ? pickedProject
      : defaultExpandedProject(conversationGroups, props.currentProjectPath)
  // Render model and keyboard list come out of ONE walk inside
  // buildConversationMenu, so a row's keyboard index can never drift from its
  // render position: sections of [project toggle, ...its conversations while
  // open]; search mode renders plain labels and only the matches walk.
  const { sections: conversationSections, rows: menuRows } = buildConversationMenu(
    searchingConversations ? searchConversationGroups : conversationGroups,
    {
      searchMode: searchingConversations,
      expandedKey: expandedConversationKey,
      currentProjectPath: props.currentProjectPath
    }
  )

  // Land the keyboard highlight on the first conversation, not on a project
  // toggle — Enter should reference, not collapse. Re-lands on open AND on
  // search↔browse transitions: update() resets the index to row 0 per
  // keystroke, and row 0 is a project toggle in browse mode.
  useEffect(() => {
    if (mention?.kind !== 'conversation') return
    const firstConversation = menuRows.findIndex((row) => row.kind === 'conversation')
    if (firstConversation >= 0) setMentionIndex(firstConversation)
  }, [mention?.kind, searchingConversations])
  // ADR-41: the "Conversations…" entry is a real row of the @ menu, so the
  // arrow keys and Enter/Tab can reach it (it used to be a detached button
  // outside the keyboard list, which made Enter pick the first agent instead).
  const showConversationsEntry =
    mention?.kind === 'agent' &&
    props.conversationMentions.length > 0 &&
    'conversations'.startsWith(mention.query)
  const agentRows: AgentMentionRow[] =
    mention?.kind === 'agent'
      ? [
          ...(showConversationsEntry ? [{ type: 'conversations' as const }] : []),
          ...filteredAgents.map((agent) => ({ type: 'agent' as const, agent }))
        ]
      : []
  const mentionList =
    mention?.kind === 'file'
      ? filteredFiles
      : mention?.kind === 'agent'
        ? agentRows
        : mention?.kind === 'conversation'
          ? menuRows
          : filteredSkills

  /** Pick the row currently highlighted in the mention menu. */
  const selectMentionAt = (index: number): void => {
    if (!mention) return
    if (mention.kind === 'file') {
      const item = filteredFiles[index]
      if (item) selectFile(item)
      return
    }
    if (mention.kind === 'agent') {
      const row = agentRows[index]
      if (!row) return
      if (row.type === 'conversations') openConversationMenu()
      else selectAgentMention(row.agent)
      return
    }
    if (mention.kind === 'conversation') {
      const row = menuRows[index]
      if (!row) return
      if (row.kind === 'project') toggleProjectGroup(row.key)
      else selectConversationMention(row.conversation)
      return
    }
    const item = filteredSkills[index]
    if (item) selectSkill(item)
  }

  const selectFile = (relPath: string) => {
    replaceToken(`@${relPath} `)
    // Also add as an attachment (content read on send)
    if (!attachments.some((a) => a.path === relPath)) {
      props.onAttachFilesPath(relPath)
    }
  }

  /** #20/ADR-23: pick an agent — inserts `@id ` into the draft, exactly like
   *  the upstream CLI's handleMentionItemClick. The message then flows to the
   *  mode's ROOT agent, which spawns the mentioned agent as a sub-agent
   *  ("Spawn mentioned agents") — the root never changes. */
  const selectAgentMention = (agent: AgentMentionInfo) => {
    replaceToken(`@${agent.id} `)
  }

  /** ADR-41: pick a referenced conversation — inserts `@conv:<title> `. The
   *  task id is resolved from the same list at send time, so the draft shows
   *  the conversation's name instead of an opaque id. */
  const selectConversationMention = (conversation: MentionConversationInfo) => {
    replaceToken(`${conversationToken(conversation.title)} `)
  }

  /** ADR-41: single-open accordion toggle (Sidebar.tsx's expandedProject
   *  pattern) — opening one project closes the other; closing the default
   *  collapses everything until the menu reopens. */
  const toggleProjectGroup = (key: string) => {
    setPickedProject(key === expandedConversationKey ? null : key)
  }

  /** Open the conversation menu from the "Conversations…" entry. `replaceToken`
   *  clears `mention`, so this replaces the token and sets the state itself. */
  const openConversationMenu = () => {
    const el = textareaRef.current
    if (!el) return
    const caret = el.selectionStart
    const before = el.value.slice(0, caret)
    const after = el.value.slice(caret)
    const start = tokenStartBeforeCaret(before) ?? caret
    const value = `${before.slice(0, start)}@conv:${after}`
    lastLocalPromptRef.current = value
    onChange(value)
    setMention({ kind: 'conversation', query: '' })
    setMentionIndex(0)
    requestAnimationFrame(() => {
      el.focus()
      const pos = start + '@conv:'.length
      el.setSelectionRange(pos, pos)
    })
  }

  const selectSkill = (skill: SkillInfo | { id: string }) => {
    if ('id' in skill && !('path' in skill)) {
      // Built-in command
      replaceToken('')
      // #5 第二批：/review opens the scope picker; /interview arms the wrapper.
      // #6：/init 立即啟動 knowledge.md 產生 run（無需武裝）。
      if (skill.id === 'review') onReviewRequest()
      else if (skill.id === 'interview') onArmInterview()
      else if (skill.id === 'init') onInitKnowledge()
      else if (skill.id === 'compact') onCompactRequest()
      return
    }
    replaceToken(`/skill:${(skill as SkillInfo).name} `)
  }

  /** Resolve dropped File objects for the attach-time pipeline. Electron ≥32
   *  removed `File.path`, so real paths come from the preload bridge. A bridge
   *  that answers `''` means "no backing file" (OS clipboard entries, Android
   *  WebView) — those image Files travel as bytes instead. With NO bridge at
   *  all (browser preview) the old display-name-only behaviour is kept. */
  const droppedEntries = useCallback(
    async (files: FileList | null): Promise<{ paths: string[]; files: File[] }> => {
      if (!files || files.length === 0) return { paths: [], files: [] }
      const paths: string[] = []
      const pathless: File[] = []
      const bridge =
        typeof window.AnyBuff?.getPathForFile === 'function' ? window.AnyBuff.getPathForFile : null
      for (const file of Array.from(files)) {
        try {
          if (!bridge) {
            // Browser preview: there is no host to read from — attach by name.
            paths.push(file.name)
            continue
          }
          const path = bridge(file)
          if (path) {
            paths.push(path)
            continue
          }
          // No path, but an image: App normalizes the File bytes directly.
          if (file.type.startsWith('image/')) pathless.push(file)
        } catch {
          // Some dragged items (e.g. text snippets) have no backing file.
        }
      }
      return { paths, files: pathless }
    },
    []
  )

  // Drag & drop to attach files. The wrap element tracks a depth counter so
  // dragleave on a child never dismisses the overlay while a drop is still in
  // progress; the overlay itself swallows the dragover so the OS doesn't
  // navigate the window away on drop.
  const onDragEnter = useCallback(
    (e: React.DragEvent) => {
      if (!e.dataTransfer?.types.includes('Files')) return
      e.preventDefault()
      if (running) return
      dragDepthRef.current += 1
      setDragOver(true)
      armDragTimer()
    },
    [running, armDragTimer]
  )

  const onDragOver = useCallback(
    (e: React.DragEvent) => {
      if (!e.dataTransfer?.types.includes('Files')) return
      // Always accept the dragover so the OS never navigates the window on
      // drop — even while a run is in flight (where we ignore the files).
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
      if (running) return
      // Fires continuously while hovering — keep the overlay (and its safety
      // timer) alive for as long as the drag is over the composer.
      armDragTimer()
    },
    [running, armDragTimer]
  )

  const onDragLeave = useCallback((e: React.DragEvent) => {
    if (!e.dataTransfer?.types.includes('Files')) return
    e.preventDefault()
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) setDragOver(false)
  }, [])

  const onDrop = useCallback(
    async (e: React.DragEvent) => {
      e.preventDefault()
      dragDepthRef.current = 0
      clearDragTimer()
      setDragOver(false)
      if (running) return
      const dropped = await droppedEntries(e.dataTransfer.files)
      if (dropped.paths.length > 0) onAttachFilesPaths(dropped.paths)
      if (dropped.files.length > 0) onAttachImageFiles(dropped.files)
    },
    [running, droppedEntries, onAttachFilesPaths, clearDragTimer, onAttachImageFiles]
  )

  const modelLabel = useMemo(() => {
    const [pid, ...rest] = activeModel.split('/')
    const provider = providers.find((p) => p.id === pid)
    return provider ? `${provider.label} · ${rest.join('/') || pid}` : activeModel || 'Select model'
  }, [activeModel, providers])

  // ADR-43: image-generation models are a separate role (Settings → Image
  // Model) and can never be the main model, so the main selector lists chat
  // models only. The classifier is shared with the Settings image picker.
  const modelOptions = useMemo(() => chatModelOptionList(providers), [providers])
  const modelPlaceholder =
    modelOptions.length > 0
      ? 'Select model'
      : providers.length === 0
        ? 'No provider configured'
        : 'No chat models configured'

  /** #20 Tab: when the caret sits right after a token with a single (or the
   *  first) file/agent match, complete it inline instead of inserting spaces. */
  const handleTabCompletion = (): boolean => {
    const el = textareaRef.current
    if (!el || !mention || mentionList.length === 0) return false
    // Skills keep plain-Tab behaviour; files / agents / conversations complete.
    if (mention.kind === 'skill') return false
    if (mention.kind === 'conversation') {
      // A project toggle is not a completion — accept the first conversation.
      const firstConversation = menuRows.findIndex((row) => row.kind === 'conversation')
      if (firstConversation < 0) return false
      selectMentionAt(firstConversation)
      return true
    }
    selectMentionAt(0)
    return true
  }

  /** #4: paste image(s) from the clipboard straight into the composer. The
   *  bytes (not a data URL) go up to App — the single normalize gate (ADR-44). */
  const onPaste = useCallback(
    (e: React.ClipboardEvent) => {
      if (running) return
      const items = Array.from(e.clipboardData?.items ?? [])
      const images = items
        .filter((it) => it.kind === 'file' && it.type.startsWith('image/'))
        .map((it) => it.getAsFile())
        .filter((f): f is File => Boolean(f))
      if (images.length === 0) return
      e.preventDefault()
      void Promise.all(
        images.map(async (file, i) => {
          try {
            return {
              bytes: new Uint8Array(await file.arrayBuffer()),
              name: file.name || `clipboard-${Date.now()}-${i}.png`,
              declaredMime: file.type
            }
          } catch {
            return null
          }
        })
      ).then((results) => {
        // `filter` infers the predicate: only successfully read Files survive.
        const ok = results.filter((result) => result !== null)
        if (ok.length > 0) onPasteImages(ok)
      })
    },
    [running, onPasteImages]
  )

  return (
    <div
      className="composer-wrap"
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {dragOver && !running && (
        <div className="drop-overlay" onDragEnter={(e) => e.preventDefault()} onDragOver={(e) => e.preventDefault()} onDrop={(e) => e.preventDefault()}>
          <PaperclipIcon size={22} />
          <span>Drop files to attach</span>
        </div>
      )}
      {interviewArmed && (
        <div className="interview-chip">
          <SparklesIcon size={12} />
          <span>
            Interview mode armed — your next message will be interrogated into a spec (no code changes)
          </span>
          <button className="chip-x" onClick={onDisarmInterview} title="Cancel interview mode">
            <XIcon size={10} />
          </button>
        </div>
      )}
      {isBashMode && (
        <div className="bash-mode-chip">
          <span className="bash-mode-cmd">$ {prompt.trimStart().slice(1).trim()}</span>
          <span className="bash-mode-hint">Bash mode — Enter runs this locally; the output becomes context for your next message (Esc won't cancel the run)</span>
        </div>
      )}
      {attachments.length > 0 && (
        <div className="attachment-strip">
          {attachments.map((att) => {
            const skipLabel = att.skipReason ? SKIP_REASON_LABELS[att.skipReason] : null
            return (
              <span
                key={att.path}
                className={`attachment-chip${att.isImage ? ' image-chip' : ''}${att.skipReason ? ' skipped-chip' : ''}`}
              >
                {skipLabel ? (
                  <span className="attachment-warn" role="img" aria-label={skipLabel} title={skipLabel}>
                    ⚠
                  </span>
                ) : att.isImage && att.previewUrl ? (
                  <img className="attachment-thumb" src={att.previewUrl} alt={att.name} />
                ) : (
                  <span aria-hidden="true">{att.isDir ? '📁' : '📄'}</span>
                )}
                <span className="attachment-name" title={skipLabel ?? att.path}>{att.name}</span>
                <button className="chip-x" onClick={() => onRemoveAttachment(att.path)} title="Remove">
                  <XIcon size={10} />
                </button>
              </span>
            )
          })}
        </div>
      )}

      <div className="composer">
        <button className="attach-btn" onClick={onAttachFiles} disabled={running} title="Attach files">
          <PlusIcon size={16} />
        </button>

        <textarea
          ref={textareaRef}
          value={prompt}
          onChange={(e) => update(e.target.value, e.target.selectionStart)}
          onPaste={onPaste}
          onKeyDown={(e) => {
            // Guard against IME composition on Windows/CJK keyboards:
            // do not submit or trigger actions while user is selecting/confirming IME candidates
            if (e.nativeEvent.isComposing || e.keyCode === 229) return

            if (mention) {
              const list = mentionList
              if (list.length > 0) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault()
                  setMentionIndex((i) => (i + 1) % list.length)
                  return
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault()
                  setMentionIndex((i) => (i - 1 + list.length) % list.length)
                  return
                }
                if (e.key === 'Tab') {
                  // #20 Tab completion: accept the highlighted/first match.
                  e.preventDefault()
                  selectMentionAt(mentionIndex)
                  return
                }
                if (e.key === 'Enter') {
                  e.preventDefault()
                  selectMentionAt(mentionIndex)
                  return
                }
                if (e.key === 'Escape') {
                  e.preventDefault()
                  setMention(null)
                  return
                }
              }
            }
            if (e.key === 'Tab' && handleTabCompletion()) {
              e.preventDefault()
              return
            }
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              // ADR-30 queue-first: plain Enter keeps parking the message in
              // the execution queue while a run is in flight (#2 執行中訊息佇列).
              // Ctrl/Cmd+Enter is the explicit "Send now" twin — offered only
              // when the running turn can actually take the steer.
              if (steerable && prompt.trim() && !disabled && onSendNow && (e.metaKey || e.ctrlKey)) {
                onSendNow()
                return
              }
              if (!disabled) onSend()
            }
          }}
          onClick={() => setMention(detectMention(prompt, textareaRef.current?.selectionStart ?? prompt.length))}
          placeholder={isWebView ? 'Type a message' : 'Type a message — / for skills, @ for files, agents & conversations'}
          rows={1}
          disabled={disabled}
        />

        {mention && (
          <div className="mention-menu">
            {mention.kind === 'file' &&
              (filteredFiles.length === 0 ? (
                <div className="mention-empty">No matching files</div>
              ) : (
                filteredFiles.map((f, i) => (
                  <button
                    key={f}
                    ref={(el) => {
                      menuItemRefs.current[i] = el
                    }}
                    className={`mention-item ${i === mentionIndex ? 'selected' : ''}`}
                    onMouseDown={(e) => {
                      e.preventDefault()
                      selectFile(f)
                    }}
                    onMouseEnter={() => setMentionIndex(i)}
                  >
                    <span className="mention-icon">📄</span>
                    <span className="mention-text">{f}</span>
                  </button>
                ))
              ))}

            {/* ADR-41: conversations from every project as a sidebar-style
                accordion — one project open at a time, so a large project never
                buries the next one in scroll. Search shows the matches grouped
                under plain labels. */}
            {mention.kind === 'conversation' &&
              (menuRows.length === 0 ? (
                <div className="mention-empty">No matching conversations</div>
              ) : (
                conversationSections.map((section) => {
                  const headIndex = section.headIndex
                  return (
                    <div key={section.key} className="mention-group">
                      {headIndex === null ? (
                        <div className="mention-group-head">
                          <span className="mention-group-name">{section.projectName}</span>
                          {section.isCurrent && <span className="mention-group-badge">current</span>}
                          <span className="mention-group-count">{section.items.length}</span>
                        </div>
                      ) : (
                        <button
                          type="button"
                          ref={(el) => {
                            menuItemRefs.current[headIndex] = el
                          }}
                          className={`mention-project${section.isCurrent ? ' current' : ''}${
                            section.open ? ' open' : ''
                          }${headIndex === mentionIndex ? ' selected' : ''}`}
                          onMouseDown={(e) => {
                            e.preventDefault()
                            toggleProjectGroup(section.key)
                          }}
                          onMouseEnter={() => setMentionIndex(headIndex)}
                          title={`${section.projectName} — ${section.count} conversations`}
                          aria-expanded={section.open}
                        >
                          <span className="mention-project-icon">
                            {section.open ? <FolderOpenIcon size={15} /> : <FolderIcon size={15} />}
                          </span>
                          <span className="mention-project-name">{section.projectName}</span>
                          {section.isCurrent && <span className="mention-group-badge">current</span>}
                          <span className="mention-project-count">{section.count}</span>
                        </button>
                      )}
                      {section.items.map(({ conversation, index }) => (
                        <button
                          key={conversation.taskId}
                          ref={(el) => {
                            menuItemRefs.current[index] = el
                          }}
                          className={`mention-item mention-sub ${index === mentionIndex ? 'selected' : ''}`}
                          onMouseDown={(e) => {
                            e.preventDefault()
                            selectConversationMention(conversation)
                          }}
                          onMouseEnter={() => setMentionIndex(index)}
                        >
                          <span className="mention-icon">💬</span>
                          <span className="mention-title">{conversation.title}</span>
                          {conversation.updatedAt ? (
                            <span className="mention-time">{timeAgo(conversation.updatedAt)}</span>
                          ) : null}
                        </button>
                      ))}
                    </div>
                  )
                })
              ))}

            {mention.kind === 'agent' &&
              (agentRows.length === 0 ? (
                <div className="mention-empty">No matching agents — files are shown for path-like queries</div>
              ) : (
                agentRows.map((row, i) =>
                  row.type === 'conversations' ? (
                    <button
                      key="conversations"
                      ref={(el) => {
                        menuItemRefs.current[i] = el
                      }}
                      className={`mention-item mention-entry ${i === mentionIndex ? 'selected' : ''}`}
                      onMouseDown={(e) => {
                        e.preventDefault()
                        openConversationMenu()
                      }}
                      onMouseEnter={() => setMentionIndex(i)}
                    >
                      <span className="mention-icon">💬</span>
                      <span className="mention-title">Conversations…</span>
                      <span className="mention-desc">reference an earlier conversation from any project</span>
                    </button>
                  ) : (
                    <button
                      key={row.agent.id}
                      ref={(el) => {
                        menuItemRefs.current[i] = el
                      }}
                      className={`mention-item ${i === mentionIndex ? 'selected' : ''}`}
                      onMouseDown={(e) => {
                        e.preventDefault()
                        selectAgentMention(row.agent)
                      }}
                      onMouseEnter={() => setMentionIndex(i)}
                    >
                      <span className="mention-icon"><SpecialistIcon size={13} /></span>
                      <span className="mention-text">@{row.agent.id}</span>
                      {row.agent.displayName !== row.agent.id && <span className="mention-desc">{row.agent.displayName}</span>}
                      {row.agent.description && <span className="mention-desc">{row.agent.description}</span>}
                    </button>
                  )
                )
              ))}

            {mention.kind === 'skill' &&
              (filteredSkills.length === 0 ? (
                <div className="mention-empty">No matching skills</div>
              ) : (
                filteredSkills.map((item, i) => (
                  <button
                    key={'path' in item ? `${item.path}::${item.name}` : item.id}
                    ref={(el) => {
                      menuItemRefs.current[i] = el
                    }}
                    className={`mention-item ${i === mentionIndex ? 'selected' : ''}`}
                    onMouseDown={(e) => {
                      e.preventDefault()
                      selectSkill(item as SkillInfo | { id: string })
                    }}
                    onMouseEnter={() => setMentionIndex(i)}
                  >
                    <span className="mention-icon">{'path' in item ? '⚡' : '⌘'}</span>
                    <span className="mention-text">
                      {'path' in item ? item.name : (item as { id: string; label: string }).label}
                    </span>
                    {'description' in item && item.description && (
                      <span className="mention-desc">{item.description}</span>
                    )}
                  </button>
                ))
              ))}
          </div>
        )}

        {running ? (
          <>
            {/* ADR-30 queue-first: while a run is in flight the primary button
                keeps QUEUEING the message (#2 execution queue) — the arrow only
                appears on the separate Send now button below when the running
                turn can take a mid-turn steer. That button hands the draft to
                the LIVE turn: the agent answers it at the next step boundary
                and the run keeps running. Ctrl/Cmd+Enter is its keyboard twin
                (see the textarea keydown). */}
            {steerable && onSendNow && (
              <button
                className="btn send-btn send-now-btn"
                onClick={onSendNow}
                disabled={!prompt.trim()}
                aria-label="Send now"
                title={
                  prompt.trim()
                    ? `Send now — inject into the running task (${shortcutLabel})`
                    : `Type a message to send now (${shortcutLabel})`
                }
              >
                <ArrowUpIcon size={14} />
              </button>
            )}
            <button
              className="btn primary send-btn queue-send-btn"
              onClick={onSend}
              disabled={!prompt.trim()}
              title="Queue this message — it will send when the current turn finishes (Enter)"
            >
              <PlusIcon size={14} />
            </button>
            <button className={`btn danger send-btn stop-btn ${stopping ? 'stopping' : ''}`} onClick={onStop} disabled={stopping} title={stopping ? "Stopping..." : "Stop"}>
              <StopIcon size={18} />
            </button>
          </>
        ) : (
          <button
            className="btn primary send-btn"
            onClick={onSend}
            disabled={disabled || !prompt.trim()}
            title={
              isBashMode
                ? 'Run command locally and attach output as context (Enter)'
                : 'Send (Enter)'
            }
          >
            {isBashMode ? <span className="bash-send-glyph">$</span> : <ArrowUpIcon size={16} />}
          </button>
        )}
      </div>

      <div className="composer-toolbar">
        <div className="toolbar-left">
          <CustomSelect
            value={agentMode}
            onChange={(mode) => onAgentModeChange(mode as AgentMode)}
            disabled={running}
            size="small"
            placement="top"
            className="mode-select"
            options={[
              { value: 'chat', label: 'Chat', icon: <ChatIcon size={13} /> },
              { value: 'default', label: 'Build', icon: <HammerIcon size={13} /> },
              { value: 'plan', label: 'Plan', icon: <ListIcon size={13} /> }
            ]}
            title="Agent mode — Chat answers questions without touching your files"
          />

          <CustomSelect
            icon={<SparklesIcon size={13} />}
            value={activeModel}
            onChange={onModelChange}
            disabled={running}
            size="small"
            placement="top"
            className="model-select"
            placeholder={modelPlaceholder}
            options={modelOptions}
            title={modelOptions.length === 0 ? modelPlaceholder : `Model: ${modelLabel}`}
          />

          <CustomSelect
            icon={<LightbulbIcon size={13} />}
            value={reasoningEffort}
            onChange={onReasoningChange}
            disabled={running}
            size="small"
            placement="top"
            className="reasoning-select"
            options={(() => {
              const opts = getReasoningOptionsForModel(activeModel, reasoningLadders)
              const known = hasKnownLadderForModel(activeModel, reasoningLadders)
              // ADR-27 MC-1.6: when no known ladder exists for the model, the
              // menu is a conservative guess — mark it so users know to declare
              // verified rungs in Settings → Capabilities if they need more.
              return opts.map((r) => ({
                value: r,
                label: r === 'default' ? 'Default' : r.charAt(0).toUpperCase() + r.slice(1).replace('-', ' '),
                ...(!known && r !== 'default'
                  ? { description: 'No known ladder — conservative fallback' }
                  : {})
              }))
            })()}
            title={
              hasKnownLadderForModel(activeModel, reasoningLadders)
                ? 'Reasoning level'
                : 'Reasoning level — no known ladder for this model; showing a conservative fallback. Declare verified rungs in Settings → Capabilities.'
            }
          />

        </div>

        <div className="toolbar-right">
          {!ringOwnsCost && taskCostUsd > 0 && (
            <span
              className="cost-badge"
              title="Total cost for this conversation (completed turns, rounded to the cent)"
            >
              ${taskCostUsd.toFixed(2)}
            </span>
          )}
          {tokenUsage && tokenUsage.max > 0 && (
            <TokenRing
              used={tokenUsage.used}
              max={tokenUsage.max}
              running={running}
              costUsd={ringOwnsCost ? taskCostUsd : 0}
            />
          )}
        </div>
      </div>
    </div>
  )
}
