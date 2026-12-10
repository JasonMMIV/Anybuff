import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'

import MoveConversationModal from '../src/renderer/src/components/MoveConversationModal'

const PROJECTS = [
  {
    path: '/work/alpha',
    name: 'alpha',
    tasks: [{ id: 't1', prompt: 'Move me please', createdAt: 1 }],
  },
  {
    path: '/work/beta',
    name: 'beta',
    tasks: [
      { id: 't2', prompt: 'Other chat', createdAt: 1 },
      { id: 't3', prompt: 'Third chat', createdAt: 2 },
    ],
  },
]

function render(currentProjectPath: string, projects: typeof PROJECTS): string {
  return renderToStaticMarkup(
    <MoveConversationModal
      task={PROJECTS[0].tasks[0]}
      currentProjectPath={currentProjectPath}
      projects={projects}
      onCancel={() => {}}
      onMove={() => {}}
    />,
  )
}

describe('MoveConversationModal', () => {
  test('offers every project except the current one', () => {
    const html = render('/work/alpha', PROJECTS)
    expect(html).toContain('Move conversation')
    expect(html).toContain('Move me please')
    expect(html).toContain('beta')
    expect(html).toContain('/work/beta')
    expect(html).toContain('2 chats')
    expect(html).not.toContain('/work/alpha')
    expect(html).toContain('role="group"')
  })

  test('explains the empty state when there is nowhere to move', () => {
    const html = render('/work/alpha', [PROJECTS[0]])
    expect(html).toContain('No other projects yet')
    expect(html).not.toContain('role="group"')
  })
})
