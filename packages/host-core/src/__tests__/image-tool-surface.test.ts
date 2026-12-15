import { describe, expect, test } from 'bun:test'

import { applyImageToolSurface } from '../run/start-run'

function def(tools: string[]) {
  return { toolNames: [...tools] }
}

function definitions() {
  return {
    base2: def(['read_files', 'generate_image', 'view_image']),
    'base-chat': def(['web_search', 'generate_image', 'view_image']),
    'base2-plan': def(['read_files', 'generate_image']),
    'custom-image': def(['read_files', 'generate_image', 'view_image']),
    'custom-plain': def(['read_files']),
    editor: def(['str_replace']),
  }
}

describe('applyImageToolSurface', () => {
  test('strips every image tool when no image model is configured', () => {
    const defs = definitions()
    applyImageToolSurface(defs, {
      enabled: false,
      customIds: new Set(['custom-image']),
      customOptIn: true,
    })
    expect(defs.base2.toolNames).toEqual(['read_files'])
    expect(defs['base-chat'].toolNames).toEqual(['web_search'])
    expect(defs['custom-image'].toolNames).toEqual(['read_files'])
  })

  test('keeps roots and opted-in custom agents in Build, strips Plan and bundled subagents', () => {
    const defs = definitions()
    applyImageToolSurface(defs, {
      enabled: true,
      customIds: new Set(['custom-image', 'custom-plain']),
      customOptIn: true,
    })
    expect(defs.base2.toolNames).toContain('generate_image')
    expect(defs['base-chat'].toolNames).toContain('view_image')
    expect(defs['custom-image'].toolNames).toContain('generate_image')
    expect(defs['custom-plain'].toolNames).not.toContain('generate_image')
    expect(defs['base2-plan'].toolNames).not.toContain('generate_image')
    expect(defs.editor.toolNames).not.toContain('generate_image')
  })

  test('Plan mode strips custom opt-ins', () => {
    const defs = definitions()
    applyImageToolSurface(defs, {
      enabled: true,
      customIds: new Set(['custom-image']),
      customOptIn: false,
    })
    expect(defs['custom-image'].toolNames).not.toContain('generate_image')
  })

  test('opt-in is driven by customIds, not by the root name', () => {
    const defs = definitions()
    // A future root rename must not change the matrix: only ids in customIds
    // keep the tools, and bundled agents never do.
    applyImageToolSurface(defs, {
      enabled: true,
      customIds: new Set(['custom-image']),
      customOptIn: true,
    })
    expect(defs['custom-image'].toolNames).toContain('view_image')
    // base2-plan STARTS with the image tools and is neither a selectable root
    // nor in customIds, so this asserts a real strip (editor has none to strip).
    expect(defs['base2-plan'].toolNames).not.toContain('generate_image')
    expect(defs.editor.toolNames).not.toContain('view_image')
  })

  test('does not mutate a shared definition object', () => {
    const shared = def(['read_files', 'generate_image'])
    const defs = { base2: shared }
    applyImageToolSurface(defs, {
      enabled: false,
      customIds: new Set(),
      customOptIn: true,
    })
    expect(shared.toolNames).toEqual(['read_files', 'generate_image'])
    expect(defs.base2.toolNames).toEqual(['read_files'])
    expect(defs.base2).not.toBe(shared)
  })
})
