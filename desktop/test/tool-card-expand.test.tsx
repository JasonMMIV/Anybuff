/**
 * Tool-card expandability contract: a done view_image card is the only place
 * the viewed image's facts live (view_image renders no conversation image
 * row), so it must expand like every other tool card and reveal its JSON
 * output — the viewed path, image id, dimensions. generate_image keeps its
 * metadata in the conversation image row and stays non-interactive. Static
 * markup signal: a non-expandable header renders `style="cursor:default"`.
 */

import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  ToolCard,
  formatToolDetail,
  type ToolItem
} from '../src/renderer/src/components/ChatMessage'

const render = (tool: ToolItem): string =>
  renderToStaticMarkup(<ToolCard tool={tool} isLast={false} />)

describe('ToolCard expandability', () => {
  test('a done view_image card with image metadata is expandable', () => {
    const image = {
      image_id: 'img_abc123',
      path: 'C:\\proj\\images\\img_abc123.png',
      mimeType: 'image/png',
      width: 1024,
      height: 768,
      viewed: true
    }
    const html = render({
      toolName: 'view_image',
      status: 'done',
      detail: JSON.stringify(image),
      image
    })

    expect(html).not.toContain('cursor:default')
    // The header chip still names the viewed image.
    expect(html).toContain('img_abc123')
  })

  test('a done generate_image card stays non-expandable (its image row owns the facts)', () => {
    const html = render({
      toolName: 'generate_image',
      status: 'done',
      detail: JSON.stringify({
        path: 'C:\\proj\\images\\img_gen.png',
        mimeType: 'image/png',
        width: 1024,
        height: 1024
      }),
      image: {
        path: 'C:\\proj\\images\\img_gen.png',
        mimeType: 'image/png',
        width: 1024,
        height: 1024
      }
    })

    expect(html).toContain('cursor:default')
  })

  test('a view_image list result is expandable', () => {
    const html = render({
      toolName: 'view_image',
      status: 'done',
      detail: JSON.stringify({
        images: [
          { image_id: 'img_1', mimeType: 'image/png', width: 64, height: 64, source: 'generated' }
        ],
        total: 1
      })
    })

    expect(html).not.toContain('cursor:default')
    expect(html).toContain('list images')
  })
})

describe('formatToolDetail', () => {
  test('strips a trailing media marker and pretty-prints the JSON', () => {
    expect(formatToolDetail('{"path":"C:\\\\x\\\\a.png","viewed":true}\n[image/png]')).toBe(
      JSON.stringify({ path: 'C:\\x\\a.png', viewed: true }, null, 2)
    )
  })

  test('leaves non-JSON detail untouched', () => {
    expect(formatToolDetail('plain text\n[image/png]')).toBe('plain text\n[image/png]')
  })

  test('keeps an inner bracketed line (only trailing markers are stripped)', () => {
    expect(formatToolDetail('{"note":"[kept]"}')).toBe(
      JSON.stringify({ note: '[kept]' }, null, 2)
    )
  })
})
