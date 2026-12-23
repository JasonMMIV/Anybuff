import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { renderMarkdown } from '../utils/markdown'
import ImageLightbox from './ImageLightbox'
import {
  AlertCircleIcon,
  BoltIcon,
  ChatIcon,
  CheckCircleIcon,
  ChevronDownIcon,
  CopyIcon,
  EditIcon,
  EyeIcon,
  FileIcon,
  FolderIcon,
  ForkIcon,
  GaugeIcon,
  GlobeIcon,
  ImageIcon,
  LayersIcon,
  LinkIcon,
  ListIcon,
  SparkIcon,
  PanelLeftIcon,
  PlugIcon,
  SearchIcon,
  SparklesIcon,
  SpecialistIcon,
  TerminalIcon,
  UndoIcon
} from './Icons'

export interface TodoTodo {
  task: string
  completed: boolean
}

export interface ToolImage {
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
}

export interface ToolItem {
  toolName: string
  status: 'running' | 'done' | 'error' | 'interrupted'
  /** Stable runtime id pairing this card with its tool_result event. */
  toolCallId?: string
  agentType?: string
  /** Human-readable agent name; sub-agent cards title as `Sub-agent: <agentName ?? agentType>`. */
  agentName?: string
  detail?: string
  todos?: TodoTodo[]
  /** #12 工具具名卡片：lightweight tool-call params forwarded by the main process. */
  toolInput?: Record<string, unknown>
  /** #12 read_files 中被敏感檔過濾擋住的路徑（UI 畫刪除線 + blocked 徽章）。 */
  blockedPaths?: string[]
  /** ADR-43 generated/viewed image metadata (no base64; preview loads lazily). */
  image?: ToolImage | { errorMessage: string }
}

/* ─── #12 工具具名卡片：語意化標題規格表 ─── */

/** Monochrome SVG glyph per tool family (shown left of the title). */
function toolIcon(name: string): React.ReactNode {
  switch (name) {
    case 'read_files':
    case 'read_subtree':
    case 'find_files':
      return <FileIcon size={16} />
    case 'list_directory':
      return <FolderIcon size={16} />
    case 'code_search':
      return <SearchIcon size={16} />
    case 'web_search':
      return <GlobeIcon size={16} />
    case 'glob':
      return <FolderIcon size={16} />
    case 'read_url':
      return <LinkIcon size={16} />
    case 'read_docs':
      return <LayersIcon size={16} />
    case 'run_terminal_command':
    case 'basher':
      return <TerminalIcon size={16} />
    case 'edit_transaction':
    case 'apply_patch':
    case 'str_replace':
    case 'propose_str_replace':
    case 'write_file':
    case 'propose_write_file':
      return <EditIcon size={16} />
    case 'write_todos':
      return <ListIcon size={16} />
    case 'query_index':
    case 'gravity_index':
      return <GaugeIcon size={16} />
    case 'think_deeply':
      return <SparkIcon size={16} />
    case 'update_subgoal':
      return <CheckCircleIcon size={16} />
    case 'skill':
      return <SparklesIcon size={16} />
    case 'ask_user':
      return <AlertCircleIcon size={16} />
    case 'spawn_agents':
      return <SpecialistIcon size={16} />
    case 'render_ui':
      return <PanelLeftIcon size={16} />
    // ADR-43 image tools: a picture frame for generation and an eye for
    // viewing — the generic bolt fallback misread both.
    case 'generate_image':
      return <ImageIcon size={16} />
    case 'view_image':
      return <EyeIcon size={16} />
    // ADR-41: reading a referenced conversation is a conversation action — a
    // speech bubble, not the generic bolt the unknown-tool fallback uses.
    case 'read_conversation':
      return <ChatIcon size={16} />
    default:
      // MCP tools are exposed as `<server>__<tool>` — give them a distinct plug glyph.
      if (name.includes('__')) return <PlugIcon size={16} />
      return <BoltIcon size={16} />
  }
}

function toolLabel(name: string): string {
  switch (name) {
    case 'read_files': return 'Read files'
    case 'read_subtree': return 'Read subtree'
    case 'list_directory': return 'List directory'
    case 'find_files': return 'Find files'
    case 'code_search': return 'Code search'
    case 'glob': return 'Glob files'
    case 'web_search': return 'Web search'
    case 'read_url': return 'Read URL'
    case 'read_docs': return 'Read docs'
    case 'run_terminal_command': return 'Run command'
    case 'basher': return 'Run command'
    case 'edit_transaction': return 'Edit transaction'
    case 'apply_patch': return 'Apply patch'
    case 'str_replace': return 'Edit file'
    case 'propose_str_replace': return 'Propose edit'
    case 'write_file': return 'Write file'
    case 'propose_write_file': return 'Propose file'
    case 'write_todos': return 'To-dos'
    case 'query_index': return 'Query index'
    case 'think_deeply': return 'Think deeply'
    case 'update_subgoal': return 'Update subgoal'
    case 'skill': return 'Load skill'
    case 'gravity_index': return 'Gravity index'
    case 'ask_user': return 'Ask user'
    case 'spawn_agents': return 'Spawn agents'
    case 'render_ui': return 'Render UI'
    case 'read_conversation': return 'Read conversation'
    case 'generate_image': return 'Generate image'
    case 'view_image': return 'View image'
    default:
      // MCP tools: `context7__fetch_docs` → `context7 · fetch docs`
      const sep = name.indexOf('__')
      if (sep > 0) {
        const server = name.slice(0, sep)
        const tool = name.slice(sep + 2).replace(/_/g, ' ')
        return `${server} · ${tool}`
      }
      return name.replace(/_/g, ' ')
  }
}

/** ADR-41: `read_conversation` returns JSON — pull out the readable parts. */
interface ReadConversationMeta {
  title?: string
  projectName?: string
  totalBlocks?: number
  nextOffset?: number | null
  content?: string
  error?: string
  message?: string
}

function parseReadConversationDetail(detail: string | undefined): ReadConversationMeta | null {
  if (!detail) return null
  try {
    const parsed = JSON.parse(detail) as unknown
    const raw = Array.isArray(parsed)
      ? ((parsed.find((part) => part && typeof part === 'object' && (part as { type?: unknown }).type === 'json') as { value?: unknown } | undefined)?.value ?? null)
      : parsed
    if (!raw || typeof raw !== 'object') return null
    return raw as ReadConversationMeta
  } catch {
    return null
  }
}

/** #12 樣式 B：常駐摘要 chips — the display-relevant tool-call facts. */
function toolSummaryChips(tool: ToolItem): { text: string; blocked?: boolean }[] {
  const input = tool.toolInput ?? {}
  const chips: { text: string; blocked?: boolean }[] = []
  const push = (v: unknown): void => {
    if (typeof v === 'string' && v.trim()) chips.push({ text: v })
  }
  switch (tool.toolName) {
    case 'generate_image': {
      push(input.prompt)
      push(input.aspect_ratio)
      if (input.image_path) push(input.image_path)
      const image = tool.image
      if (image && !('errorMessage' in image)) {
        if (image.editedFrom?.length) {
          chips.push({ text: `edited from ${image.editedFrom.join(', ')}` })
        }
        if (image.sourcePath) chips.push({ text: `from ${image.sourcePath}` })
      }
      return chips
    }
    case 'view_image': {
      push(input.image_id ?? input.image_path ?? 'list images')
      const image = tool.image
      if (image && !('errorMessage' in image) && image.image_id && !input.image_id) {
        chips.push({ text: image.image_id })
      }
      return chips
    }
    case 'read_files':
    case 'read_subtree': {
      const paths = Array.isArray(input.paths) ? (input.paths as string[]) : []
      const blocked = new Set(tool.blockedPaths ?? [])
      if (paths.length === 0) return []
      for (const p of paths) {
        chips.push({ text: p, blocked: blocked.has(p) })
      }
      return chips
    }
    case 'list_directory':
      push(input.path)
      return chips
    case 'glob':
      push(input.pattern)
      return chips
    case 'find_files':
      push(input.prompt)
      return chips
    case 'code_search':
      push(input.pattern)
      push(input.flags)
      push(input.cwd)
      return chips
    case 'web_search':
      push(input.query)
      return chips
    case 'read_url':
      push(input.url)
      return chips
    case 'read_docs':
      push(input.libraryTitle)
      push(input.topic)
      return chips
    case 'run_terminal_command':
    case 'basher':
      push(input.command)
      return chips
    case 'write_file':
    case 'propose_write_file':
    case 'str_replace':
    case 'propose_str_replace':
      push(input.path)
      return chips
    case 'apply_patch':
      push(input.path)
      return chips
    case 'edit_transaction': {
      const paths = Array.isArray(input.editPaths) ? (input.editPaths as string[]) : []
      for (const p of paths) chips.push({ text: p })
      return chips
    }
    case 'think_deeply':
      push(input.thought)
      return chips
    case 'update_subgoal':
      push(input.id)
      return chips
    case 'skill':
      push(input.name)
      return chips
    case 'gravity_index':
      push(input.action)
      push(input.query ?? input.slug)
      return chips
    case 'spawn_agents': {
      const types = Array.isArray(input.agentTypes) ? (input.agentTypes as string[]) : []
      if (types.length > 0) chips.push({ text: types.join(', ') })
      return chips
    }
    case 'ask_user':
      if (typeof input.questions === 'number') chips.push({ text: `${input.questions} questions` })
      return chips
    case 'write_todos': {
      const done = tool.todos?.filter((t) => t.completed).length ?? 0
      const total = tool.todos?.length ?? 0
      if (total > 0) chips.push({ text: `${done}/${total} completed` })
      return chips
    }
    case 'read_conversation': {
      // Name the referenced conversation instead of echoing its task id.
      const meta = parseReadConversationDetail(tool.detail)
      if (meta?.title) chips.push({ text: meta.title })
      if (meta?.projectName) chips.push({ text: meta.projectName })
      return chips
    }
    default:
      return []
  }
}

/** #12 結果數 chip：從已完成工具的 detail/output 提取簡短計數（code_search / glob / web_search…）。 */
function toolResultCount(tool: ToolItem): string | null {
  if (tool.status !== 'done' || typeof tool.detail !== 'string') return null
  if (tool.toolName === 'read_conversation') {
    const meta = parseReadConversationDetail(tool.detail)
    return typeof meta?.totalBlocks === 'number' ? `${meta.totalBlocks} blocks` : null
  }
  const d = tool.detail.trim()
  // m[2] is the unit ("matches"/"results"/…). The group MUST be capturing:
  // the original non-capturing (?:…) made m[2] always undefined and crashed
  // with 'Cannot read properties of undefined (reading toLowerCase)' whenever
  // a detail contained "N matches/results" (e.g. inside JSON payloads).
  const m = d.match(/(\d+)\s+(matches?|results?|files?|snippets?)/i)
  return m && m[2] ? `${m[1]} ${m[2].toLowerCase()}` : null
}

function copyText(text: string): void {
  void navigator.clipboard?.writeText(text).catch(() => {})
}

/** #21 訊息 footer 完成時間戳：同天顯示 HH:MM，跨天補上日期。 */
function formatMsgTime(ts?: number): string {
  if (!ts) return ''
  const d = new Date(ts)
  const sameDay = d.toDateString() === new Date().toDateString()
  if (sameDay) {
    return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
  }
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

/** Render markdown; code blocks carry a copy button and images open a zoomable
 *  preview (both part of the HTML, handled by one delegated click). */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const [preview, setPreview] = useState<{ src: string; alt?: string } | null>(null)

  const handleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const copyTarget = (e.target as HTMLElement).closest('.code-copy')
    if (copyTarget) {
      const pre = (copyTarget as HTMLElement).closest('pre')
      if (pre) {
        const clone = pre.cloneNode(true) as HTMLElement
        clone.querySelector('.code-copy')?.remove()
        copyText(clone.textContent ?? '')
        copyTarget.classList.add('copied')
        setTimeout(() => copyTarget.classList.remove('copied'), 1200)
      }
      return
    }

    const img = (e.target as HTMLElement).closest('img.md-image') as HTMLImageElement | null
    if (!img) return
    // Markdown may wrap the image in a link; the preview is the intent here.
    e.preventDefault()
    setPreview({ src: img.currentSrc || img.src, alt: img.alt })
  }

  // renderMarkdown = marked.parse + hljs.highlight + DOMPurify.sanitize, all
  // regex/string heavy. Cache per text so re-renders (typing in the composer,
  // stream chunks) never re-parse messages whose content didn't change.
  const html = useMemo(() => renderMarkdown(text), [text])

  return (
    <>
      <div
        className="markdown"
        onClick={handleClick}
        dangerouslySetInnerHTML={{ __html: html }}
      />
      {preview && (
        <ImageLightbox src={preview.src} alt={preview.alt} onClose={() => setPreview(null)} />
      )}
    </>
  )
})

export interface WebResult {
  title: string
  url?: string
  snippet?: string
}

/** Extract <think>...</think> blocks and strip any leaked function calls from raw text. */
export function extractThinkTags(rawText: string): { reasoning?: string; text: string; isThinking: boolean } {
  // Legacy transcripts may carry assistant items without a text field — never crash on them.
  if (typeof rawText !== 'string') return { text: '', isThinking: false }
  // Strip any raw function:suggest_followups blocks from visible assistant text
  let cleanedText = rawText.replace(/function:suggest_followups\s*\{[\s\S]*?\}/gi, '')
  cleanedText = cleanedText.replace(/<suggest_followups>[\s\S]*?<\/suggest_followups>/gi, '')

  if (!cleanedText.includes('<think>')) {
    return { text: cleanedText.trim(), isThinking: false }
  }

  const thinkEndIndex = cleanedText.indexOf('</think>')
  if (thinkEndIndex !== -1) {
    const thinkStart = cleanedText.indexOf('<think>')
    const reasoning = cleanedText.slice(thinkStart + '<think>'.length, thinkEndIndex).trim()
    const text = (cleanedText.slice(0, thinkStart) + cleanedText.slice(thinkEndIndex + '</think>'.length)).trim()
    return { reasoning: reasoning || undefined, text, isThinking: false }
  } else {
    const thinkStart = cleanedText.indexOf('<think>')
    const reasoning = cleanedText.slice(thinkStart + '<think>'.length)
    const text = cleanedText.slice(0, thinkStart).trim()
    return { reasoning: reasoning || undefined, text, isThinking: true }
  }
}
/**
 * #11 Plan 區塊特殊呈現: extract <PLAN>…</PLAN> (and legacy <cb_plan>) blocks
 * from assistant text so they render as a highlighted plan card instead of
 * drowning in normal markdown. Mirrors the upstream CLI's extractPlanFromBuffer.
 */
export function extractPlanBlocks(rawText: string): { text: string; plan?: string } {
  if (typeof rawText !== 'string') return { text: '' }
  const openIdx = rawText.search(/<PLAN>|<cb_plan>/)
  if (openIdx === -1) return { text: rawText }
  const openMatch = /<PLAN>|<cb_plan>/.exec(rawText.slice(openIdx))
  if (!openMatch) return { text: rawText }
  const openTag = openMatch[0]
  const closeTag = openTag === '<PLAN>' ? '</PLAN>' : '</cb_plan>'
  const bodyStart = openIdx + openTag.length
  const closeIdx = rawText.indexOf(closeTag, bodyStart)
  const plan = (closeIdx === -1 ? rawText.slice(bodyStart) : rawText.slice(bodyStart, closeIdx)).trim()
  // Strip the tags from the surrounding text either way.
  const rest =
    closeIdx === -1
      ? rawText.slice(0, openIdx)
      : rawText.slice(0, openIdx) + rawText.slice(closeIdx + closeTag.length)
  return { text: rest.trim(), plan: plan || undefined }
}

/** #11: highlighted plan card with a distinct border and title. */
export const PlanBox = memo(function PlanBox({ plan }: { plan: string }) {
  const [open, setOpen] = useState(true)
  return (
    <div className={`plan-box${open ? '' : ' collapsed'}`}>
      <div className="plan-head" onClick={() => setOpen((o) => !o)}>
        <span className="plan-icon"><ListIcon size={15} /></span>
        <span className="plan-label">Plan</span>
        <span className="plan-toggle">{open ? '−' : '+'}</span>
      </div>
      {open && (
        <div className="plan-content">
          <Markdown text={plan} />
        </div>
      )}
    </div>
  )
})

/** Try to extract search results from a tool output string (web_search / researcher tools). */
function parseWebResults(detail: string): WebResult[] | null {
  const candidates: unknown[] = []
  try {
    const parsed = JSON.parse(detail)
    if (Array.isArray(parsed)) candidates.push(...parsed)
    else if (parsed && typeof parsed === 'object') {
      const rec = parsed as Record<string, unknown>
      const dataRec = rec.data && typeof rec.data === 'object' ? (rec.data as Record<string, unknown>) : undefined
      const arr = rec.results ?? rec.items ?? rec.sources ?? dataRec?.sources
      if (Array.isArray(arr)) candidates.push(...arr)
      else candidates.push(parsed)
    }
  } catch {
    // Not JSON — maybe raw text with lines
    return null
  }
  const results = candidates
    .filter((c): c is Record<string, unknown> => c !== null && typeof c === 'object')
    .map((c) => ({
      title: String(c.title ?? c.name ?? ''),
      url: String(c.url ?? c.link ?? c.href ?? ''),
      snippet: String(c.snippet ?? c.description ?? c.text ?? '')
    }))
    .filter((r) => r.title || r.url)
  return results.length > 0 ? results.slice(0, 8) : null
}

function isSearchTool(name: string): boolean {
  const n = name.toLowerCase()
  return n.includes('web_search') || n.includes('search') || n.includes('researcher')
}

/** Clean up raw tool detail strings (e.g. format JSON nicely). */
export function formatToolDetail(detail: string): string {
  const trimmed = detail.trim()
  if (!trimmed) return ''
  // Media output parts arrive as a trailing `[<mediaType>]` marker line (see
  // normalizeEvent). Strip it so JSON metadata (e.g. a viewed image's path,
  // id and dimensions) still parses and pretty-prints.
  const parseable = trimmed.replace(/\s+\[[^\]\n]+\]$/, '')
  try {
    const parsed = JSON.parse(parseable)
    if (parsed && typeof parsed === 'object') {
      // Check if it's an error message object
      if (typeof parsed.errorMessage === 'string') {
        return parsed.errorMessage
      }
      if (typeof parsed.error === 'string') {
        return parsed.error
      }
      if (typeof parsed.message === 'string') {
        return parsed.message
      }
      // Check if it's a file_mutation_result from edit_transaction
      if (parsed.kind === 'file_mutation_result' && Array.isArray(parsed.actions)) {
        return parsed.actions
          .map((a: Record<string, unknown>) => {
            const act = String(a.action || 'modified')
            const path = String(a.path || '')
            const outcome = String(a.outcome || 'applied')
            return `${act === 'create' ? 'Created' : act === 'delete' ? 'Deleted' : 'Modified'} ${path} (${outcome})`
          })
          .join('\n')
      }
      // Check if it's an agentReceipt or spawn report array
      if (Array.isArray(parsed)) {
        if (parsed[0]?.agentReceipt) {
          return parsed
            .map((item) => {
              const r = item.agentReceipt
              const changed =
                Array.isArray(r?.changedFiles) && r.changedFiles.length > 0
                  ? ` (${r.changedFiles.length} files changed)`
                  : ''
              return `Agent: ${item.agentName || item.agentType || 'specialist'}\nStatus: ${r?.status || 'completed'}${changed}`
            })
            .join('\n\n')
        }
        if (parsed[0]?.validationStatus) {
          return parsed
            .map((item) => item.message || item.validationStatus || '')
            .filter(Boolean)
            .join('\n')
        }
      }
      return JSON.stringify(parsed, null, 2)
    }
  } catch {
    // Plain text
  }
  return detail
}

/** Render a todo checklist from a list of TodoTodo items. */
export const TodoCard = memo(function TodoCard({ todos, collapsed, onToggleCollapse, inline }: { todos: TodoTodo[]; collapsed?: boolean; onToggleCollapse?: () => void; inline?: boolean }) {
  if (!todos || todos.length === 0) return null
  const done = todos.filter((t) => t.completed).length
  return (
    <div className={`todo-card${collapsed ? ' collapsed' : ''}`}> 
      {!inline && (
        <div className="todo-header" onClick={onToggleCollapse} style={onToggleCollapse ? { cursor: 'pointer' } : undefined}>
          <span className="todo-list-icon"><ListIcon size={16} /></span>
          <span className="todo-title">To-dos</span>
          <span className="todo-progress">{done}/{todos.length}</span>
          {onToggleCollapse && <span className="todo-toggle"><ChevronDownIcon size={14} className={collapsed ? 'todo-chevron-collapsed' : ''} /></span>}
        </div>
      )}
      {!collapsed && (
        <ul className="todo-list">
          {todos.map((item, i) => (
            <li key={i} className={`todo-item${item.completed ? ' done' : ''}`}>
              <span className="todo-check">
                {item.completed ? '✓' : '○'}
              </span>
              <span className="todo-text">{item.task}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
})

export const ToolCard = memo(function ToolCard({ tool, isLast }: { tool: ToolItem; isLast: boolean }) {
  const running = tool.status === 'running' && isLast
  // Collapsed by default; click the header to expand the output
  const [open, setOpen] = useState(false)

  // Legacy transcripts may omit optional fields — never crash on them.
  const name = tool.toolName ?? 'tool'
  const isAgentCard = name.startsWith('agent:')

  // A successful generate_image result owns its metadata in the conversation
  // image row; expanding the tool card would only repeat the same JSON.
  // view_image renders no image row, so its card is the only place the viewed
  // image's facts live — it expands like every other tool card and reveals its
  // JSON output (the viewed path, image id, dimensions, mime).
  const hasImageSummary =
    name === 'generate_image' && Boolean(tool.image && !('errorMessage' in tool.image))
  const hasDetail = Boolean(tool.detail?.trim()) && !hasImageSummary
  const hasTodos = name === 'write_todos' && Array.isArray(tool.todos) && tool.todos.length > 0
  // generate_image carries its facts in the image row instead of a detail body,
  // so its header stays non-interactive rather than opening an empty panel.
  const expandable = hasTodos || hasDetail
  // Skip parsing/formatting entirely while the card stays collapsed
  const webResults = open && hasDetail && isSearchTool(name) ? parseWebResults(tool.detail ?? '') : null
  // ADR-41: show the referenced conversation's text, not a quote-escaped JSON blob.
  const readConversation =
    open && hasDetail && name === 'read_conversation' ? parseReadConversationDetail(tool.detail) : null
  const formattedDetail =
    open && hasDetail && !webResults && !readConversation && !hasTodos ? formatToolDetail(tool.detail ?? '') : null

  // For write_todos: show a summary in the header and render the checklist inline
  const todoSummary = hasTodos
    ? `${tool.todos!.filter((t) => t.completed).length}/${tool.todos!.length} completed`
    : ''

  const label = isAgentCard
    ? `Sub-agent: ${tool.agentName || name.slice('agent:'.length)}`
    : toolLabel(name)

  // #12 樣式 B：常駐語意化標題（icon + label + agent）與摘要 chips。
  // 摘要 chips 直接併入標題列：只顯示前 3 個，其餘收斂為「+N」，單行 ellipsis。
  const icon = isAgentCard ? <SpecialistIcon size={16} /> : toolIcon(name)
  const chips = isAgentCard ? [] : toolSummaryChips(tool)
  const visibleChips = chips.slice(0, 3)
  const hiddenChips = chips.length - visibleChips.length
  const resultCount = toolResultCount(tool)
  const blockedCount = tool.blockedPaths?.length ?? 0
  const allowedCount =
    name === 'read_files' && Array.isArray(tool.toolInput?.paths)
      ? (tool.toolInput.paths as string[]).length - blockedCount
      : null

  return (
    <div className={`tool-card ${tool.status}${running ? ' running' : ''}`}>
      <div
        className="tool-card-head"
        onClick={expandable ? () => setOpen((o) => !o) : undefined}
        style={expandable ? undefined : { cursor: 'default' }}
      >
        {running && <span className="tool-spinner">⟳</span>}
        <span className="tool-icon" aria-hidden="true">{icon}</span>
        <span className="tool-name">{label}</span>
        {tool.agentType && <span className="tool-agent">{tool.agentType}</span>}
        {visibleChips.length > 0 && !hasTodos && (
          <span className="tool-summary" aria-label="tool-call-summary">
            {visibleChips.map((c, i) => (
              <span key={i} className={`chip${c.blocked ? ' blocked-chip' : ''}`}>
                {c.blocked ? (
                  <>
                    <s className="blocked">{c.text}</s>
                    <span className="blocked-badge">blocked</span>
                  </>
                ) : (
                  c.text
                )}
              </span>
            ))}
            {hiddenChips > 0 && <span className="chip chip-more">+{hiddenChips}</span>}
          </span>
        )}
        {hasTodos && <span className="todo-summary-badge">{todoSummary}</span>}
        {tool.status === 'running' && <span className="tool-status-text">Running…</span>}
        {tool.status === 'error' && <span className="tool-status-text error">Failed</span>}
        {tool.status === 'interrupted' && <span className="tool-status-text">Interrupted</span>}
        {!running && tool.status === 'done' && (resultCount || allowedCount !== null) && (
          <span className="tool-result-count">
            {allowedCount !== null ? `${allowedCount}/${allowedCount + blockedCount} allowed` : resultCount}
          </span>
        )}
      </div>
      {hasTodos && open ? (
        <TodoCard todos={tool.todos!} inline />
      ) : open && hasDetail ? (
        <div className="tool-detail-wrap">
          {readConversation ? (
            <pre className="tool-detail">
              {readConversation.error
                ? (readConversation.message ?? readConversation.error)
                : (readConversation.content ?? '')}
            </pre>
          ) : webResults ? (
            <div className="web-results">
              {webResults.map((r, i) => (
                <a
                  key={i}
                  className="web-result"
                  href={r.url || undefined}
                  target="_blank"
                  rel="noreferrer"
                  onClick={(e) => e.stopPropagation()}
                >
                  <span className="web-title">{r.title || r.url}</span>
                  {r.snippet && <span className="web-snippet">{r.snippet.slice(0, 220)}</span>}
                  {r.url && <span className="web-url">{r.url}</span>}
                </a>
              ))}
            </div>
          ) : (
            <pre className="tool-detail">{formattedDetail}</pre>
          )}
        </div>
      ) : null}
    </div>
  )
})

/* ─── Generated images in the conversation body ─── */

/** A generated image is conversation content, not a folded process step. The
 *  tool card keeps the prompt/chips; this row owns the picture and its actions.
 *  Base64 never enters the transcript — previews are read lazily and kept in a
 *  tiny module cache so remounts do not re-read the same file. */
const IMAGE_DATA_CACHE_LIMIT = 8
const imageDataCache = new Map<string, string>()

function cacheImageData(path: string, dataUrl: string): void {
  imageDataCache.set(path, dataUrl)
  while (imageDataCache.size > IMAGE_DATA_CACHE_LIMIT) {
    const oldest = imageDataCache.keys().next().value
    if (oldest === undefined) break
    imageDataCache.delete(oldest)
  }
}

export const ImageMessage = memo(function ImageMessage({ image }: { image: ToolImage }) {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const [visible, setVisible] = useState(() => imageDataCache.has(image.path))
  const [src, setSrc] = useState<string | null>(() => imageDataCache.get(image.path) ?? null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [preview, setPreview] = useState(false)

  // Long transcripts replay every tool card; only pull an image's base64 once
  // the row approaches the viewport. The module cache keeps remounts cheap.
  useEffect(() => {
    if (visible) return
    const host = hostRef.current
    if (!host || typeof IntersectionObserver === 'undefined') {
      setVisible(true)
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return
        setVisible(true)
        observer.disconnect()
      },
      { rootMargin: '400px 0px' },
    )
    observer.observe(host)
    return () => observer.disconnect()
  }, [visible])

  useEffect(() => {
    if (!visible || src) return
    let cancelled = false
    setLoadError(null)
    const api = (window as unknown as {
      AnyBuff?: { readFileData?: (path: string) => Promise<unknown> }
    }).AnyBuff
    if (!api?.readFileData) {
      setLoadError('Image preview is unavailable in this shell.')
      return
    }
    void Promise.resolve(api.readFileData(image.path))
      .then((result) => {
        if (cancelled || !result || typeof result !== 'object') return
        const data = result as {
          ok?: boolean
          kind?: string
          mime?: string
          base64?: string
        }
        if (data.ok && data.kind === 'image' && data.mime && data.base64) {
          const dataUrl = `data:${data.mime};base64,${data.base64}`
          cacheImageData(image.path, dataUrl)
          setSrc(dataUrl)
          return
        }
        setLoadError(
          data.ok === false && typeof (result as { error?: unknown }).error === 'string'
            ? String((result as { error: string }).error)
            : 'Preview unavailable for this image.',
        )
      })
      .catch(() => {
        if (!cancelled) setLoadError('Preview unavailable for this image.')
      })
    return () => {
      cancelled = true
    }
  }, [image.path, src, visible])

  const imageId = image.image_id
  const label = imageId ?? image.image_path ?? 'image'
  // Only `generate_image` results become conversation image rows; `view_image`
  // stays a folded tool card, so an image row is always a generated image.
  const title = 'Generated image'
  const HeaderIcon = ImageIcon
  const tooLarge = Boolean(loadError && /larger than 8 mb/i.test(loadError))

  const copy = (value: string): void => {
    void navigator.clipboard.writeText(value)
  }

  const openExternal = (): void => {
    const open = (window as unknown as {
      AnyBuff?: { openPathExternal?: (path: string) => Promise<unknown> }
    }).AnyBuff?.openPathExternal
    void open?.(image.path)
  }

  return (
    <div className="msg-row assistant" ref={hostRef}>
      <div className="image-message">
        <div className="image-message-head">
          <span className="image-message-icon" aria-hidden="true"><HeaderIcon size={15} /></span>
          <span className="image-message-title">{title}</span>
          {image.model && (
            <span className="image-message-model" title={image.model}>{image.model}</span>
          )}
        </div>

        {src ? (
          <button
            type="button"
            className="image-message-frame"
            title="Click to enlarge"
            aria-label="Open image preview"
            onClick={() => setPreview(true)}
          >
            <img src={src} alt={label} loading="lazy" draggable={false} />
          </button>
        ) : (
          <div className={`image-message-status${loadError ? ' error' : ''}`}>
            {loadError
              ? tooLarge
                ? `Image saved at ${image.path} (too large to preview)`
                : loadError
              : 'Loading image…'}
          </div>
        )}

        <div className="image-message-meta">
          <span>{image.width}×{image.height}</span>
          <span>{image.mimeType}</span>
          {imageId && <span className="image-message-id">{imageId}</span>}
          {image.editedFrom?.length ? (
            <span>edited from {image.editedFrom.join(', ')}</span>
          ) : null}
          {image.sourcePath ? <span>from {image.sourcePath}</span> : null}
        </div>

        <div className="image-message-actions">
          {imageId && (
            <button className="mini-btn" onClick={() => copy(imageId)}>
              Copy image ID
            </button>
          )}
          <button className="mini-btn" onClick={() => copy(image.path)}>
            Copy path
          </button>
          <button className="mini-btn" onClick={openExternal}>
            Open
          </button>
        </div>
      </div>
      {preview && src && (
        <ImageLightbox src={src} alt={label} onClose={() => setPreview(false)} />
      )}
    </div>
  )
})

/** Collapsible thought process (reasoning / <think>) block */
export const ThoughtBlock = memo(function ThoughtBlock({
  reasoning,
  streaming
}: {
  reasoning: string
  streaming: boolean
}) {
  // Collapsed by default; clicking the header expands it.
  const [open, setOpen] = useState(false)

  const trimmed = reasoning.trim()
  if (!trimmed && !streaming) return null

  return (
    <div className={`thought-block ${streaming ? 'thinking' : 'done'}`}>
      <div
        className="thought-head"
        onClick={() => setOpen((o) => !o)}
      >
        <span className="thought-icon"><SparkIcon size={14} /></span>
        <span className="thought-label">{streaming ? 'Thinking…' : 'Thinking'}</span>
      </div>
      {open && (
        <div className="thought-content">
          <div className="thought-text">{trimmed}</div>
          {streaming && <span className="caret" />}
        </div>
      )}
    </div>
  )
})

export const UserBubble = memo(function UserBubble({ text, onRevert, ts }: { text: string; onRevert?: () => void; ts?: number }) {
  return (
    <div className="msg-row user">
      <div className="msg-stack user">
        <div className="user-bubble">
          <span className="user-text">{text}</span>
        </div>
        {(ts || onRevert || text.trim()) && (
          <span className="msg-footer" onClick={(e) => e.stopPropagation()}>
            {/* 時間戳與按鈕同一組：整組 hover 才顯現（見 .msg-actions） */}
            <span className="msg-actions">
              {ts && <span className="msg-time">{formatMsgTime(ts)}</span>}
              {onRevert && (
                <button className="mini-btn danger" title="Revert file changes and restore this message for editing" onClick={onRevert}>
                  <UndoIcon size={12} />
                </button>
              )}
              {text.trim() && (
                <button className="mini-btn" title="Copy" onClick={() => copyText(text)}>
                  <CopyIcon size={12} />
                </button>
              )}
            </span>
          </span>
        )}
      </div>
    </div>
  )
})

export const AssistantBubble = memo(function AssistantBubble({
  text,
  plan: planProp,
  streaming,
  ts,
  model,
  isFinal = true,
  onFork,
  messageIndex
}: {
  text: string
  /** 過程收闔: the timeline builder (utils/chat-groups) already lifted the reasoning
   *  into its process group and extracted the <PLAN> box; the fallbacks below
   *  keep the bubble self-sufficient for any other caller. */
  plan?: string
  streaming: boolean
  ts?: number
  /** 完成該則訊息的模型 id（`provider/model`）— footer 顯示去掉 provider 前綴的模型名。 */
  model?: string
  /** Only the turn's final answer owns the footer (model + timestamp + copy);
   *  transitional narration between tool calls renders neither
   *  (chat-groups marks it via BodyNode.isFinal). */
  isFinal?: boolean
  /** Branch action (footer, right of Copy): fork the conversation at this
   *  timeline index. Omit the handler to hide the button (drafts, previews). */
  onFork?: (messageIndex: number) => void
  /** Source transcript index of this bubble (see BodyNode.index). */
  messageIndex?: number
}) {
  // Regex-extract  thinking blocks once per text — not once per parent render.
  const extracted = useMemo(() => extractThinkTags(text), [text])
  // #11: pull <PLAN>…</PLAN> out of the remaining text for the plan card.
  const planExtracted = useMemo(() => extractPlanBlocks(extracted.text), [extracted.text])
  const mainText = planExtracted.text
  const plan = planProp ?? planExtracted.plan
  const showCopy = isFinal && Boolean(mainText.trim())
  // Fork needs both a host-side handler and this bubble's transcript index.
  // Plan-only answers fork too — the timeline still ends at this turn.
  const showFork = isFinal && Boolean(onFork) && typeof messageIndex === 'number'
  // Transitional messages get no footer at all — the date/time belongs to the
  // final answer just like the copy button.
  const showFooter =
    isFinal && (Boolean(mainText.trim()) || Boolean(plan && ts) || showFork)

  return (
    <div className="msg-row assistant">
      <div className="msg-stack assistant">
        <div className="assistant-bubble">
          {/* #11: the plan card comes FIRST so the spec is always prominent. */}
          {plan && <PlanBox plan={plan} />}
          {mainText.trim() && <Markdown text={mainText} />}
          {streaming && <span className="caret" />}
        </div>
        {/* #21/#25 footer：只有「看得見的助手內容」才蓋時間戳——純思考訊息
            （thinking 後接工具呼叫／執行、text 為空）不顯示，避免時間蓋在
            thinking 區塊與後續工具卡之間。plan-only 仍以 plan 為可見內容。
            Boolean()：ts 為 0 時（formatMsgTime 亦視為無時間戳）不可讓 JSX
            渲染出字面「0」。 */}
        {showFooter && (
          <span className="msg-footer" onClick={(e) => e.stopPropagation()}>
            {/* 時間戳與複製按鈕同一組：整組 hover 才顯現（見 .msg-actions） */}
            <span className="msg-actions">
              {/* 順序：模型名稱 → 時間 → 複製按鈕；模型名顯示去掉 provider 前綴的名字 */}
              {model && <span className="msg-model">{model.split('/').pop() || model}</span>}
              {ts && <span className="msg-time">{formatMsgTime(ts)}</span>}
              {showCopy && (
                <button className="mini-btn" title="Copy" onClick={() => copyText(mainText)}>
                  <CopyIcon size={12} />
                </button>
              )}
              {showFork && (
                <button
                  className="mini-btn"
                  title="Fork conversation from here"
                  aria-label="Fork conversation from here"
                  onClick={() => onFork?.(messageIndex as number)}
                >
                  <ForkIcon size={12} />
                </button>
              )}
            </span>
          </span>
        )}
      </div>
    </div>
  )
})
