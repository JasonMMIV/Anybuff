/**
 * #8 對話匯出（UI Export 選單）— conversation → Markdown serializer.
 *
 * Mirrors the upstream CLI `/copy` format (cli/src/commands/copy-conversation.ts):
 * role headings (`## User` / `## Assistant` / `## Error`), reasoning as a
 * blockquote, tool calls with their inputs & outputs in fenced code blocks
 * (JSON envelopes pretty-printed), todo checklists and file-change summaries —
 * so the exported file can be handed to another coding agent/session that
 * parses role boundaries out of Markdown.
 *
 * Input shape is the persisted transcript entry (host-core TaskMessage /
 * renderer ChatItem subset) — the same entries AnyBuff:getTaskView returns.
 * Unlike the CLI's clipboard variant there is no byte budget: a full export
 * keeps everything, byte-for-byte (no whitespace normalization anywhere).
 *
 * The UI export dialog narrows that file down before it is written:
 *   - tool results can be omitted entirely, summarized as one line per tool
 *     (tool + key parameters + status/condensed diff), or kept in full;
 *   - reasoning is opt-in.
 * `serializeConversationToMarkdown` keeps the old full-output defaults so the
 * serializer stays backward compatible; the dialog passes its own defaults.
 */

/** ADR-43 image metadata; never base64 pixels. */
export interface ExportToolImage {
  image_id?: string
  image_path?: string
  path?: string
  mimeType?: string
  width?: number
  height?: number
  model?: string
  editedFrom?: string[]
  sourcePath?: string
  viewed?: boolean
}

/** Minimal structural view of a persisted transcript tool entry. */
export interface ExportToolMessage {
  toolName?: string
  status?: string
  agentType?: string
  agentName?: string
  detail?: string
  todos?: Array<{ task: string; completed?: boolean }> | null
  toolInput?: unknown
  blockedPaths?: string[]
  image?: ExportToolImage | { errorMessage: string }
}

/** Minimal structural view of a persisted transcript message we can serialize. */
export interface ExportMessage {
  kind?: string
  text?: string
  reasoning?: string
  files?: Array<{ path: string; action: string }>
  tool?: ExportToolMessage
}

export interface SerializedConversation {
  text: string
  /** Number of rendered role messages (user / assistant / error) in the file. */
  messageCount: number
  /** Whether any message, tool summary, todo list, or file-change row rendered. */
  hasContent: boolean
}

/** How much of each tool execution result the export keeps. */
export type ToolResultExportMode = 'none' | 'summary' | 'full'

export interface ExportOptions {
  /** Tool results: omit tool cards, summarize them, or keep full output. */
  toolResults?: ToolResultExportMode
  /** Include assistant reasoning and reasoning-bearing tool input (think_deeply). */
  includeReasoning?: boolean
}

interface ResolvedExportOptions {
  toolResults: ToolResultExportMode
  includeReasoning: boolean
}

function resolveExportOptions(options?: ExportOptions): ResolvedExportOptions {
  return {
    toolResults: options?.toolResults ?? 'full',
    includeReasoning: options?.includeReasoning ?? true,
  }
}

/** Human-friendly tool label, e.g. `read_files` -> `Read Files`. */
function toolDisplayName(toolName: string): string {
  if (toolName === 'list_directory') return 'List Directories'
  return toolName.replace(/_/g, ' ').replace(/\b\w/g, (l) => l.toUpperCase())
}

/**
 * Summary-mode label. Acronyms and MCP ids are spelled the way the chat UI
 * shows them, while full exports keep the legacy `toolDisplayName` format.
 */
function toolSummaryDisplayName(toolName: string): string {
  if (toolName === 'read_url') return 'Read URL'
  if (toolName === 'read_docs') return 'Read Docs'
  if (toolName === 'render_ui') return 'Render UI'
  if (toolName === 'str_replace') return 'Replace Text'
  if (toolName === 'propose_str_replace') return 'Propose Replace'
  const sep = toolName.indexOf('__')
  if (sep > 0) {
    const server = toolName.slice(0, sep)
    const tool = toolName.slice(sep + 2).replace(/_/g, ' ')
    return `${server} · ${tool}`
  }
  return toolDisplayName(toolName)
}

/** Fence tool bodies so they read as code, never as markdown that can leak out. */
function fence(content: string, lang = ''): string {
  // Avoid breaking out of the fence if the content itself contains ```.
  const ticks = content.includes('```') ? '````' : '```'
  return `${ticks}${lang}\n${content}\n${ticks}`
}

function exportImageMetadata(tool: ExportToolMessage): ExportToolImage | null {
  const image = tool.image
  if (!image || 'errorMessage' in image) return null
  return {
    ...(image.image_id ? { image_id: image.image_id } : {}),
    ...(image.image_path ? { image_path: image.image_path } : {}),
    ...(image.path ? { path: image.path } : {}),
    ...(image.mimeType ? { mimeType: image.mimeType } : {}),
    ...(typeof image.width === 'number' ? { width: image.width } : {}),
    ...(typeof image.height === 'number' ? { height: image.height } : {}),
    ...(image.model ? { model: image.model } : {}),
    ...(image.editedFrom?.length ? { editedFrom: [...image.editedFrom] } : {}),
    ...(image.sourcePath ? { sourcePath: image.sourcePath } : {}),
    ...(image.viewed !== undefined ? { viewed: image.viewed } : {}),
  }
}

function renderToolInput(input: unknown): string {
  if (input == null) return ''
  try {
    return JSON.stringify(input, null, 2)
  } catch {
    return String(input)
  }
}

/** Hide a reasoning-bearing tool argument when reasoning is opted out. */
function toolInputForExport(tool: ExportToolMessage, includeReasoning: boolean): unknown {
  if (includeReasoning || tool.toolName !== 'think_deeply') return tool.toolInput
  const input = asRecord(tool.toolInput)
  if (!input) return undefined
  const rest = { ...input }
  delete rest.thought
  return Object.keys(rest).length > 0 ? rest : undefined
}

/**
 * Tool results are stored as strings; many are a JSON envelope. Pretty-print
 * when the string parses as JSON so the transcript is readable; otherwise keep
 * the raw text. Returns the fence language to use alongside the body.
 */
function renderToolOutput(output: string): { body: string; lang: string } {
  const trimmed = output.trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return { body: JSON.stringify(JSON.parse(trimmed), null, 2), lang: 'json' }
    } catch {
      // Not valid JSON — fall through to raw.
    }
  }
  return { body: output, lang: '' }
}

/**
 * A list rendered as one segment (items joined with single newlines) so the
 * section separator in the body stays a blank line but list items don't
 * become separate paragraphs.
 */
function listSegment(header: string, items: string[]): string {
  if (items.length === 0) return ''
  return `${header}\n${items.join('\n')}`
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function parseDetail(detail?: string): unknown {
  const trimmed = detail?.trim()
  if (!trimmed) return null
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null
  try {
    return JSON.parse(trimmed)
  } catch {
    return null
  }
}

/**
 * Unwrap the tool-result envelope the host stores (`[{type:'json',value:…}]`
 * or `[{type:'text',text:…}]`) into its logical values.
 */
function parseJsonParts(detail?: string): unknown[] {
  const parsed = parseDetail(detail)
  if (parsed === null) return []
  const parts: unknown[] = []
  const visit = (value: unknown, depth: number): void => {
    if (depth > 4) return
    if (Array.isArray(value)) {
      for (const item of value) {
        const record = asRecord(item)
        if (record && record.type === 'json' && 'value' in record) {
          visit(record.value, depth + 1)
        } else if (record && record.type === 'text' && typeof record.text === 'string') {
          parts.push(record.text)
        } else {
          visit(item, depth + 1)
        }
      }
      return
    }
    const record = asRecord(value)
    if (record && record.type === 'json' && 'value' in record) {
      visit(record.value, depth + 1)
      return
    }
    parts.push(value)
  }
  visit(parsed, 0)
  return parts
}

function findNumberField(value: unknown, keys: string[], depth = 0): number | null {
  if (depth > 4) return null
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findNumberField(item, keys, depth + 1)
      if (found !== null) return found
    }
    return null
  }
  const record = asRecord(value)
  if (!record) return null
  for (const key of keys) {
    const candidate = record[key]
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate
  }
  for (const candidate of Object.values(record)) {
    const found = findNumberField(candidate, keys, depth + 1)
    if (found !== null) return found
  }
  return null
}

function exitCodeFromDetail(detail?: string): number | null {
  const parsed = parseDetail(detail)
  if (parsed !== null) {
    const fromJson = findNumberField(parsed, ['exitCode', 'exit_code'])
    if (fromJson !== null) return fromJson
  }
  // Plain-text fallback only trusts a standalone status line, never an "exit 1"
  // mentioned inside the command's own stdout.
  const match = (detail ?? '').match(/(?:^|\n)\s*exit(?:\s+code)?\s*[:=]?\s*(-?\d+)\s*$/im)
  return match ? Number(match[1]) : null
}

function detailErrorMessage(detail?: string): string | null {
  for (const part of parseJsonParts(detail)) {
    const record = asRecord(part)
    if (!record) continue
    for (const key of ['errorMessage', 'error']) {
      const value = record[key]
      if (typeof value === 'string' && value.trim()) return value.trim()
      const nested = asRecord(value)
      if (nested && typeof nested.message === 'string' && nested.message.trim()) {
        return nested.message.trim()
      }
    }
  }
  const text = detail?.trim() ?? ''
  return /^error\b[:\s]/i.test(text) ? text.split(/\r?\n/)[0].trim() : null
}

function firstOutputLine(detail?: string): string | null {
  for (const part of parseJsonParts(detail)) {
    if (typeof part === 'string') {
      const line = part.split(/\r?\n/).map((l) => l.trim()).find(Boolean)
      if (line) return line
    }
    const record = asRecord(part)
    if (!record) continue
    for (const key of ['stderr', 'stdout', 'message']) {
      const value = record[key]
      if (typeof value !== 'string') continue
      const line = value.split(/\r?\n/).map((l) => l.trim()).find(Boolean)
      if (line) return line
    }
  }
  return (detail ?? '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? null
}

/** Text fields inside a result envelope, for diff-line counting. */
function detailPlainText(detail?: string): string {
  const parts = parseJsonParts(detail)
  if (parts.length === 0) return detail ?? ''
  const texts: string[] = []
  for (const part of parts) {
    if (typeof part === 'string') {
      texts.push(part)
      continue
    }
    const record = asRecord(part)
    if (!record) continue
    for (const key of ['stdout', 'stderr', 'message', 'diff', 'output']) {
      if (typeof record[key] === 'string') texts.push(record[key])
    }
  }
  return texts.length > 0 ? texts.join('\n') : (detail ?? '')
}

/**
 * Only count `+`/`-` lines when the result actually looks like a mutation
 * summary or a unified diff. A `write_file` result that embeds Markdown bullets
 * or YAML must not become a fabricated `+N, -M`.
 */
function hasDiffEvidence(text: string): boolean {
  if (/^(applied|edited|patched|modified|updated)\b/i.test(text.trim())) return true
  return /(^|\n)(diff --git |@@ |\+\+\+ |--- )/.test(text)
}

/** Condensed unified-diff stats (`+15, -3`) when the result carries a diff. */
function diffStatsFromDetail(detail?: string): { added: number; removed: number } | null {
  const text = detailPlainText(detail)
  if (!hasDiffEvidence(text)) return null
  let added = 0
  let removed = 0
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+')) added += 1
    else if (line.startsWith('-')) removed += 1
  }
  return added > 0 || removed > 0 ? { added, removed } : null
}

/** Paths carried by a `file_mutation_result` envelope (edit tools). */
function fileMutationPaths(detail?: string): string[] {
  const parsed = parseDetail(detail)
  if (parsed === null) return []
  const found: string[] = []
  const visit = (value: unknown, depth: number): void => {
    if (depth > 4 || found.length > 0) return
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1)
      return
    }
    const record = asRecord(value)
    if (!record) return
    if (record.kind === 'file_mutation_result' && Array.isArray(record.actions)) {
      for (const action of record.actions) {
        const actionRecord = asRecord(action)
        if (actionRecord && typeof actionRecord.path === 'string' && actionRecord.path.trim()) {
          found.push(actionRecord.path.trim())
        }
      }
      return
    }
    for (const candidate of Object.values(record)) visit(candidate, depth + 1)
  }
  visit(parsed, 0)
  return found
}

function clampText(value: string, max: number): string {
  const oneLine = value.replace(/\s+/g, ' ').trim()
  return oneLine.length > max ? `${oneLine.slice(0, Math.max(0, max - 1))}…` : oneLine
}

function inlineCode(value: string): string {
  const text = value.replace(/\s+/g, ' ').trim()
  const ticks = text.includes('`') ? '``' : '`'
  return `${ticks}${text}${ticks}`
}

// Safe scalar names for unknown/MCP tools. Never dump arbitrary arguments — a
// token or credential hidden in a custom tool input must not leak into a file.
const FALLBACK_PARAM_KEYS = new Set([
  'path',
  'paths',
  'query',
  'command',
  'pattern',
  'url',
  'name',
  'title',
  'id',
  'topic',
  'prompt',
  'selector',
  'pageId',
  'expression',
  'function',
  'script',
  'action',
  'slug',
  'libraryTitle',
])

// Tools that may carry a unified diff (whole-file writes are handled above and
// never count embedded `+`/`-` content as a diff).
const FILE_EDIT_TOOLS = new Set([
  'str_replace',
  'propose_str_replace',
  'apply_patch',
  'edit_transaction',
  'replace_range',
  'rewrite_symbol',
])

/** Key parameters that identify what a tool call actually did. */
function toolParams(tool: ExportToolMessage, includeReasoning: boolean): string {
  const input = asRecord(tool.toolInput)
  const chunks: string[] = []
  const push = (value: unknown, max = 140): void => {
    if (typeof value === 'string' && value.trim()) chunks.push(inlineCode(clampText(value, max)))
  }
  const pushPaths = (paths: unknown): void => {
    if (!Array.isArray(paths)) return
    const clean = paths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    if (clean.length === 0) return
    const shown = clean.slice(0, 3).map((p) => inlineCode(clampText(p, 90))).join(', ')
    chunks.push(clean.length > 3 ? `${shown} +${clean.length - 3} more` : shown)
  }

  switch (tool.toolName) {
    case 'read_files':
    case 'read_subtree':
      pushPaths(input?.paths)
      break
    case 'list_directory':
      push(input?.path)
      break
    case 'glob':
      push(input?.pattern)
      push(input?.cwd)
      break
    case 'find_files':
      push(input?.prompt)
      break
    case 'code_search':
      push(input?.pattern)
      push(input?.flags)
      push(input?.cwd)
      break
    case 'web_search':
      push(input?.query)
      push(input?.depth)
      break
    case 'read_url':
      push(input?.url)
      break
    case 'read_docs':
      push(input?.libraryTitle)
      push(input?.topic)
      break
    case 'run_terminal_command':
    case 'basher':
      push(input?.command)
      push(input?.cwd)
      break
    case 'write_file':
    case 'propose_write_file':
    case 'str_replace':
    case 'propose_str_replace':
      push(input?.path)
      break
    case 'apply_patch':
      push(input?.path)
      push(input?.operation)
      break
    case 'edit_transaction': {
      const editPaths = input?.editPaths
      if (Array.isArray(editPaths) && editPaths.length > 0) {
        pushPaths(editPaths)
      } else {
        pushPaths(fileMutationPaths(tool.detail))
      }
      break
    }
    case 'create_file':
    case 'delete_file':
    case 'replace_range':
    case 'rewrite_symbol':
      push(input?.path)
      break
    case 'move_file':
      push(input?.path)
      push(input?.newPath)
      break
    case 'generate_image':
      push(input?.prompt)
      push(input?.aspect_ratio)
      if (input?.image_path) push(input.image_path)
      if (Array.isArray(input?.image_ids)) pushPaths(input.image_ids)
      break
    case 'view_image':
      push(input?.image_id ?? input?.image_path ?? 'list images')
      break
    case 'think_deeply':
      // The thought IS reasoning — honour the dialog's reasoning opt-in even
      // though it arrives as a tool argument.
      if (includeReasoning) push(input?.thought, 120)
      break
    case 'update_subgoal':
      push(input?.id)
      break
    case 'skill':
      push(input?.name)
      break
    case 'gravity_index':
      push(input?.action)
      push(input?.query ?? input?.slug)
      break
    case 'spawn_agents': {
      const types = Array.isArray(input?.agentTypes) ? input.agentTypes : []
      const names = types.filter((t): t is string => typeof t === 'string')
      if (names.length > 0) {
        const shown = names.slice(0, 3).map((t) => inlineCode(t)).join(', ')
        chunks.push(names.length > 3 ? `${shown} +${names.length - 3} more` : shown)
      }
      break
    }
    case 'ask_user': {
      const count = input?.questions
      if (typeof count === 'number' && count > 0) {
        chunks.push(`${count} question${count === 1 ? '' : 's'}`)
      }
      break
    }
    default: {
      // Unknown/MCP tools: keep the first couple of scalar arguments when the
      // transcript forwards them (older entries may carry their raw input).
      if (input) {
        const entries = Object.entries(input)
          .filter(
            ([key, value]) =>
              FALLBACK_PARAM_KEYS.has(key) &&
              ['string', 'number', 'boolean'].includes(typeof value)
          )
          .slice(0, 2)
        for (const [key, value] of entries) {
          if (typeof value === 'string') {
            chunks.push(`${key}: ${inlineCode(clampText(value, 100))}`)
          } else {
            chunks.push(`${key}: ${String(value)}`)
          }
        }
      }
      break
    }
  }
  return chunks.join(' ')
}

/** Compact result count / size for read, search, and web tools. */
function resultCount(tool: ExportToolMessage): string | null {
  const name = tool.toolName ?? ''
  const input = asRecord(tool.toolInput)
  if (name === 'read_files' || name === 'read_subtree') {
    const paths = Array.isArray(input?.paths)
      ? input.paths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
      : []
    if (paths.length > 0) {
      const blocked = tool.blockedPaths?.length ?? 0
      const allowed = Math.max(0, paths.length - blocked)
      return blocked > 0
        ? `${allowed}/${paths.length} files`
        : `${paths.length} file${paths.length === 1 ? '' : 's'}`
    }
  }

  if (name === 'web_search') {
    for (const part of parseJsonParts(tool.detail)) {
      const record = asRecord(part)
      if (!record) continue
      for (const key of ['results', 'items', 'sources']) {
        const list = record[key]
        if (Array.isArray(list)) {
          return `${list.length} result${list.length === 1 ? '' : 's'}`
        }
      }
    }
    const resultLike = parseJsonParts(tool.detail).filter((part) => {
      const record = asRecord(part)
      return Boolean(
        record &&
          (typeof record.url === 'string' ||
            typeof record.title === 'string' ||
            typeof record.link === 'string')
      )
    }).length
    if (resultLike > 0) return `${resultLike} result${resultLike === 1 ? '' : 's'}`
  }

  for (const part of parseJsonParts(tool.detail)) {
    const record = asRecord(part)
    if (!record) continue
    for (const key of ['results', 'items', 'sources']) {
      const list = record[key]
      if (Array.isArray(list)) return `${list.length} ${key}`
    }
  }

  const match = (tool.detail ?? '').match(/(\d+)\s+(matches?|results?|files?|snippets?|symbols?)/i)
  return match ? `${match[1]} ${match[2].toLowerCase()}` : null
}

/** One-line status: exit code, result count, condensed diff, or failure reason. */
function summarizeResultStatus(tool: ExportToolMessage): string {
  const name = tool.toolName ?? ''
  const status = tool.status ?? 'done'
  if (status === 'running') return 'running'
  if (status === 'interrupted') return 'interrupted'

  const error = detailErrorMessage(tool.detail)
  if (status === 'error') {
    const reason = error ?? firstOutputLine(tool.detail)
    return reason ? `failed: ${clampText(reason, 140)}` : 'failed'
  }

  if (name === 'run_terminal_command' || name === 'basher') {
    const exitCode = exitCodeFromDetail(tool.detail)
    if (exitCode !== null) {
      if (exitCode === 0) return 'exit 0'
      const reason = error ?? firstOutputLine(tool.detail)
      return reason ? `exit ${exitCode}: ${clampText(reason, 140)}` : `exit ${exitCode}`
    }
    return 'completed'
  }

  if (error) return `failed: ${clampText(error, 140)}`

  // Never turn the thought text into a result count / status detail: the
  // thought itself is either a param (reasoning on) or hidden (off).
  if (name === 'think_deeply') return 'completed'

  if (name === 'write_todos' && Array.isArray(tool.todos)) {
    const total = tool.todos.length
    const done = tool.todos.filter((todo) => todo.completed).length
    return total > 0 ? `${done}/${total} completed` : 'completed'
  }

  // Whole-file writes never carry a diff; report their own outcome instead of
  // counting `+`/`-` lines in embedded file content.
  if (name === 'write_file' || name === 'propose_write_file') {
    const match = (tool.detail ?? '').match(/\b(\d+)\s+lines?\b/i)
    return match ? `wrote ${match[1]} lines` : 'written'
  }
  if (name === 'create_file') return 'created'
  if (name === 'delete_file') return 'deleted'
  if (name === 'move_file') return 'moved'

  if (FILE_EDIT_TOOLS.has(name)) {
    const stats = diffStatsFromDetail(tool.detail)
    if (stats) return `+${stats.added}, -${stats.removed}`
    const input = asRecord(tool.toolInput)
    if (name === 'str_replace' || name === 'propose_str_replace') {
      const replacements = input?.replacements
      if (typeof replacements === 'number' && replacements > 0) {
        return `${replacements} replacement${replacements === 1 ? '' : 's'}`
      }
    }
    const operation = typeof input?.operation === 'string' ? input.operation.toLowerCase() : ''
    if (operation === 'create') return 'created'
    if (operation === 'delete') return 'deleted'
    if (operation === 'update' || operation === 'replace') return 'updated'
    return 'applied'
  }

  return resultCount(tool) ?? 'completed'
}

/** Render one tool entry as a compact one-liner for `summary` mode. */
function renderToolSummary(
  message: ExportMessage,
  out: string[],
  options: ResolvedExportOptions
): void {
  const tool = message.tool
  const name = tool?.toolName
  if (!name) return

  if (name.startsWith('agent:') && tool.agentType) {
    const label = tool.agentName ?? tool.agentType
    const status =
      tool.status === 'error'
        ? 'failed'
        : tool.status === 'running'
          ? 'running'
          : tool.status === 'interrupted'
            ? 'interrupted'
            : 'completed'
    out.push(
      `### ⤷ Subagent: ${label}${tool.agentName ? ` (${tool.agentType})` : ''} — ${status}`
    )
    out.push('### ⤶ End subagent')
    return
  }

  // Tools executed inside a sub-agent carry the spawning agent's type — note
  // it so a flat transcript still shows where the call came from.
  if (tool.agentType) out.push(`> _subagent: ${tool.agentType}_`)

  const display = toolSummaryDisplayName(name)
  const params = toolParams(tool, options.includeReasoning)
  out.push(`**🛠 ${display}**${params ? ` ${params}` : ''} → ${summarizeResultStatus(tool)}`)

  const image = exportImageMetadata(tool)
  if (image) {
    out.push(
      `> _Image: ${image.image_id ?? image.image_path ?? image.path ?? 'image'}` +
        `${image.editedFrom?.length ? ` (edited from ${image.editedFrom.join(', ')})` : ''}_`,
    )
  }

  if (tool.blockedPaths?.length) {
    out.push(`> _Blocked by the sensitive-file filter: ${tool.blockedPaths.join(', ')}_`)
  }

  if (name === 'write_todos' && Array.isArray(tool.todos)) {
    const items = tool.todos
      .filter(
        (todo): todo is { task: string; completed?: boolean } =>
          Boolean(todo && typeof todo.task === 'string')
      )
      .map((todo) => `- ${todo.completed ? '[x]' : '[ ]'} ${todo.task}`)
    if (items.length > 0) out.push(listSegment('**Todo list**', items))
  }
}

/** Render one transcript entry into the markdown section list. */
function renderMessage(
  message: ExportMessage,
  out: string[],
  options: ResolvedExportOptions
): void {
  switch (message.kind) {
    case 'user': {
      const text = (message.text ?? '').trim()
      if (!text) return
      out.push('## User', text)
      return
    }
    case 'assistant': {
      const text = (message.text ?? '').trim()
      const reasoning = options.includeReasoning ? (message.reasoning ?? '').trim() : ''
      if (!text && !reasoning) return
      out.push('## Assistant')
      if (reasoning) {
        // Reasoning as a blockquote so it reads as model thinking, not output.
        const quoted = reasoning
          .split('\n')
          .map((line) => `> ${line}`)
          .join('\n')
        out.push(`> _Reasoning_\n${quoted}`)
      }
      if (text) out.push(text)
      return
    }
    case 'tool':
      // User chose "Don't include": tool cards (including subagents, todo
      // checklists and their results) disappear entirely. The run-level Changed
      // files row is not a tool card and stays.
      if (options.toolResults === 'none') return
      if (options.toolResults === 'summary') renderToolSummary(message, out, options)
      else renderToolMessage(message, out, options)
      return
    case 'file-changes': {
      const files = message.files ?? []
      if (files.length === 0) return
      out.push(
        listSegment(
          '**Changed files:**',
          files.map((f) =>
            f && typeof f.path === 'string' ? `- ${f.path} (${f.action ?? 'modified'})` : ''
          )
        )
      )
      return
    }
    case 'compaction': {
      const text = (message.text ?? '').trim()
      if (text) out.push(`> _${text}_`)
      return
    }
    case 'system': {
      // Persisted 'system' entries are error/interruption notices (upstream
      // renders its error variant with an `## Error` heading).
      const text = (message.text ?? '').trim()
      if (!text) return
      out.push('## Error', text)
      return
    }
    default: {
      // Unknown/legacy kinds: never silently drop text.
      const text = (message.text ?? '').trim()
      if (text) out.push(`> ${text}`)
      return
    }
  }
}

/** Render a `kind: 'tool'` transcript entry (tool call / sub-agent card). */
function renderToolMessage(
  message: ExportMessage,
  out: string[],
  options: ResolvedExportOptions
): void {
  const tool = message.tool
  const name = tool?.toolName
  if (!name) return

  // Sub-agent bubble: the store flattens spawned agents into a `agent:<type>` card.
  if (name.startsWith('agent:') && tool.agentType) {
    const label = tool.agentName ?? tool.agentType
    out.push(`### ⤷ Subagent: ${label}${tool.agentName ? ` (${tool.agentType})` : ''}`)
    if (tool.detail?.trim()) out.push(tool.detail.trim())
    out.push('### ⤶ End subagent')
    return
  }

  // Tools executed inside a sub-agent carry the spawning agent's type — note
  // it so a flat transcript still shows where the call came from.
  if (tool.agentType) out.push(`> _subagent: ${tool.agentType}_`)

  const display = toolDisplayName(name)
  const inputText = renderToolInput(toolInputForExport(tool, options.includeReasoning))
  const hasInput = inputText.trim().length > 0
  const detail = tool.detail ?? ''
  const hasOutput = detail.trim().length > 0

  // write_todos → checklist (matches the UI's todo card) plus its result.
  if (name === 'write_todos' && Array.isArray(tool.todos)) {
    const items = tool.todos
      .filter((t): t is { task: string; completed?: boolean } => Boolean(t && typeof t.task === 'string'))
      .map((t) => `- ${t.completed ? '[x]' : '[ ]'} ${t.task}`)
    if (items.length > 0) out.push(listSegment('**Todo list**', items))
    if (hasOutput) {
      const rendered = renderToolOutput(detail)
      out.push(fence(rendered.body, rendered.lang))
    }
    return
  }

  // A tool call with no input and no output (e.g. still running) gets a
  // compact one-liner rather than a header with nothing beneath it.
  if (!hasInput && !hasOutput) {
    out.push(`**🛠 ${display}** _(no input or output)_`)
    return
  }

  out.push(`**🛠 ${display}**`)
  if (tool.blockedPaths?.length) {
    out.push(`> _Blocked by the sensitive-file filter: ${tool.blockedPaths.join(', ')}_`)
  }
  if (hasInput) out.push(fence(inputText, 'json'))
  if (hasOutput) {
    const rendered = renderToolOutput(detail)
    out.push(fence(rendered.body, rendered.lang))
  }
  const image = exportImageMetadata(tool)
  if (image) {
    out.push('**Image metadata**', fence(JSON.stringify(image, null, 2), 'json'))
  }
}

/** Role messages rendered under a `##` heading (what upstream counts). */
function isRoleMessage(message: ExportMessage, options: ResolvedExportOptions): boolean {
  if (message.kind === 'user') return Boolean((message.text ?? '').trim())
  if (message.kind === 'assistant') {
    return Boolean(
      (message.text ?? '').trim() ||
        (options.includeReasoning && (message.reasoning ?? '').trim())
    )
  }
  if (message.kind === 'system') return Boolean((message.text ?? '').trim())
  return false
}

/**
 * Serialize a conversation transcript to Markdown.
 *
 * Defaults preserve the original full export (every tool input/result and
 * reasoning). The export dialog opts into `{ toolResults: 'summary',
 * includeReasoning: false }` for its own defaults.
 */
export function serializeConversationToMarkdown(
  messages: ExportMessage[],
  options?: ExportOptions
): SerializedConversation {
  const resolved = resolveExportOptions(options)
  const out: string[] = []
  for (const message of messages) {
    renderMessage(message, out, resolved)
  }
  const count = messages.filter((message) => isRoleMessage(message, resolved)).length
  const meta = [`${count} message${count === 1 ? '' : 's'}`]
  if (resolved.toolResults === 'summary') meta.push('tool results: summary')
  else if (resolved.toolResults === 'none') meta.push('tool results: omitted')
  if (!resolved.includeReasoning) meta.push('reasoning: excluded')
  const header = `# AnyBuff conversation\n_${meta.join(' · ')}_`
  const body = out.join('\n\n').trim()
  return {
    text: `${header}\n\n---\n\n${body}\n`,
    messageCount: count,
    hasContent: body.length > 0,
  }
}

/**
 * Default file name for the save dialog: date prefix (exports sort naturally,
 * repeated exports never collide) + the task prompt slugged to a safe filename.
 */
export function suggestExportFileName(prompt: string, projectName?: string): string {
  const now = new Date()
  const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(
    now.getDate()
  ).padStart(2, '0')}`
  const base = (prompt || projectName || 'conversation').trim()
  const slug = base
    .replace(/[\u0000-\u001f\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60)
  return `${date}-${slug || 'conversation'}.md`
}
