import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'

import ExportConversationModal from '../src/renderer/src/components/ExportConversationModal'

function render(): string {
  return renderToStaticMarkup(
    <ExportConversationModal onCancel={() => {}} onExport={() => {}} />,
  )
}

describe('ExportConversationModal', () => {
  test('defaults to summary-only tool results and reasoning unchecked', () => {
    const html = render()

    expect(html).toContain('Export conversation')
    expect(html).toContain('Tool execution results')
    expect(html).toContain('value="none"')
    expect(html).toContain('value="summary"')
    expect(html).toContain('value="full"')
    expect(html).toMatch(
      /value="summary"[^>]*checked=""|checked=""[^>]*value="summary"/,
    )
    expect(html).not.toMatch(/type="checkbox"[^>]*checked/)
    expect(html).toContain('>Reasoning<')
    expect(html).toContain('Include reasoning')
    expect(html).toContain('aria-labelledby="export-tool-results-heading"')
    expect(html).toContain('aria-labelledby="export-reasoning-heading"')
    expect(html.indexOf('>Reasoning<')).toBeLessThan(
      html.indexOf('Include reasoning'),
    )
    expect(html).toContain('Cancel')
    const exportButton =
      /<button[^>]*type="submit"[^>]*>([^<]*)<\/button>/.exec(html)
    expect(exportButton?.[1]).toBe('Export')
  })
})
