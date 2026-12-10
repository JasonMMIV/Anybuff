/**
 * `read_conversation` execution (ADR-41).
 *
 * Source priority:
 *  1. a RUNNING task → its live in-memory transcript (messages not yet flushed);
 *  2. a finished task with a run state → `messageHistory` (full tool output);
 *  3. any transcript (memory, then disk);
 *  4. nothing → `conversation-unavailable`.
 *
 * A read must never mutate history (no `sweepRunningTools`), so the in-memory
 * session is read directly instead of through `getSessionSnapshot`.
 */

import { getSession } from '../sessions/session-store'
import { loadTaskRunState, loadTaskTranscript } from '../settings/settings'
import { runStateToBlocks, transcriptToBlocks } from './blocks'
import { renderBlocks } from './format'
import { conversationTitleFromPrompt, findConversationRef } from './refs'
import type { ConversationBlock, ReadConversationResult } from './types'

export interface ReadConversationOptions {
  /** First block index (default 0). */
  offset?: number
  /** Blocks per page (default 20, max 50). */
  limit?: number
  /** Per-call character cap (default 40,000, max 80,000). */
  maxChars?: number
}

function firstUserLine(blocks: readonly ConversationBlock[]): string | undefined {
  const user = blocks.find((block) => block.heading === 'User')
  if (!user) return undefined
  const line = user.body.split('\n')[0].trim()
  return line ? conversationTitleFromPrompt(line) : undefined
}

/** Read one referenced conversation as a paginated Markdown payload. */
export function readConversation(
  taskId: string,
  options: ReadConversationOptions = {},
): ReadConversationResult {
  try {
    if (typeof taskId !== 'string' || !taskId) {
      return { ok: false, error: 'conversation-unavailable' }
    }

    const entry = getSession(taskId)
    let blocks: ConversationBlock[] = []

    if (entry?.status === 'running') {
      blocks = transcriptToBlocks(entry.transcript)
    }
    if (blocks.length === 0) {
      blocks = runStateToBlocks(entry?.runState ?? loadTaskRunState(taskId))
    }
    if (blocks.length === 0) {
      blocks = transcriptToBlocks(entry?.transcript ?? loadTaskTranscript(taskId) ?? [])
    }
    if (blocks.length === 0) {
      return { ok: false, error: 'conversation-unavailable' }
    }

    const ref = findConversationRef(taskId)
    return renderBlocks(
      blocks,
      {
        taskId,
        title: ref?.title ?? firstUserLine(blocks) ?? 'Conversation',
        projectName: ref?.projectName ?? '',
        updatedAt: ref?.updatedAt,
      },
      options,
    )
  } catch (err) {
    return {
      ok: false,
      error: 'read-failed',
      message: err instanceof Error ? err.message : String(err),
    }
  }
}
