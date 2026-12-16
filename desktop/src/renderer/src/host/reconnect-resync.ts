/**
 * Socket-only reconnect resync (ADR-45 P0-C).
 *
 * During a WS outage the host keeps running (and finishing) turns — and keeps
 * persisting them — but the shim resolves every in-flight runPrompt as a
 * transport error and the WS host unsubscribes from the event bus while no
 * client is connected, so the renderer loses both the running set and every
 * event emitted during the outage. Engine death reloads this page; a
 * socket-only blip does not. This watcher covers that path: on
 * 'anybuff:host-reconnected' it re-pulls the authoritative state (running
 * task ids) and reloads the visible conversation so the outage's output
 * stops being invisible.
 */
import type { ProjectRecord, TaskRecord } from '../components/Sidebar'
import { reconcileRunStarts } from '../utils/run-state'

const RECONNECT_EVENT = 'anybuff:host-reconnected'

export interface ReconnectResyncOptions {
  isPreview: boolean
  getCurrentTaskId: () => string | null
  getProjects: () => ProjectRecord[]
  getCwd: () => string | null
  basenameOf: (path: string) => string
  onOpenTask: (project: ProjectRecord, task: TaskRecord) => Promise<void>
  setRunningTaskIds: (ids: ReadonlySet<string>) => void
  setRunStartedAtByTask: (
    updater: (prev: Record<string, number>) => Record<string, number>
  ) => void
}

export function watchReconnectResync(options: ReconnectResyncOptions): () => void {
  // Throttle + single-flight with a trailing edge: reconnect flapping must
  // not spam full view reloads, two overlapping resyncs could clobber each
  // other's adopted running set, and a reconnect event arriving while one is
  // in flight (slow host) must not be silently lost — it is remembered and
  // re-run once the current resync settles.
  const RESYNC_THROTTLE_MS = 2000
  let lastStartedAt = 0
  let inFlight = false
  let pending = false
  const run = (force: boolean) => {
    if (inFlight) {
      pending = true
      return
    }
    const now = Date.now()
    if (!force && !pending && now - lastStartedAt < RESYNC_THROTTLE_MS) {
      pending = true
      return
    }
    lastStartedAt = now
    inFlight = true
    void resync(options).finally(() => {
      inFlight = false
      if (pending) {
        pending = false
        run(true)
      }
    })
  }
  const handler = () => run(false)
  window.addEventListener(RECONNECT_EVENT, handler)
  return () => window.removeEventListener(RECONNECT_EVENT, handler)
}

async function resync(options: ReconnectResyncOptions): Promise<void> {
  if (options.isPreview) return
  try {
    const state = (await window.AnyBuff.getState()) as { runningTaskIds?: unknown }
    const ids = Array.isArray(state?.runningTaskIds) ? state.runningTaskIds.map(String) : []
    const now = Date.now()
    options.setRunningTaskIds(new Set(ids))
    // Reconciled start times: tasks that were already running locally keep
    // their original start; tasks newly discovered start at the host clock.
    options.setRunStartedAtByTask((prev) => reconcileRunStarts(prev, ids, now))

    const taskId = options.getCurrentTaskId()
    if (!taskId) return
    // Prefer the project that actually owns the task; fall back to the
    // project matching the cwd (basename compare, mirroring tab matching).
    const projects = options.getProjects()
    let owner = projects.find((project) => project.tasks.some((task) => task.id === taskId))
    if (!owner) {
      const cwd = options.getCwd()
      if (!cwd) return
      owner =
        projects.find((project) => project.path === cwd) ??
        projects.find(
          (project) => options.basenameOf(project.path) === options.basenameOf(cwd)
        )
    }
    const task: TaskRecord | undefined = owner?.tasks.find((entry) => entry.id === taskId)
    if (owner && task) {
      await options.onOpenTask(owner, task)
    }
  } catch {
    // Best-effort resync: a reconnect that lands before the host is ready to
    // answer must not throw into the window event handler.
  }
}
