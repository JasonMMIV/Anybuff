import { describe, expect, it } from 'bun:test'

import {
  MEDIA_STRIPPED_TEXT,
  commitMediaStrip,
  stripImageInputs,
} from '../llm'

type AnyMessage = Record<string, unknown>

// The helpers are intentionally loose: this file exercises the pure array
// rewriting, not the full Message union.
function messages(value: AnyMessage[]): any[] {
  return value
}

describe('stripImageInputs', () => {
  it('keeps the text and appends the omitted marker for a text+image message', () => {
    const stripped = stripImageInputs(
      messages([
        {
          role: 'user',
          content: [
            { type: 'text', text: 'look at this' },
            { type: 'image', image: 'AAAA', mediaType: 'image/png' },
          ],
        },
      ]),
    )

    expect(stripped).toHaveLength(1)
    const content = stripped![0]!.content as Array<Record<string, unknown>>
    expect(content).toEqual([
      { type: 'text', text: 'look at this' },
      { type: 'text', text: MEDIA_STRIPPED_TEXT },
    ])
  })

  it('replaces an image-only user message with the marker', () => {
    const stripped = stripImageInputs(
      messages([
        {
          role: 'user',
          content: [{ type: 'image', image: 'AAAA', mediaType: 'image/png' }],
        },
      ]),
    )

    const content = stripped![0]!.content as Array<Record<string, unknown>>
    expect(content).toEqual([{ type: 'text', text: MEDIA_STRIPPED_TEXT }])
  })

  it('turns a rejected view_image result into an explicit error, not a fake viewed:true', () => {
    const stripped = stripImageInputs(
      messages([
        {
          role: 'tool',
          toolName: 'view_image',
          content: [
            { type: 'json', value: { image_id: 'img_abc', viewed: true } },
            { type: 'media', data: 'AAAA', mediaType: 'image/png' },
          ],
        },
      ]),
    )

    const content = stripped![0]!.content as Array<{
      type: string
      value?: Record<string, unknown>
    }>
    expect(content).toHaveLength(1)
    expect(content[0]!.type).toBe('json')
    expect(String(content[0]!.value?.errorMessage)).toContain('Do not claim')
  })

  it('leaves a message list without images untouched', () => {
    const input = messages([
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
    ])
    expect(stripImageInputs(input)).toBeUndefined()
  })
})

describe('commitMediaStrip', () => {
  it('commits the stripped request when no context trim happened', () => {
    const target = messages([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'look' },
          { type: 'image', image: 'AAAA', mediaType: 'image/png' },
        ],
      },
    ])
    const stripped = stripImageInputs(target)!

    commitMediaStrip(target, stripped, false)

    const content = target[0]!.content as Array<Record<string, unknown>>
    expect(content).toHaveLength(2)
    expect(content[1]).toEqual({ type: 'text', text: MEDIA_STRIPPED_TEXT })
  })

  it('keeps the un-trimmed history when a trim already rewrote the attempt', () => {
    const target = messages([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'look' },
          { type: 'image', image: 'AAAA', mediaType: 'image/png' },
        ],
      },
      { role: 'assistant', content: [{ type: 'text', text: 'I see it' }] },
    ])
    // The trimmed attempt only contains the first message; committing it would
    // permanently drop the assistant turn.
    const trimmed = [target[0]!] as never

    commitMediaStrip(target, trimmed, true)

    expect(target).toHaveLength(2)
    const content = target[0]!.content as Array<Record<string, unknown>>
    expect(content).toHaveLength(2)
    expect(content[0]).toEqual({ type: 'text', text: 'look' })
    expect(content[1]).toEqual({ type: 'text', text: MEDIA_STRIPPED_TEXT })
  })
})
