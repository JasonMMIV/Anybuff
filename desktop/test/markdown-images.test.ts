import { describe, expect, test } from 'bun:test'
import { renderMarkdown } from '../src/renderer/src/utils/markdown'
import { suggestedImageName } from '../src/renderer/src/utils/image-name'

describe('markdown image rendering', () => {
  test('marks images for the delegated lightbox click', () => {
    const html = renderMarkdown('![diagram](https://cdn.example.com/a/diagram.png "A diagram")')

    expect(html).toContain('<img')
    expect(html).toContain('src="https://cdn.example.com/a/diagram.png"')
    expect(html).toContain('alt="diagram"')
    expect(html).toContain('title="A diagram"')
    expect(html).toContain('class="md-image"')
    expect(html).toContain('loading="lazy"')
  })

  test('escapes quotes and angle brackets in alt text', () => {
    const html = renderMarkdown('![a "quoted" <alt>](https://example.com/x.png)')

    expect(html).toContain('alt="a &quot;quoted&quot; &lt;alt&gt;"')
  })

  test('keeps data image sources', () => {
    const html = renderMarkdown('![pixel](data:image/png;base64,iVBORw0KGgo=)')

    expect(html).toContain('src="data:image/png;base64,iVBORw0KGgo="')
    expect(html).toContain('class="md-image"')
  })
})

describe('suggestedImageName', () => {
  test('uses the URL basename and ignores the query string', () => {
    expect(suggestedImageName('https://cdn.example.com/a/photo.JPG?token=1', 'ignored')).toBe(
      'photo.JPG'
    )
  })

  test('falls back to alt text plus the data MIME extension', () => {
    expect(suggestedImageName('data:image/jpeg;base64,AAAA', 'chart')).toBe('chart.jpg')
  })

  test('keeps an extensionless URL basename (native adds the extension)', () => {
    expect(suggestedImageName('https://example.com/download?id=1', 'screenshot')).toBe('download')
  })

  test('strips characters that are illegal in Windows file names', () => {
    expect(suggestedImageName('https://example.com/a.png', 'bad:name?.png')).toBe('a.png')
    expect(suggestedImageName('https://example.com/', 'a/b:c*?.png')).toBe('a b c .png')
  })
})
