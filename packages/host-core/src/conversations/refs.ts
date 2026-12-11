/**
 * `@conv:<taskId>` parsing + sticky-allowlist resolution (ADR-41).
 *
 * The sticky allowlist is every `@conv:` id that ever appeared in THIS task's
 * USER messages (plus the current payload's ids). Only user messages count:
 * an id written by the model inside an assistant message must never grant
 * itself access to another conversation.
 */

import { getSession } from '../sessions/session-store'
import { listProjects, loadTaskTranscript, type TaskRecord } from '../settings/settings'
import type { ConversationRef } from './types'

/** Hard cap on the allowlist so the tool schema never balloons. */
export const MAX_CONVERSATION_REFS = 20

/** Matches the token form; task ids are `[a-z0-9_-]+` (case-insensitive).
 *  The lookbehind keeps an email like `a@conv:x.com` from counting. */
const CONVERSATION_TOKEN_RE = /(?<![\w@])@conv:([a-z0-9_-]+)/gi

/** All conversation ids mentioned in `text`, in order, without duplicates. */
export function extractConversationTokens(text: string | null | undefined): string[] {
  if (!text) return []
  const ids: string[] = []
  for (const match of text.matchAll(CONVERSATION_TOKEN_RE)) {
    const id = match[1]
    if (id && !ids.includes(id)) ids.push(id)
  }
  return ids
}

/**
 * Sticky refs for a run: payload ids ∪ this task's user-message tokens.
 *
 * Reads the in-memory session first (live transcript, not yet flushed) and
 * falls back to the persisted transcript. `getSessionSnapshot` is deliberately
 * NOT used — its running-tool sweep is a renderer concern, and a read must not
 * mutate history.
 */
export function collectStickyRefs(
  taskId: string,
  payloadRefs: string[] | undefined,
  displayText: string,
): string[] {
  const refs: string[] = []
  const add = (id: string | undefined): void => {
    if (id && !refs.includes(id)) refs.push(id)
  }
  const payload = payloadRefs ?? []
  for (const id of payload) add(typeof id === 'string' ? id : undefined)
  // Text scanning is the LEGACY path (id-form tokens from older clients). A
  // current client sends its resolved ids, and its draft carries the
  // conversation TITLE — scanning `@conv:Deploy script` would invent the id
  // `Deploy`, so the text is only trusted when no ids were supplied.
  if (payload.length === 0) {
    for (const id of extractConversationTokens(displayText)) add(id)
  }

  const entry = getSession(taskId)
  const transcript = entry?.transcript ?? loadTaskTranscript(taskId) ?? []
  for (const message of transcript) {
    if (message.kind !== 'user') continue
    // ADR-41: the composer writes the conversation TITLE into the draft, so the
    // ids a turn referenced are stored on the row itself. Scanning the text is
    // the legacy path (id-form tokens) and stays as a back-compat fallback.
    const stored = message.referencedTaskIds ?? []
    if (stored.length > 0) {
      for (const id of stored) add(id)
      continue
    }
    if (!message.text) continue
    for (const id of extractConversationTokens(message.text)) add(id)
  }
  return refs
}

/** Readable one-line title from a task's first prompt. */
export function conversationTitleFromPrompt(prompt: string | undefined): string {
  const first = (prompt ?? '').split('\n')[0].trim()
  if (!first) return 'Conversation'
  return first.length > 120 ? `${first.slice(0, 117)}…` : first
}

function toRef(project: { path: string; name: string }, task: TaskRecord): ConversationRef {
  return {
    taskId: task.id,
    title: conversationTitleFromPrompt(task.prompt),
    projectPath: project.path,
    projectName: project.name,
    updatedAt: task.updatedAt ?? task.createdAt ?? 0,
  }
}

/**
 * Locate a task in the local project records. Returns null when the task is
 * gone (deleted conversation, project removed, corrupt file).
 */
export function findConversationRef(taskId: string): ConversationRef | null {
  for (const project of listProjects()) {
    const task = project.tasks?.find((item) => item.id === taskId)
    if (task) return toRef(project, task)
  }
  return null
}

export interface ConversationRefResolution {
  /** Resolved refs, newest activity first, capped at MAX_CONVERSATION_REFS. */
  refs: ConversationRef[]
  /** Ids that are not in any local project (deleted / unknown). */
  unknown: string[]
  /** Ids that appear in more than one project record — never guessed. */
  duplicates: string[]
}

/**
 * Resolve ids across ALL projects (cross-project refs are allowed). Unknown and
 * duplicated ids are dropped; duplicates are fail-loud (never pick one at
 * random) and always logged with the `[anybuff-conversation]` prefix.
 *
 * `priorityIds` are this turn's explicit refs. They always survive the cap:
 * the sticky set can hold more than MAX_CONVERSATION_REFS ids, and sorting by
 * `updatedAt` alone would drop the conversation the user just referenced when
 * it is older than the rest.
 */
export function resolveConversationRefs(
  ids: readonly string[],
  priorityIds: readonly string[] = [],
): ConversationRefResolution {
  const index = new Map<string, ConversationRef[]>()
  for (const project of listProjects()) {
    for (const task of project.tasks ?? []) {
      const ref = toRef(project, task)
      const bucket = index.get(ref.taskId)
      if (bucket) bucket.push(ref)
      else index.set(ref.taskId, [ref])
    }
  }

  const priority = new Set(
    priorityIds.filter((id): id is string => typeof id === 'string' && id.length > 0),
  )
  const priorityRefs: ConversationRef[] = []
  const otherRefs: ConversationRef[] = []
  const unknown: string[] = []
  const duplicates: string[] = []
  const seen = new Set<string>()

  for (const id of ids) {
    if (typeof id !== 'string' || !id || seen.has(id)) continue
    seen.add(id)
    const matches = index.get(id)
    if (!matches || matches.length === 0) {
      unknown.push(id)
      continue
    }
    if (matches.length > 1) {
      duplicates.push(id)
      console.error(
        `[anybuff-conversation] duplicate task id "${id}" in local settings — refusing to pick a project`,
      )
      continue
    }
    if (priority.has(id)) priorityRefs.push(matches[0])
    else otherRefs.push(matches[0])
  }

  priorityRefs.sort((a, b) => b.updatedAt - a.updatedAt)
  otherRefs.sort((a, b) => b.updatedAt - a.updatedAt)
  const refs = priorityRefs
    .slice(0, MAX_CONVERSATION_REFS)
    .concat(otherRefs.slice(0, Math.max(0, MAX_CONVERSATION_REFS - priorityRefs.length)))
  refs.sort((a, b) => b.updatedAt - a.updatedAt)
  return { refs, unknown, duplicates }
}
