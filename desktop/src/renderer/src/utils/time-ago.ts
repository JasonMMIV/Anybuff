/**
 * Compact relative timestamp for the sidebar history list.
 *
 * Ladder: now → Nm → Nh → Nd → Nw → Nmo → Ny. The unit is the widest possible
 * label (`5mo`), so the date column never competes with the task title.
 * Months use the usual 30-day approximation and years 12 months; precision
 * beyond the displayed unit is intentionally discarded.
 */
export function timeAgo(ts: number, now: number = Date.now()): string {
  const diff = Math.max(0, now - ts)
  const minutes = Math.floor(diff / 60_000)
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`
  const days = Math.floor(hours / 24)
  if (days < 7) return `${days}d`
  const weeks = Math.floor(days / 7)
  if (weeks < 5) return `${weeks}w`
  const months = Math.floor(days / 30)
  if (months < 12) return `${months}mo`
  const years = Math.floor(months / 12)
  return `${years}y`
}
