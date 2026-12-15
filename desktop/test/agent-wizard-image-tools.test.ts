import { describe, expect, test } from 'bun:test'

import {
  TEMPLATES,
  TOOL_OPTIONS,
} from '../src/renderer/src/utils/agent-wizard-tools'

const IMAGE_TOOLS = ['generate_image', 'view_image'] as const

describe('agent wizard image tools (ADR-43)', () => {
  test('offers both image tools so a user can build an image specialist', () => {
    const ids = TOOL_OPTIONS.map((option) => option.id)
    expect(ids).toContain('generate_image')
    expect(ids).toContain('view_image')
  })

  test('no template preselects an image tool', () => {
    for (const template of TEMPLATES) {
      for (const tool of IMAGE_TOOLS) {
        expect(template.draft.toolNames).not.toContain(tool)
      }
    }
  })

  test('image tools explain the opt-in requirements', () => {
    for (const tool of IMAGE_TOOLS) {
      const option = TOOL_OPTIONS.find((entry) => entry.id === tool)
      expect(option).toBeDefined()
      expect(option!.label.length).toBeGreaterThan(0)
      expect(option!.description.length).toBeGreaterThan(0)
    }
  })
})
