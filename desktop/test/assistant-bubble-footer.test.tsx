/**
 * Final-answer footer contract: only the turn's final assistant bubble owns the
 * model + timestamp + copy footer. Transitional narration between tool calls
 * renders no footer at all (see BodyNode.isFinal in utils/chat-groups).
 */

import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { AssistantBubble } from '../src/renderer/src/components/ChatMessage'
import { buildChatNodes, type BodyNode } from '../src/renderer/src/utils/chat-groups'

const TS = Date.UTC(2026, 10, 7, 12, 0, 0)

describe('AssistantBubble footer', () => {
  test('non-final messages render neither timestamp nor copy button', () => {
    const html = renderToStaticMarkup(
      <AssistantBubble
        text="Let me read the file first."
        streaming={false}
        ts={TS}
        isFinal={false}
      />,
    )

    expect(html).toContain('Let me read the file first.')
    expect(html).not.toContain('msg-footer')
    expect(html).not.toContain('msg-time')
    expect(html).not.toContain('title="Copy"')
  })

  test('the final message keeps the timestamp and copy button', () => {
    const html = renderToStaticMarkup(
      <AssistantBubble
        text="Done."
        streaming={false}
        ts={TS}
        isFinal
      />,
    )

    expect(html).toContain('msg-footer')
    expect(html).toContain('msg-time')
    expect(html).toContain('title="Copy"')
  })

  test('plan-only final messages keep their timestamp', () => {
    const html = renderToStaticMarkup(
      <AssistantBubble
        text="<PLAN>Do the thing</PLAN>"
        streaming={false}
        ts={TS}
        isFinal
      />,
    )

    expect(html).toContain('msg-footer')
    expect(html).toContain('msg-time')
    expect(html).not.toContain('title="Copy"')
  })

  test('the model chip renders bare (provider prefix stripped) before the timestamp', () => {
    const nodes = buildChatNodes(
      [
        { kind: 'user', text: 'Fix the divide guard' },
        { kind: 'assistant', text: 'Done.', ts: TS, model: 'openai/gpt-5.5' },
      ],
      { streaming: false },
    )
    const body = nodes.find((n): n is BodyNode => n.type === 'body')
    expect(body?.model).toBe('openai/gpt-5.5')
    expect(body?.isFinal).toBe(true)

    const html = renderToStaticMarkup(
      <AssistantBubble
        text="Done."
        streaming={false}
        ts={TS}
        model="openai/gpt-5.5"
        isFinal
      />,
    )
    expect(html).toContain('msg-model')
    // Bare model name only — the provider prefix must be stripped.
    expect(html).toContain('gpt-5.5')
    expect(html).not.toContain('openai/gpt-5.5')
    expect(html.indexOf('msg-model')).toBeLessThan(html.indexOf('msg-time'))
  })

  test('messages without a model stamp render no model chip', () => {
    const html = renderToStaticMarkup(
      <AssistantBubble
        text="Done."
        streaming={false}
        ts={TS}
        isFinal
      />,
    )
    expect(html).toContain('msg-time')
    expect(html).not.toContain('msg-model')
  })

  test('the final message offers Fork right of Copy', () => {
    const html = renderToStaticMarkup(
      <AssistantBubble
        text="Done."
        streaming={false}
        ts={TS}
        isFinal
        onFork={() => {}}
        messageIndex={4}
      />,
    )

    expect(html).toContain('title="Copy"')
    expect(html).toContain('title="Fork conversation from here"')
    expect(html.indexOf('title="Copy"')).toBeLessThan(
      html.indexOf('title="Fork conversation from here"'),
    )
  })

  test('fork is hidden without a handler, an index, or on transitional messages', () => {
    const noHandler = renderToStaticMarkup(
      <AssistantBubble text="Done." streaming={false} ts={TS} isFinal messageIndex={4} />,
    )
    expect(noHandler).not.toContain('Fork conversation from here')

    const noIndex = renderToStaticMarkup(
      <AssistantBubble text="Done." streaming={false} ts={TS} isFinal onFork={() => {}} />,
    )
    expect(noIndex).not.toContain('Fork conversation from here')

    const transitional = renderToStaticMarkup(
      <AssistantBubble
        text="Let me read the file first."
        streaming={false}
        ts={TS}
        isFinal={false}
        onFork={() => {}}
        messageIndex={2}
      />,
    )
    expect(transitional).not.toContain('Fork conversation from here')
  })

  test('plan-only answers can fork even though they have no copy button', () => {
    const html = renderToStaticMarkup(
      <AssistantBubble
        text="<PLAN>Do the thing</PLAN>"
        streaming={false}
        ts={TS}
        isFinal
        onFork={() => {}}
        messageIndex={1}
      />,
    )

    expect(html).toContain('msg-footer')
    expect(html).not.toContain('title="Copy"')
    expect(html).toContain('title="Fork conversation from here"')
  })
})
