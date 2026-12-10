import type { ProjectRecord } from '../components/Sidebar'

/**
 * Re-home one conversation inside the renderer's optimistic projects list
 * (sidebar Move): drop it from its current project and put it at the top of
 * the destination. Pure — returns the SAME array reference when the move is
 * impossible (unknown task/project, or already in the destination), so callers
 * can skip a redundant setState.
 *
 * The host is the source of truth for the persisted move; this mirror exists
 * so the sidebar re-sorts immediately instead of waiting for a refetch.
 */
export function moveTaskBetweenProjects(
  projects: ProjectRecord[],
  taskId: string,
  targetPath: string
): ProjectRecord[] {
  const destination = projects.find((project) => project.path === targetPath)
  if (!destination) return projects
  const source = projects.find((project) => project.tasks.some((task) => task.id === taskId))
  if (!source || source.path === targetPath) return projects
  const task = source.tasks.find((item) => item.id === taskId)
  if (!task) return projects
  const moved = { ...task, updatedAt: Date.now() }
  return projects.map((project) => {
    if (project.path === source.path) {
      return { ...project, tasks: project.tasks.filter((item) => item.id !== taskId) }
    }
    if (project.path === targetPath) {
      return {
        ...project,
        tasks: [moved, ...project.tasks.filter((item) => item.id !== taskId)]
      }
    }
    return project
  })
}

/** Point a moved conversation's open tab at its new project. */
export function retargetTabProjectPath<
  T extends { taskId?: string | null; projectPath: string | null }
>(tabs: T[], taskId: string, targetPath: string): T[] {
  let changed = false
  const next = tabs.map((tab) => {
    if (tab.taskId !== taskId || tab.projectPath === targetPath) return tab
    changed = true
    return { ...tab, projectPath: targetPath }
  })
  return changed ? next : tabs
}

/** Carry a moved conversation's parked prompts to the new project folder. */
export function retargetQueuedCwd<
  T extends { taskId?: string | null; cwd?: string }
>(items: T[], taskId: string, targetPath: string): T[] {
  let changed = false
  const next = items.map((item) => {
    if (item.taskId !== taskId || item.cwd === targetPath) return item
    changed = true
    return { ...item, cwd: targetPath }
  })
  return changed ? next : items
}
