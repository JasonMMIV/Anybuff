/**
 * Conversation-reference contracts (ADR-41).
 *
 * `@conv:<taskId>` in a user message is a DATA reference, not an agent spawn.
 * The host mounts a `read_conversation` custom tool whose schema is fenced to
 * the resolved allowlist, so the model can only read conversations the user
 * explicitly referenced.
 */

/** One conversation the user referenced, resolved against local settings. */
export interface ConversationRef {
  taskId: string
  /** First prompt (TaskRecord.prompt), trimmed to a readable one-liner. */
  title: string
  projectPath: string
  projectName: string
  /** Epoch ms of the last activity (updatedAt ?? createdAt). */
  updatedAt: number
}

/** A formatted conversation block — the pagination unit. */
export interface ConversationBlock {
  heading: 'User' | 'Assistant' | 'Tool' | 'Note'
  /** Markdown body (already fenced where needed). */
  body: string
}

export interface ReadConversationSuccess {
  ok: true
  taskId: string
  title: string
  projectName: string
  /** Index of the first returned block. */
  offset: number
  totalBlocks: number
  /** Next page's offset; null means end of conversation. */
  nextOffset: number | null
  /** A block hit the per-call character cap and was cut. */
  truncated: boolean
  /** Markdown wrapped in `<conversation_data>` — never a filesystem path. */
  content: string
}

export interface ReadConversationFailure {
  ok: false
  error: 'conversation-unavailable' | 'read-failed'
  message?: string
}

export type ReadConversationResult = ReadConversationSuccess | ReadConversationFailure
