/**
 * Conversation → formatted blocks (ADR-41).
 *
 * Two adapters:
 *  - transcript (`TaskMessage[]`) — what the UI shows; tool output capped at
 *    4,000 chars by the store.
 *  - run state (`messageHistory`) — the full tool output, but only for a
 *    finished task whose run state is on disk.
 *
 * Reasoning is deliberately never emitted, and images become `[image]` — a
 * base64 payload must never enter the tool result.
 */

import type { TaskMessage } from '../contracts/types'
import type { ConversationBlock } from './types'

/** Fence text with enough backticks that the payload cannot break out. */
export function fence(text: string, lang = ''): string {
  let longest = 0
  for (const match of text.matchAll(/`+/g)) longest = Math.max(longest, match[0].length)
  const ticks = '`'.repeat(Math.max(3, longest + 1))
  return `${ticks}${lang}\n${text}\n${ticks}`
}

function jsonFence(value: unknown): string {
  try {
    return fence(JSON.stringify(value ?? {}, null, 2), 'json')
  } catch {
    return fence(String(value), 'text')
  }
}

function hasKeys(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  return Object.keys(value as Record<string, unknown>).length > 0
}

/** Formatted blocks from a UI transcript. */
export function transcriptToBlocks(messages: readonly TaskMessage[]): ConversationBlock[] {
  const blocks: ConversationBlock[] = []
  for (const message of messages) {
    switch (message.kind) {
      case 'user': {
        const text = (message.text ?? '').trim()
        if (text) blocks.push({ heading: 'User', body: text })
        break
      }
      case 'assistant': {
        // `message.reasoning` is intentionally dropped.
        const text = (message.text ?? '').trim()
        if (text) blocks.push({ heading: 'Assistant', body: text })
        break
      }
      case 'tool': {
        const tool = message.tool
        if (!tool?.toolName) break
        const parts = [`**🛠 ${tool.toolName}**${tool.status ? ` — ${tool.status}` : ''}`]
        if (hasKeys(tool.toolInput)) parts.push(jsonFence(tool.toolInput))
        const detail = (tool.detail ?? '').trim()
        if (detail) parts.push(fence(detail, 'text'))
        if (parts.length === 1) break
        blocks.push({ heading: 'Tool', body: parts.join('\n\n') })
        break
      }
      case 'file-changes': {
        const files = message.files ?? []
        if (files.length === 0) break
        blocks.push({
          heading: 'Note',
          body: ['**Changed files:**', ...files.map((file) => `- ${file.path} (${file.action})`)].join(
            '\n',
          ),
        })
        break
      }
      case 'compaction': {
        const text = (message.text ?? '').trim()
        if (text) blocks.push({ heading: 'Note', body: text })
        break
      }
      case 'system': {
        // Persisted system rows are error/interruption notices.
        const text = (message.text ?? '').trim()
        if (text) blocks.push({ heading: 'Note', body: text })
        break
      }
      default: {
        // Unknown/legacy kinds: never silently drop text.
        const text = (message.text ?? '').trim()
        if (text) blocks.push({ heading: 'Note', body: text })
        break
      }
    }
  }
  return blocks
}

type HistoryPart = Record<string, unknown>
type HistoryMessage = {
  role?: unknown
  content?: unknown
  toolName?: unknown
  toolCallId?: unknown
}

function textFromParts(content: unknown, includeMedia: boolean): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const out: string[] = []
  for (const raw of content as HistoryPart[]) {
    if (!raw || typeof raw !== 'object') continue
    if (raw.type === 'text' && typeof raw.text === 'string') {
      if (raw.text.trim()) out.push(raw.text)
    } else if (includeMedia && raw.type === 'image') {
      out.push('[image]')
    } else if (includeMedia && raw.type === 'file') {
      out.push(typeof raw.filename === 'string' ? `[file ${raw.filename}]` : '[file]')
    }
    // `reasoning` parts are deliberately dropped.
  }
  return out.join('\n\n').trim()
}

function toolOutputText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const out: string[] = []
  for (const raw of content as HistoryPart[]) {
    if (!raw || typeof raw !== 'object') continue
    if (raw.type === 'json') {
      try {
        out.push(JSON.stringify(raw.value ?? null, null, 2))
      } catch {
        out.push(String(raw.value))
      }
    } else if (raw.type === 'media') {
      out.push(`[media ${typeof raw.mediaType === 'string' ? raw.mediaType : 'binary'}]`)
    }
  }
  return out.join('\n\n').trim()
}

/** Formatted blocks from an SDK run state's `messageHistory` (full tool output). */
export function runStateToBlocks(runState: unknown): ConversationBlock[] {
  const history = (
    runState as
      | {
          sessionState?: { mainAgentState?: { messageHistory?: unknown } }
        }
      | null
      | undefined
  )?.sessionState?.mainAgentState?.messageHistory
  if (!Array.isArray(history)) return []

  // Tool calls live on assistant messages; results live on `tool` messages and
  // only share the id. Pair them so one block shows the call and its output.
  const toolCalls = new Map<string, { toolName: string; input?: unknown }>()
  for (const raw of history) {
    const message = raw as HistoryMessage
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue
    for (const part of message.content as HistoryPart[]) {
      if (!part || part.type !== 'tool-call') continue
      const id = typeof part.toolCallId === 'string' ? part.toolCallId : ''
      if (!id) continue
      toolCalls.set(id, {
        toolName: typeof part.toolName === 'string' ? part.toolName : 'tool',
        input: part.input,
      })
    }
  }

  const blocks: ConversationBlock[] = []
  for (const raw of history) {
    const message = raw as HistoryMessage
    const role = message?.role
    if (role === 'user') {
      const text = textFromParts(message.content, true)
      if (text) blocks.push({ heading: 'User', body: text })
      continue
    }
    if (role === 'assistant') {
      const text = textFromParts(message.content, false)
      if (text) blocks.push({ heading: 'Assistant', body: text })
      continue
    }
    if (role === 'tool') {
      const id = typeof message.toolCallId === 'string' ? message.toolCallId : ''
      const call = id ? toolCalls.get(id) : undefined
      const toolName =
        call?.toolName ?? (typeof message.toolName === 'string' ? message.toolName : 'tool')
      const parts = [`**🛠 ${toolName}**`]
      if (hasKeys(call?.input)) parts.push(jsonFence(call?.input))
      const output = toolOutputText(message.content)
      if (output) parts.push(fence(output, 'text'))
      blocks.push({ heading: 'Tool', body: parts.join('\n\n') })
      continue
    }
    // `system` messages carry prompts and injected context — never exported.
  }
  return blocks
}
