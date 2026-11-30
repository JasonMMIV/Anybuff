/**
 * Conversation navigation & mini map — ported from OmniChat's Flutter
 * `scroll_nav_buttons.dart` / `mini_map_popover.dart` / `mini_map_pairs.dart`.
 *
 * Pure logic only: the floating button stack + popover live in
 * `components/ChatNav.tsx`, the scroll anchoring in `App.tsx`. Unit-tested in
 * `desktop/test/chat-nav.test.ts`.
 */

import { parseAssistant, type GroupableChatItem } from './chat-groups'

/**
 * One turn in the mini map: the user's question and (once answered) the
 * preview of its reply.
 *
 * `userIndex` / `assistantIndex` are `chatItems` indices — the same addressing
 * the timeline rows use (`data-index`), so a click can reuse `jumpToRow`.
 */
export interface ChatMapRow {
  /** Stable React key (turn-opening index). */
  key: string
  userIndex?: number
  userText: string
  assistantIndex?: number
  assistantText: string
}

/** Preview cap — every row renders as one ellipsized line anyway. */
const PREVIEW_MAX = 240

/**
 * Collapse a message body into a single scannable line (OmniChat's
 * `miniMapToOneLine`): drop blocks that must never leak into a preview — leaked
 * think tags, the ADR-24 injected run-parameter metadata, inline media markers,
 * code-fence rows — then flatten whitespace.
 */
export function oneLinePreview(input: string, maxChars = PREVIEW_MAX): string {
  let text = input
    .replace(/<(?:think|thinking|thought)>[\s\S]*?<\/(?:think|thinking|thought)>/gi, '')
    .replace(/<system>[\s\S]*?<\/system>/gi, '')
    .replace(/\[(?:image|file|audio|video):[^\]]*\]/gi, '')
    .replace(/```[\w+#.-]*/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (maxChars > 0 && text.length > maxChars) text = `${text.slice(0, maxChars - 1)}…`
  return text
}

/**
 * Build one row per turn for the mini map.
 *
 * A turn closes when the next user message starts. Unlike OmniChat (one
 * assistant message per turn), AnyBuff emits several assistant items per turn —
 * transitional narration, a final answer, sometimes an empty reasoning-only
 * item — so the preview keeps the turn's LAST prose block (the answer) and
 * ignores items without visible body text.
 */
export function buildChatMap(items: readonly GroupableChatItem[]): ChatMapRow[] {
  const rows: ChatMapRow[] = []
  let open: ChatMapRow | null = null

  const flush = (): void => {
    if (open && (open.userIndex != null || open.assistantText.length > 0)) rows.push(open)
    open = null
  }

  items.forEach((item, index) => {
    if (item.kind === 'user') {
      flush()
      const raw = item.text ?? ''
      open = {
        key: `turn:${index}`,
        userIndex: index,
        // An attachment-only message strips to nothing; keep its turn visible.
        userText: oneLinePreview(raw) || (raw.trim() ? 'Attachment' : ''),
        assistantText: '',
      }
      return
    }
    if (item.kind !== 'assistant') return

    const parsed = parseAssistant(item)
    const body = oneLinePreview([parsed.plan, parsed.body].filter(Boolean).join(' '))
    if (!body) return

    if (!open) {
      // Assistant prose with no preceding question (resumed/hand-edited
      // transcripts): keep it rather than silently dropping the turn.
      open = { key: `turn:${index}`, userText: '', assistantText: '' }
    }
    open.assistantIndex = index
    open.assistantText = body
  })
  flush()
  return rows
}

/** `chatItems` indices of every user row — the previous/next question waypoints. */
export function userWaypoints(items: readonly { kind: string }[]): number[] {
  const out: number[] = []
  items.forEach((item, index) => {
    if (item.kind === 'user') out.push(index)
  })
  return out
}

/**
 * Which waypoint the reader is currently on, given each waypoint's viewport
 * top (`null` = row not mounted).
 *
 * The answer is the last waypoint starting at or above the reading line — the
 * question the current scroll position belongs to, which is also the anchor
 * that makes previous/next chain predictably after a jump. Everything below
 * the line (conversation just opened at the top) falls back to the first.
 */
export function resolveWaypoint(tops: readonly (number | null)[], readingLine: number): number {
  for (let pos = tops.length - 1; pos >= 0; pos--) {
    const top = tops[pos]
    if (top != null && top <= readingLine) return pos
  }
  return 0
}

/**
 * Waypoint index a previous/next step should land on, or `null` when the step
 * runs past either end of the transcript (caller jumps to top/bottom instead).
 */
export function stepWaypoint(current: number, dir: -1 | 1, count: number): number | null {
  const next = current + dir
  return next >= 0 && next < count ? next : null
}
