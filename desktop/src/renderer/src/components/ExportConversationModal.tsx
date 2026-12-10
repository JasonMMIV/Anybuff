import { useEffect, useRef, useState } from 'react'

import type {
  ExportOptions,
  ToolResultExportMode,
} from '../utils/export-conversation'
import { XIcon } from './Icons'

interface ExportConversationModalProps {
  onCancel: () => void
  onExport: (options: ExportOptions) => void
}

const DEFAULT_TOOL_RESULTS: ToolResultExportMode = 'summary'

const TOOL_RESULT_OPTIONS: Array<{
  value: ToolResultExportMode
  label: string
  description: string
}> = [
  {
    value: 'none',
    label: "Don't include",
    description: 'Omit tool cards entirely.',
  },
  {
    value: 'summary',
    label: 'Summary only',
    description: 'Tool name, key parameters, status and condensed diff.',
  },
  {
    value: 'full',
    label: 'Full output',
    description: 'Keep every tool input and result.',
  },
]

/**
 * Pre-export choices. The conversation is always exported; this dialog only
 * decides how much of the tool transcript and model reasoning goes with it.
 * Defaults lean compact: summarized tool results, no reasoning.
 */
export default function ExportConversationModal({
  onCancel,
  onExport,
}: ExportConversationModalProps) {
  const [toolResults, setToolResults] =
    useState<ToolResultExportMode>(DEFAULT_TOOL_RESULTS)
  const [includeReasoning, setIncludeReasoning] = useState(false)
  // A fast double-Enter must not open two native save dialogs before the
  // parent unmounts this dialog.
  const submittedRef = useRef(false)

  // Escape must work even after focus leaves the dialog (e.g. clicking the
  // hint text). Keep the latest onCancel in a ref so the window listener is
  // registered only once.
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

  const submit = () => {
    if (submittedRef.current) return
    submittedRef.current = true
    onExport({ toolResults, includeReasoning })
  }

  return (
    <div className="modal-backdrop export-modal-backdrop" onClick={onCancel}>
      <div
        className="modal export-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="export-modal-title"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          // Enter exports from anywhere in the dialog; focused buttons keep
          // their native action (Cancel cancels, Export submits). Escape is
          // handled by the window listener so it also works after focus leaves.
          if (
            event.key === 'Enter' &&
            !(event.target instanceof HTMLButtonElement)
          ) {
            event.preventDefault()
            event.stopPropagation()
            submit()
          }
        }}
      >
        <div className="review-scope-head">
          <h2 id="export-modal-title">Export conversation</h2>
          <button
            type="button"
            className="chip-x"
            onClick={onCancel}
            title="Close"
            aria-label="Close"
          >
            <XIcon size={12} />
          </button>
        </div>

        <p className="review-scope-hint">
          Saved as a Markdown file. Choose what it should contain.
        </p>

        <form
          onSubmit={(event) => {
            event.preventDefault()
            submit()
          }}
        >
          <div
            className="export-section-label"
            id="export-tool-results-heading"
          >
            Tool execution results
          </div>
          <div
            className="export-option-list"
            role="radiogroup"
            aria-labelledby="export-tool-results-heading"
          >
            {TOOL_RESULT_OPTIONS.map((option) => {
              const selected = toolResults === option.value
              return (
                <label
                  key={option.value}
                  className={`export-option${selected ? ' is-selected' : ''}`}
                >
                  <input
                    id={`export-tool-result-${option.value}`}
                    type="radio"
                    name="export-tool-results"
                    value={option.value}
                    checked={selected}
                    autoFocus={option.value === DEFAULT_TOOL_RESULTS}
                    onChange={() => setToolResults(option.value)}
                  />
                  <span className="export-option-text">
                    <span className="export-option-label">{option.label}</span>
                    <span className="export-option-desc">
                      {option.description}
                    </span>
                  </span>
                </label>
              )
            })}
          </div>

          <div
            className="export-section-label export-reasoning-heading"
            id="export-reasoning-heading"
          >
            Reasoning
          </div>
          <div role="group" aria-labelledby="export-reasoning-heading">
            <label
              className={`export-reasoning-row${includeReasoning ? ' is-selected' : ''}`}
            >
              <input
                id="export-include-reasoning"
                type="checkbox"
                checked={includeReasoning}
                onChange={(event) => setIncludeReasoning(event.target.checked)}
              />
              <span className="export-option-text">
                <span className="export-option-label">Include reasoning</span>
                <span className="export-option-desc">
                  Add the model&apos;s reasoning to the file.
                </span>
              </span>
            </label>
          </div>

          <div className="modal-actions">
            <button type="button" className="btn" onClick={onCancel}>
              Cancel
            </button>
            <button type="submit" className="btn primary">
              Export
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
