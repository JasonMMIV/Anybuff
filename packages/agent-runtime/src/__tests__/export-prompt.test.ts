import { describe, expect, test } from 'bun:test'

import { additionalSystemPrompts } from '../system-prompt/prompts'

describe('ADR-47 /export prompt teaches the native write_file tool', () => {
  const exportPrompt = additionalSystemPrompts['/export']

  test('purges the legacy <write_file> XML teaching', () => {
    expect(exportPrompt).not.toContain('<write_file>')
    expect(exportPrompt).not.toContain('</write_file>')
    expect(exportPrompt).not.toContain('Write file tool format')
  })

  test('teaches the native write_file tool shape instead', () => {
    expect(exportPrompt).toContain('write_file')
    expect(exportPrompt).toContain('"instructions"')
    expect(exportPrompt).toContain('never wrap them in XML tags')
  })
})
