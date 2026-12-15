/**
 * ADR-43 persistence boundary for `view_image` media.
 *
 * The pixels are needed only for the step that called `view_image`. Persisting
 * the base64 `media` part into the run state would put up to 8 MB into every
 * checkpoint and the next turn's context. Replace it with a metadata marker
 * before any state leaves the run, while keeping the in-memory history intact
 * for the current step.
 */
import { adjustContextTokenCountForHistoryEdit } from '@codebuff/agent-runtime/util/context-token-count'

import type {
  AgentOutput,
  AgentState,
  SessionState,
} from '@codebuff/common/types/session-state'
import type { Message } from '@codebuff/common/types/messages/codebuff-message'

type SanitizedMessages = {
  messages: unknown[]
  changed: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function viewedMarker(imageId?: string, imagePath?: string): string {
  if (imageId) return `[viewed image ${imageId}]`
  if (imagePath) return `[viewed image ${imagePath}]`
  return '[viewed image]'
}

/**
 * Strip a `view_image` tool result's media part and leave a JSON marker in its
 * place. Any pre-existing `viewed: true` metadata is downgraded as well, so a
 * resumed/model-read history never claims the pixels are still present.
 */
export function sanitizeViewedToolMessage(message: unknown): {
  message: unknown
  changed: boolean
} {
  if (!isRecord(message)) return { message, changed: false }
  if (message.role !== 'tool' || message.toolName !== 'view_image') {
    return { message, changed: false }
  }
  if (!Array.isArray(message.content)) return { message, changed: false }
  if (!message.content.some((part) => isRecord(part) && part.type === 'media')) {
    return { message, changed: false }
  }

  let imageId: string | undefined
  let imagePath: string | undefined
  for (const part of message.content) {
    if (!isRecord(part) || part.type !== 'json') continue
    const value = part.value
    if (!isRecord(value)) continue
    if (typeof value.image_id === 'string') imageId = value.image_id
    if (typeof value.image_path === 'string') imagePath = value.image_path
  }
  const marker = viewedMarker(imageId, imagePath)

  let markerWritten = false
  const content: unknown[] = []
  for (const part of message.content) {
    if (!isRecord(part)) {
      content.push(part)
      continue
    }
    if (part.type === 'media') continue
    if (part.type === 'json' && isRecord(part.value)) {
      const value = part.value
      if (value.viewed === true || value.image_id === imageId) {
        content.push({
          ...part,
          value: {
            ...value,
            viewed: false,
            media_omitted: true,
            message: marker,
          },
        })
        markerWritten = true
        continue
      }
    }
    content.push(part)
  }
  if (!markerWritten) {
    content.push({
      type: 'json',
      value: {
        media_omitted: true,
        message: marker,
        ...(imageId ? { image_id: imageId } : {}),
        ...(imagePath ? { image_path: imagePath } : {}),
      },
    })
  }

  return { message: { ...message, content }, changed: true }
}

function sanitizeMessageList(history: unknown[]): SanitizedMessages {
  let changed = false
  const messages = history.map((message) => {
    const result = sanitizeViewedToolMessage(message)
    if (result.changed) changed = true
    return result.message
  })
  return changed ? { messages, changed: true } : { messages: history, changed: false }
}

function sanitizeAgentStateForPersistence(state: AgentState): AgentState {
  const historyResult = sanitizeMessageList(state.messageHistory)
  const currentSubagents = Array.isArray(state.subagents) ? state.subagents : []
  const subagents = currentSubagents.map((subagent) =>
    sanitizeAgentStateForPersistence(subagent),
  )
  const subagentsChanged = subagents.some(
    (subagent, index) => subagent !== currentSubagents[index],
  )
  if (!historyResult.changed && !subagentsChanged) return state

  const nextHistory = historyResult.messages as Message[]
  return {
    ...state,
    messageHistory: nextHistory,
    contextTokenCount: historyResult.changed
      ? adjustContextTokenCountForHistoryEdit({
          contextTokenCount: state.contextTokenCount,
          previousHistory: state.messageHistory,
          nextHistory,
        })
      : state.contextTokenCount,
    subagents,
  }
}

/** Sanitize every agent history (root + nested subagents) in a session state. */
export function sanitizeSessionStateForPersistence(
  state: SessionState,
): SessionState {
  const mainAgentState = sanitizeAgentStateForPersistence(state.mainAgentState)
  return mainAgentState === state.mainAgentState
    ? state
    : { ...state, mainAgentState }
}

/** Also sanitize `lastMessage` / `allMessages` output arrays. */
export function sanitizeAgentOutputForPersistence(
  output: AgentOutput,
): AgentOutput {
  if (output.type !== 'lastMessage' && output.type !== 'allMessages') {
    return output
  }
  const result = sanitizeMessageList(output.value)
  return result.changed ? { ...output, value: result.messages } : output
}
