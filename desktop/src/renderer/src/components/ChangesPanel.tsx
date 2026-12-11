import { useCallback, useEffect, useRef, useState } from 'react'
import type { UiEvent } from '../../../preload'
import { parseDiff, relDiffPath, type FileDiff } from '../utils/diff-parse'
import DiffPreviewModal from './DiffPreviewModal'

interface Props {
  events: UiEvent[]
  /** Monotonic signal bumped when the working tree may have changed. */
  refreshSignal?: number
  /** Panel is visible — signal refreshes only run while shown. */
  active?: boolean
  cwd: string | null
  onOpenFile: (path: string) => void
  /** Distinguishes "no project yet" from "no tab open on the zero-tab home". */
  hasProjects?: boolean
}

type DiffStatus = 'loading' | 'ok' | 'empty' | 'error'

/** Each refresh spawns `git diff`; coalesce a burst of signals into one run. */
const REFRESH_DEBOUNCE_MS = 500

const DEMO_DIFF = [
  'diff --git a/src/calculator.js b/src/calculator.js',
  'index 1234567..89abcde 100644',
  '--- a/src/calculator.js',
  '+++ b/src/calculator.js',
  '@@ -18,5 +18,8 @@ export function multiply(a, b) {',
  ' }',
  ' ',
  ' export function divide(a, b) {',
  '+  if (b === 0) {',
  "+    throw new RangeError('Cannot divide by zero')",
  '+  }',
  '   return a / b',
  ' }'
].join('\n')

/**
 * Right-panel Changes tab: a flat list of files changed in the working tree.
 * The diff itself is deliberately not rendered inline — clicking a row opens
 * it in the floating preview window (DiffPreviewModal).
 */
export default function ChangesPanel({ events, refreshSignal, active = true, cwd, onOpenFile, hasProjects }: Props) {
  const [diff, setDiff] = useState<FileDiff[]>([])
  const [status, setStatus] = useState<DiffStatus>('loading')
  const [previewPath, setPreviewPath] = useState<string | null>(null)
  /** Last consumed signal — keeps mount / project switches from double-fetching. */
  const lastSignalRef = useRef(refreshSignal ?? 0)
  /** Previous visibility, so only the hidden→visible edge triggers a reload. */
  const wasActiveRef = useRef(active)

  const refreshDiff = useCallback(() => {
    if (!cwd) return
    if (typeof window.AnyBuff === 'undefined') {
      const parsed = parseDiff(DEMO_DIFF)
      setDiff(parsed)
      setStatus(parsed.length > 0 ? 'ok' : 'empty')
      return
    }
    void (window.AnyBuff.gitDiff(cwd) as Promise<{ diff: string; files: string[] }>)
      .then((data) => {
        const parsed = parseDiff(data?.diff ?? '')
        setDiff(parsed)
        setStatus(parsed.length > 0 ? 'ok' : 'empty')
      })
      .catch(() => {
        setDiff([])
        setStatus('error')
      })
  }, [cwd])

  // Refresh on mount / project switch. The panel unmounts when the tab is
  // switched away, so re-activating Changes always starts from fresh state.
  useEffect(() => {
    setDiff([])
    setPreviewPath(null)
    if (!cwd) {
      setStatus('empty')
      return
    }
    setStatus('loading')
    refreshDiff()
  }, [cwd, refreshDiff])

  // Query-index / subagent events land in this array (agent tool results return
  // before App's fallback append); the refreshSignal effect below carries file
  // edits, while this path keeps those rarer events from going stale.
  const lastEvent = events[events.length - 1]
  useEffect(() => {
    if (lastEvent && (lastEvent.type === 'tool_result' || lastEvent.type === 'finish')) {
      refreshDiff()
    }
  }, [lastEvent, refreshDiff])

  // Agent activity / revert / host reconnect: debounce a burst of signals into
  // one `git diff`, only while this panel is actually visible. The ref keeps a
  // mount / project switch from scheduling a duplicate fetch (the effect above
  // already refreshed once).
  useEffect(() => {
    const signal = refreshSignal ?? 0
    if (signal === lastSignalRef.current) return
    lastSignalRef.current = signal
    // While hidden, remember the signal but let the re-open effect below do the
    // single catch-up fetch instead of spawning git with nobody watching.
    if (!active) return
    const timer = setTimeout(() => refreshDiff(), REFRESH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [refreshSignal, active, refreshDiff])

  // Re-opening the panel may reveal changes made while it was hidden.
  useEffect(() => {
    const wasActive = wasActiveRef.current
    wasActiveRef.current = active
    if (wasActive || !active) return
    refreshDiff()
  }, [active, refreshDiff])

  const previewFile = previewPath ? diff.find((f) => f.path === previewPath) ?? null : null

  return (
    <div className="diff-view changes-view">
      {!cwd && (
        <div className="panel-empty">
          {hasProjects ? 'No open tab.' : 'Select a project folder first.'}
        </div>
      )}
      {cwd && status === 'loading' && <div className="panel-empty">Loading changes…</div>}
      {cwd && status === 'empty' && <div className="panel-empty">Git not initialized or no changes yet.</div>}
      {cwd && status === 'error' && <div className="panel-empty">Could not load changes.</div>}

      {cwd && status === 'ok' && (
        <div className="diff-files">
          {diff.map((f) => (
            <button
              key={f.path}
              className="diff-file-row"
              onClick={() => setPreviewPath(f.path)}
              title={`${relDiffPath(f.path)} — click to preview`}
            >
              <span className="diff-file-name">{relDiffPath(f.path)}</span>
              <span className="diff-file-stats">
                <span className="stat-add">+{f.added}</span>
                <span className="stat-del">-{f.removed}</span>
              </span>
            </button>
          ))}
        </div>
      )}

      {previewFile && cwd && (
        <DiffPreviewModal
          file={previewFile}
          onClose={() => setPreviewPath(null)}
          onOpenFile={() => {
            const path = joinPath(cwd, relDiffPath(previewFile.path))
            setPreviewPath(null)
            onOpenFile(path)
          }}
        />
      )}
    </div>
  )
}

function joinPath(cwd: string, rel: string): string {
  const sep = cwd.includes('\\') ? '\\' : '/'
  return `${cwd.replace(/[\\/]+$/, '')}${sep}${rel.split('/').join(sep)}`
}
