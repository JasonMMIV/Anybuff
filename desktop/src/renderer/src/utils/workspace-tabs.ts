/**
 * Titlebar workspace tabs — pure helpers shared by App and unit tests.
 *
 * A tab is a VIEW over the host conversation store (never a second copy):
 * task tabs reattach via `getTaskView`; draft tabs have no host task yet and
 * become a task tab when their first prompt is sent.
 */

import type { PartialTabSelection } from './tab-selection'

export interface WorkspaceTab {
  id: string
  /** Host task id; `null` while this is an unsent draft. */
  taskId: string | null
  /** Project the conversation belongs to; `null` only before a folder is picked. */
  projectPath: string | null
  title: string
  /** Per-tab composer selection; partial when restored from a legacy task. */
  selection?: PartialTabSelection
}

/** Unique renderer-local tab id (never persisted, never sent to the host). */
export function makeTabId(now = Date.now(), random = Math.random()): string {
  return `tab-${now.toString(36)}-${random.toString(36).slice(2, 8)}`
}

/**
 * First line, collapsed whitespace, capped for a titlebar tab. Code-point
 * slicing keeps surrogate pairs (emoji) intact at the truncation boundary.
 */
export function tabTitleFromPrompt(prompt: string | undefined, fallback = 'New Task'): string {
  const text = (prompt ?? '').replace(/\s+/g, ' ').trim()
  if (!text) return fallback
  const chars = Array.from(text)
  return chars.length > 72 ? `${chars.slice(0, 71).join('')}…` : text
}

/** First empty draft tab for a project (reuse instead of piling up blanks). */
export function findDraftTab(
  tabs: readonly WorkspaceTab[],
  projectPath: string
): WorkspaceTab | undefined {
  return tabs.find((tab) => tab.taskId === null && tab.projectPath === projectPath)
}

/**
 * Retarget an active DRAFT tab at another project, in place. Returns the next
 * tab list (the caller commits it) or null when the tab is missing or is a
 * task tab — a task tab belongs to its host conversation, whose project cannot
 * be changed by retargeting the view.
 *
 * Used by the New Task page's project picker: switching projects there must
 * keep the current tab (and its composer draft), not spawn another one.
 */
export function retargetDraftTab(
  tabs: readonly WorkspaceTab[],
  tabId: string | null,
  projectPath: string
): WorkspaceTab[] | null {
  if (!tabId) return null
  const tab = tabs.find((item) => item.id === tabId)
  if (!tab || tab.taskId !== null) return null
  return tabs.map((item) => (item.id === tabId ? { ...item, projectPath } : item))
}

/** Composer state fed into the pristine check (live state, never the cache). */
export interface DraftCleanliness {
  textEmpty: boolean
  sessionEmpty: boolean
  queueEmpty: boolean
}

/**
 * Only an unsent draft (`taskId === null`) with no typed text, no composer
 * extras (attachments / interview / !command output), and no queued messages
 * may be replaced in place without losing user work.
 *
 * The tab's `selection` is deliberately ignored: switching mode/model on an
 * otherwise empty draft is still a pristine draft — opening a history
 * conversation takes its own persisted selection over, and retargeting the
 * draft at another project keeps the stored selection.
 */
export function isPristineDraftTab(
  tab: WorkspaceTab | null | undefined,
  state: DraftCleanliness
): boolean {
  return Boolean(
    tab &&
      tab.taskId === null &&
      state.textEmpty &&
      state.sessionEmpty &&
      state.queueEmpty
  )
}

/**
 * Replace an active pristine draft tab with a host conversation in place,
 * preserving the tab id and its strip slot (consistent with `bindTabToTask`,
 * avoiding DOM remount flicker while transitioning `activeViewTaskId`).
 * Returns null if `tabId` is missing, `next.taskId` is empty, or the target
 * is already a task tab.
 */
export function replaceDraftTabWithTask(
  tabs: readonly WorkspaceTab[],
  tabId: string | null,
  next: Pick<WorkspaceTab, 'taskId' | 'projectPath' | 'title' | 'selection'>
): WorkspaceTab[] | null {
  if (!tabId || !next.taskId) return null
  const target = tabs.find((item) => item.id === tabId)
  if (!target || target.taskId !== null) return null
  return tabs.map((item) =>
    item.id === tabId
      ? {
          ...item,
          taskId: next.taskId,
          projectPath: next.projectPath,
          title: next.title,
          selection: next.selection,
        }
      : item
  )
}

/**
 * Pick the nearest surviving neighbour when one or more tabs are removed at
 * once (e.g. removing a project with multiple open tabs). Prefers the next
 * surviving tab to the right of `activeId`, then falls back leftwards.
 */
export function neighborTabAfterRemoval(
  tabs: readonly WorkspaceTab[],
  activeId: string | null,
  removedIds: ReadonlySet<string>
): WorkspaceTab | null {
  if (!activeId) return tabs.find((tab) => !removedIds.has(tab.id)) ?? null
  const idx = tabs.findIndex((tab) => tab.id === activeId)
  if (idx < 0) return tabs.find((tab) => !removedIds.has(tab.id)) ?? null
  for (let i = idx + 1; i < tabs.length; i++) {
    if (!removedIds.has(tabs[i].id)) return tabs[i]
  }
  for (let i = idx - 1; i >= 0; i--) {
    if (!removedIds.has(tabs[i].id)) return tabs[i]
  }
  return null
}

/** Neighbour to select after closing a tab (null when no tabs remain). */
export function neighborTabAfterClose(
  tabs: readonly WorkspaceTab[],
  closedId: string
): WorkspaceTab | null {
  const idx = tabs.findIndex((tab) => tab.id === closedId)
  if (idx < 0) return null
  const remaining = tabs.filter((tab) => tab.id !== closedId)
  return remaining[Math.min(idx, remaining.length - 1)] ?? null
}

export type TabDropEdge = 'before' | 'after'

/**
 * Move a tab next to another tab in the titlebar strip. `before`/`after` refer
 * to the target tab in the ORIGINAL list; the source is removed first so
 * dropping a tab rightwards does not land one slot off.
 *
 * Returns null when nothing would change (same tab, unknown ids, or a drop
 * that already matches the current order) so callers can skip a re-render.
 */
export function moveWorkspaceTab(
  tabs: readonly WorkspaceTab[],
  sourceId: string,
  targetId: string,
  edge: TabDropEdge
): WorkspaceTab[] | null {
  if (sourceId === targetId) return null
  const source = tabs.find((tab) => tab.id === sourceId)
  if (!source || !tabs.some((tab) => tab.id === targetId)) return null
  const without = tabs.filter((tab) => tab.id !== sourceId)
  const targetIndex = without.findIndex((tab) => tab.id === targetId)
  const insertAt = edge === 'before' ? targetIndex : targetIndex + 1
  const next = [...without.slice(0, insertAt), source, ...without.slice(insertAt)]
  return next.every((tab, index) => tab.id === tabs[index]?.id) ? null : next
}

/**
 * First letter of the project folder, for the circular tab avatar. Handles
 * Windows and POSIX separators, trailing separators, drive roots and dot
 * folders (`.config` → C). Returns `?` when the tab has no project yet.
 */
export function projectInitial(projectPath: string | null | undefined): string {
  const trimmed = (projectPath ?? '').replace(/[\\/]+$/, '')
  const name = trimmed.split(/[\\/]/).pop() ?? ''
  const chars = Array.from(name.trim())
  const pick =
    chars.find((char) => /[\p{L}\p{N}]/u.test(char)) ??
    chars.find((char) => !/[\s.]/u.test(char)) ??
    '?'
  return pick.toUpperCase()
}
