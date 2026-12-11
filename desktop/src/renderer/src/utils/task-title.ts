/**
 * Renderer display-title helper. Mirrors host-core's `taskDisplayTitle`, but
 * without the host's prompt heuristic: every caller truncates for its own
 * surface (sidebar CSS, 72-char tabs, 90-char Move hint, export filename).
 */
export const TASK_TITLE_MAX = 120

export function taskTitle(task: { title?: string; prompt: string }): string {
  return task.title?.trim() || task.prompt
}

/** Keep optimistic title updates in lockstep with the host's 120-char store cap. */
export function capTaskTitle(text: string): string {
  return text.trim().slice(0, TASK_TITLE_MAX)
}

/**
 * Title-less conversations the Settings backfill can process. Running tasks
 * are excluded so an active first turn can finish and auto-name itself.
 */
export function collectTitleBackfillCandidates(
  projects: readonly { tasks?: readonly { id: string; title?: string }[] }[],
  runningTaskIds: ReadonlySet<string>,
): string[] {
  const ids: string[] = []
  for (const project of projects) {
    for (const task of project.tasks ?? []) {
      if (!task.title?.trim() && !runningTaskIds.has(task.id)) ids.push(task.id)
    }
  }
  return ids
}
