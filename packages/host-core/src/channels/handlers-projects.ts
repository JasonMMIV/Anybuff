/**
 * Project & task-history handlers (AnyBuff:listProjects / deleteTask /
 * renameTask / removeProject / getTaskView / trimTaskLastTurn / searchHistory).
 *
 * Ported verbatim from the Electron shell's registerIpc().
 */

import {
  listProjects as listProjectsFn,
  deleteTask as deleteTaskFn,
  renameTask as renameTaskFn,
  removeProject as removeProjectFn,
  searchHistory as searchHistoryFn,
  saveCwd as saveCwdFn,
  touchProject as touchProjectFn,
  getTaskSelection,
  updateTaskSelection,
  findTaskRecord,
  moveTaskToProject,
  type TaskSelection,
} from '../settings/settings'
import {
  getSessionSnapshot,
  isTaskRunning,
  dropSession,
  forkSession,
  trimLastTurn,
  updateSessionCwd,
} from '../sessions/session-store'
import { getAppSettings } from '../settings/settings'
import { AGENT_ID_FOR_MODE, resolveRoutedModelForRun, broadcastEvent } from '../run/start-run'
import { generateTaskTitleForTask } from '../sessions/title-generator'
import { resolveEffectiveContextWindow } from '@codebuff/sdk'
import type { UIAgentMode } from '../contracts/types'

/**
 * Resolve the current model window for each UI mode, so a reopened task can
 * show context usage before its next run emits `context_window`.
 *
 * `contextTokenCount` is history-derived, while the window comes from the
 * current routing — after a model/mode switch the ratio is an approximation
 * until the next run reports its own `context_window`.
 *
 * Display-only: settings may be unset or malformed, and the caller already has
 * a fallback (used tokens only), so this fails quiet rather than blocking the
 * conversation snapshot. Malformed provider config is surfaced separately by
 * `getProviderConfigHealth()`.
 */
function resolveModeContextWindows(): Partial<Record<UIAgentMode, number>> | undefined {
  try {
    const settings = getAppSettings()
    const windows: Partial<Record<UIAgentMode, number>> = {}
    for (const mode of Object.keys(AGENT_ID_FOR_MODE) as UIAgentMode[]) {
      const model = resolveRoutedModelForRun(
        settings,
        AGENT_ID_FOR_MODE[mode],
      )
      const windowTokens = model
        ? resolveEffectiveContextWindow(model)
        : undefined
      if (typeof windowTokens === 'number') windows[mode] = windowTokens
    }
    return Object.keys(windows).length > 0 ? windows : undefined
  } catch {
    return undefined
  }
}

/** AnyBuff:listProjects */
export function listProjects(): unknown {
  return listProjectsFn()
}

/** AnyBuff:saveCwd — persist the currently open project folder. The desktop
 * shell persists it inside its selectFolder IPC handler; the WS shim (Android)
 * calls this channel instead so a page reload restores the project. */
export function saveCwd(cwd: string): unknown {
  if (!cwd) return { ok: false, error: 'Missing cwd' }
  saveCwdFn(cwd)
  return { ok: true }
}

/** AnyBuff:touchProject — bump a known project to the front of the sidebar. */
export function touchProject(cwd: string): unknown {
  if (!cwd) return { ok: false, error: 'Missing cwd' }
  touchProjectFn(cwd)
  return { ok: true }
}

/** AnyBuff:deleteTask */
export function deleteTask(taskId: string): unknown {
  if (!taskId) return { ok: false, error: 'Missing taskId' }
  if (isTaskRunning(taskId)) return { ok: false, error: 'Stop the running task before deleting it.' }
  dropSession(taskId)
  deleteTaskFn(taskId)
  return { ok: true }
}

/** AnyBuff:renameTask */
export function renameTask(payload: { taskId: string; newPrompt: string }): unknown {
  if (!payload || typeof payload.taskId !== 'string' || typeof payload.newPrompt !== 'string') {
    return { ok: false, error: 'Invalid payload' }
  }
  const ok = renameTaskFn(payload.taskId, payload.newPrompt)
  return { ok }
}

/**
 * AnyBuff:generateTaskTitle — one-task backfill primitive. No UI/menu entry:
 * the Settings runner calls it once per title-less conversation.
 */
export async function generateTaskTitle(taskId: string): Promise<unknown> {
  if (!taskId || typeof taskId !== 'string') {
    return { ok: false, outcome: 'missing', error: 'Missing taskId' }
  }
  const result = await generateTaskTitleForTask(taskId, (title) =>
    broadcastEvent({ type: 'task_title', taskId, title }),
  )
  if (result.outcome === 'generated') {
    return { ok: true, outcome: result.outcome, title: result.title }
  }
  // `ok:false` also covers successful no-ops (kept/legacy/no-text); the
  // renderer classifies by `outcome`. `error` is still required by the channel
  // contract for every failure-shaped envelope.
  const messages: Record<string, string> = {
    'already-titled': 'The conversation already has a title.',
    'legacy-rename': 'Kept the existing manually renamed title.',
    'no-text': 'The conversation has no text to name.',
    'in-flight': 'Title generation is already in progress.',
    missing: 'Conversation not found.',
    failed: 'Title generation failed.',
  }
  return {
    ok: false,
    outcome: result.outcome,
    error: messages[result.outcome] ?? 'Title generation failed.',
  }
}

/** AnyBuff:removeProject */
export function removeProject(projectPath: string): unknown {
  if (!projectPath) return { ok: false, error: 'Missing projectPath' }
  const project = getAppSettings().projects.find((p) => p.path === projectPath)
  const runningInside = (project?.tasks ?? []).some((t) => isTaskRunning(t.id))
  if (runningInside) {
    return { ok: false, error: 'Stop the running task before removing this project.' }
  }
  for (const t of project?.tasks ?? []) {
    dropSession(t.id)
  }
  const ok = removeProjectFn(projectPath)
  return { ok }
}

/** AnyBuff:getTaskView — full snapshot of a conversation. */
export function getTaskView(taskId: string): unknown {
  if (!taskId) return { ok: false, error: 'Missing taskId' }
  const snapshot = getSessionSnapshot(taskId)
  const selection = getTaskSelection(taskId)
  const contextWindowTokensByMode = resolveModeContextWindows()
  return {
    ok: true,
    ...snapshot,
    ...(selection ? { selection } : {}),
    ...(contextWindowTokensByMode ? { contextWindowTokensByMode } : {}),
  }
}

/** AnyBuff:setTaskSelection — persist the visible tab's composer choices. */
export function setTaskSelection(payload: {
  taskId: string
  selection?: TaskSelection
}): unknown {
  if (!payload?.taskId || !payload.selection) {
    return { ok: false, error: 'Invalid payload' }
  }
  const task = updateTaskSelection(payload.taskId, payload.selection)
  if (!task) return { ok: false, error: 'Task not found' }
  return { ok: true, selection: task.selection ?? {} }
}

/** AnyBuff:trimTaskLastTurn — revert support. */
export function trimTaskLastTurn(payload: { taskId: string; userText: string }): unknown {
  if (!payload?.taskId || !payload.userText) return { ok: false, error: 'Invalid payload' }
  if (isTaskRunning(payload.taskId)) return { ok: false, error: 'Stop the running task first.' }
  const ok = trimLastTurn(payload.taskId, payload.userText)
  return ok ? { ok: true } : { ok: false, error: 'Original turn not found in this conversation.' }
}

/**
 * AnyBuff:forkTask — branch a conversation: copy every message up to (and
 * including) `messageIndex` into a new task under the same project. Returns the
 * new task + project so the renderer can open its tab immediately.
 */
export function forkTask(payload: {
  taskId: string
  messageIndex: number
  anchorText?: string
}): unknown {
  if (!payload?.taskId || typeof payload.messageIndex !== 'number') {
    return { ok: false, error: 'Invalid payload' }
  }
  if (isTaskRunning(payload.taskId)) {
    return { ok: false, error: 'Stop the running task before forking it.' }
  }
  const result = forkSession(payload.taskId, payload.messageIndex, payload.anchorText)
  if (!result.ok) return result
  const forked = findTaskRecord(result.taskId)
  return {
    ok: true,
    taskId: result.taskId,
    ...(forked ? { task: forked.task, project: forked.project } : {}),
  }
}

/**
 * AnyBuff:moveTask — sidebar Move: re-home a conversation in another project.
 * Transcript/run-state files stay keyed by task id, so only project metadata
 * and the in-memory session's cwd change; the next turn runs in the
 * destination project's folder.
 */
export function moveTask(payload: { taskId: string; projectPath: string }): unknown {
  if (!payload?.taskId || !payload?.projectPath) {
    return { ok: false, error: 'Invalid payload' }
  }
  if (isTaskRunning(payload.taskId)) {
    return { ok: false, error: 'Stop the running task before moving it.' }
  }
  const result = moveTaskToProject(payload.taskId, payload.projectPath)
  if (!result.ok) return result
  updateSessionCwd(payload.taskId, result.project.path)
  return { ok: true, task: result.task, project: result.project }
}

/** AnyBuff:searchHistory */
export async function searchHistory(query: string): Promise<unknown> {
  return await searchHistoryFn(query)
}
