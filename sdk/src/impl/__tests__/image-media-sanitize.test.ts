import { countTokensMessages } from '@codebuff/agent-runtime/util/token-counter'
import {
  getInitialAgentState,
  getInitialSessionState,
} from '@codebuff/common/types/session-state'
import { getStubProjectFileContext } from '@codebuff/common/util/file'
import { describe, expect, test } from 'bun:test'

import {
  sanitizeAgentOutputForPersistence,
  sanitizeSessionStateForPersistence,
} from '../image-media-sanitize'

import type { Message } from '@codebuff/common/types/messages/codebuff-message'
import type { SessionState } from '@codebuff/common/types/session-state'

const SYSTEM_AND_TOOLS = 321

function viewedMessage(): Message {
  return {
    role: 'tool',
    toolCallId: 'view-1',
    toolName: 'view_image',
    content: [
      { type: 'json', value: { image_id: 'img_abc', viewed: true } },
      { type: 'media', data: 'A'.repeat(50_000), mediaType: 'image/png' },
    ],
  } as Message
}

function stateWith(history: Message[]): SessionState {
  const state = getInitialSessionState(getStubProjectFileContext())
  state.mainAgentState.messageHistory = history
  state.mainAgentState.contextTokenCount =
    countTokensMessages(history) + SYSTEM_AND_TOOLS
  return state
}

describe('image-media-sanitize', () => {
  test('replaces root view_image media with a marker and fixes the count', () => {
    const history = [
      { role: 'user', content: [{ type: 'text', text: 'look' }] } as Message,
      viewedMessage(),
    ]
    const live = stateWith(history)
    const sanitized = sanitizeSessionStateForPersistence(live)

    const tool = sanitized.mainAgentState.messageHistory[1] as Extract<
      Message,
      { role: 'tool' }
    >
    expect(tool.content.some((part) => part.type === 'media')).toBe(false)
    const text = JSON.stringify(tool.content)
    expect(text).toContain('[viewed image img_abc]')
    expect(text).toContain('"media_omitted":true')
    expect(text).toContain('"viewed":false')
    expect(sanitized.mainAgentState.contextTokenCount).toBe(
      countTokensMessages(sanitized.mainAgentState.messageHistory) +
        SYSTEM_AND_TOOLS,
    )

    // The live session may still use the pixels for the current step.
    expect(
      (live.mainAgentState.messageHistory[1] as Extract<Message, { role: 'tool' }>)
        .content.some((part) => part.type === 'media'),
    ).toBe(true)
  })

  test('sanitizes nested subagent histories too', () => {
    const state = stateWith([
      { role: 'user', content: [{ type: 'text', text: 'look' }] } as Message,
    ])
    const child = getInitialAgentState()
    child.messageHistory = [viewedMessage()]
    child.contextTokenCount = countTokensMessages(child.messageHistory) + SYSTEM_AND_TOOLS
    state.mainAgentState.subagents = [child]

    const sanitized = sanitizeSessionStateForPersistence(state)
    const childHistory = sanitized.mainAgentState.subagents[0]!.messageHistory
    expect(
      (childHistory[0] as Extract<Message, { role: 'tool' }>).content.some(
        (part) => part.type === 'media',
      ),
    ).toBe(false)
  })

  test('sanitizes lastMessage/allMessages run output arrays', () => {
    const output = sanitizeAgentOutputForPersistence({
      type: 'lastMessage',
      value: [viewedMessage()],
    })
    expect(output.type).toBe('lastMessage')
    if (output.type !== 'lastMessage') return
    expect(JSON.stringify(output.value)).toContain('[viewed image img_abc]')
    expect(JSON.stringify(output.value)).not.toContain('mediaType')
  })
})
