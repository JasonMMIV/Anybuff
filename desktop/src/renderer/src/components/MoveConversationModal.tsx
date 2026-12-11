import { useEffect, useMemo, useRef } from 'react'

import { FolderIcon, XIcon } from './Icons'
import type { ProjectRecord, TaskRecord } from './Sidebar'
import { taskTitle } from '../utils/task-title'

interface MoveConversationModalProps {
  task: TaskRecord
  /** Project the conversation currently lives in — never offered as a target. */
  currentProjectPath: string
  projects: ProjectRecord[]
  onCancel: () => void
  onMove: (projectPath: string) => void
}

/**
 * Target picker for the sidebar's Move action (OmniChat's assistant move
 * selector, adapted to projects). Only projects other than the conversation's
 * current one are offered — moving into the same project is a no-op by
 * definition. A pick moves immediately: there is nothing else to configure.
 */
export default function MoveConversationModal({
  task,
  currentProjectPath,
  projects,
  onCancel,
  onMove
}: MoveConversationModalProps) {
  // Escape must work even after focus leaves the dialog. Keep the latest
  // onCancel in a ref so the window listener is registered only once.
  const onCancelRef = useRef(onCancel)
  useEffect(() => {
    onCancelRef.current = onCancel
  }, [onCancel])
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      event.preventDefault()
      onCancelRef.current()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  // Titles can still be long; the hint stays two comfortable lines.
  const fullTitle = taskTitle(task)
  const title = fullTitle.length > 90 ? `${fullTitle.slice(0, 90)}…` : fullTitle

  const targets = useMemo(
    () =>
      projects
        .filter((project) => project.path !== currentProjectPath)
        .sort((a, b) => a.name.localeCompare(b.name)),
    [projects, currentProjectPath]
  )

  return (
    <div className="modal-backdrop move-modal-backdrop" onClick={onCancel}>
      <div
        className="modal move-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="move-modal-title"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="review-scope-head">
          <h2 id="move-modal-title">Move conversation</h2>
          <button
            type="button"
            className="chip-x"
            autoFocus
            onClick={onCancel}
            title="Close"
            aria-label="Close"
          >
            <XIcon size={12} />
          </button>
        </div>

        <p className="review-scope-hint">
          Move &ldquo;<span className="move-modal-task">{title}</span>&rdquo; to another
          project. The conversation keeps its history and continues in the new project&apos;s
          folder.
        </p>

        {targets.length === 0 ? (
          <div className="move-modal-empty">
            <FolderIcon size={18} />
            <span>No other projects yet. Add a project from the sidebar first.</span>
          </div>
        ) : (
          <div className="move-project-list" role="group" aria-label="Projects">
            {targets.map((project) => (
              <button
                key={project.path}
                type="button"
                className="move-project-row"
                title={project.path}
                onClick={() => onMove(project.path)}
              >
                <span className="move-project-icon">
                  <FolderIcon size={16} />
                </span>
                <span className="move-project-text">
                  <span className="move-project-name">{project.name}</span>
                  <span className="move-project-path">{project.path}</span>
                </span>
                <span className="move-project-count">
                  {project.tasks.length} {project.tasks.length === 1 ? 'chat' : 'chats'}
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
