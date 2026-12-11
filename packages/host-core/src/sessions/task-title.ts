import type { TaskMessage } from '../contracts/types'

/**
 * Conversation display-title helpers (pure; no host imports).
 *
 * `prompt` is the immutable original message; `title` is the optional LLM or
 * user-assigned display name. Every display surface goes through
 * `taskDisplayTitle` so the sidebar, tabs, @conv: refs, fork, move and export
 * all agree on truncation.
 */

/** Readable one-line title from a task's first prompt. */
export function conversationTitleFromPrompt(prompt: string | undefined): string {
  const first = (prompt ?? '').split('\n')[0].trim()
  if (!first) return 'Conversation'
  return first.length > 120 ? `${first.slice(0, 117)}…` : first
}

/** One display title for every surface: title if set, else the prompt heuristic. */
export function taskDisplayTitle(task: { title?: string; prompt: string }): string {
  return task.title?.trim() || conversationTitleFromPrompt(task.prompt)
}

/** Display width: CJK/emoji count as 2 columns, everything else as 1. */
export function displayWidth(text: string): number {
  let width = 0
  for (const ch of Array.from(text)) {
    const code = ch.codePointAt(0) ?? 0
    const wide =
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      (code >= 0x1f300 && code <= 0x1faff)
    width += wide ? 2 : 1
  }
  return width
}

export type TitleScope = 'first-turn' | 'history'

export interface TitleInput {
  /** First user text, or `[image attachment]` when the turn is image-only. */
  firstMessage: string
  /** Raw first user text (used by the legacy-Rename guard). */
  firstUserText: string
  finalAnswer: string
  userCount: number
}

function messageText(message: TaskMessage | undefined): string {
  return message && typeof message.text === 'string' ? message.text.trim() : ''
}

/** First user text + the answer used for naming (bounded). */
export function extractTitleInput(
  transcript: readonly TaskMessage[],
  scope: TitleScope,
): TitleInput {
  let firstIndex = -1
  let userCount = 0
  for (let i = 0; i < transcript.length; i += 1) {
    if (transcript[i]?.kind !== 'user') continue
    userCount += 1
    if (firstIndex < 0) firstIndex = i
  }
  if (firstIndex < 0) {
    return { firstMessage: '', firstUserText: '', finalAnswer: '', userCount: 0 }
  }

  const firstUserText = messageText(transcript[firstIndex])
  const firstMessage = firstUserText || '[image attachment]'
  // `first-turn` must stop at the NEXT user row, not merely break when the
  // backwards scan happens to encounter one (it would otherwise pick the
  // latest answer from a later turn first).
  let end = transcript.length
  if (scope === 'first-turn') {
    for (let i = firstIndex + 1; i < transcript.length; i += 1) {
      if (transcript[i]?.kind === 'user') {
        end = i
        break
      }
    }
  }
  let finalAnswer = ''
  for (let i = end - 1; i > firstIndex; i -= 1) {
    const message = transcript[i]
    const text = messageText(message)
    if (message?.kind === 'assistant' && text) {
      finalAnswer = text
      break
    }
  }

  return { firstMessage, firstUserText, finalAnswer, userCount }
}

export function buildConversationTitlePrompt(
  firstMessage: string,
  finalAnswer: string,
): string {
  const first = firstMessage.slice(0, 1_200)
  const answer = finalAnswer.slice(0, 800)
  const answerBlock = answer
    ? `\n\n<final_answer>\n${answer}\n</final_answer>`
    : ''
  return `You are naming a coding conversation. Reply with ONLY a short title.

Rules:
- Write the title in the same language as the first message.
- At most 24 CJK characters, or 8 words for space-separated languages.
- No quotes, no trailing punctuation, no emoji.
- Describe the user's task, not the tools or the project structure.

<first_message>
${first}
</first_message>${answerBlock}`
}

/**
 * Accept a model-generated title only when it looks like a title. Rejects
 * multi-line answers, quotes/markup, refusal text, the echoed first message,
 * and anything outside 4–60 display columns.
 */
export function sanitizeGeneratedTitle(candidate: string, firstMessage: string): string | null {
  const first =
    (candidate ?? '')
      .trim()
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? ''
  const title = first
    .replace(/^(?:title|標題|标题)\s*[:：]\s*/i, '')
    .replace(/^["'`「『]+|["'`」』]+$/g, '')
    .replace(/[。.!！,，;；]+$/, '')
    .trim()

  if (!title) return null
  if (displayWidth(title) < 4) return null
  if (displayWidth(title) > 60) return null
  if (/[<>\n]/.test(title)) return null
  if (/^(?:i (?:cannot|can't)|sorry|抱歉|無法|无法)/i.test(title)) return null
  if (title === firstMessage.trim()) return null
  return title
}
