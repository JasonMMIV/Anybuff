/**
 * Pure helpers for the in-chat auto-retry strip.
 *
 * The strip is driven by `auto_retry` events from the host while a run is
 * alive, so its visibility must be derived from the retry notice itself:
 * a notice whose countdown has expired is the "retrying now…" state, and a
 * *stale* one (provider recovered on the next attempt but a terminal status
 * was missed) must not linger once the run is no longer active. Keeping these
 * decisions pure makes the renderer regression testable without mounting the
 * entire App.
 */

export interface AutoRetryStripNotice {
  attempt: number
  maxAttempts: number
  nextAt: number
  reason?: string
  headline?: string
  detail?: string
}

/**
 * Grace period after the retry deadline before a notice is considered stale.
 *
 * This is a *deliberate* trade-off: visibility is wall-clock based, so a retry
 * attempt that itself takes longer than the backoff drops the "retrying now…"
 * line after this grace window and the run continues under the normal running
 * indicator. That is preferable to the regression this fixes, where an expired
 * notice pinned "retrying now…" on screen forever whenever the recovering
 * attempt's terminal status never reached the renderer.
 */
export const AUTO_RETRY_STRIP_GRACE_MS = 1500

const RETRY_REASON_LABELS: Record<string, string> = {
  network: 'Network error',
  timeout: 'Request timed out',
  'rate-limit': 'Rate limit exceeded'
}

/** Live countdown line for the in-chat auto-retry strip. */
export function autoRetryStripText(
  notice: AutoRetryStripNotice,
  now: number
): string {
  const label = RETRY_REASON_LABELS[notice.reason ?? ''] ?? 'Temporary issue'
  const remaining = Math.max(0, Math.ceil((notice.nextAt - now) / 1000))
  if (remaining <= 0) return `${label} — retrying now…`
  return `${label} — retrying in ${remaining}s (attempt ${notice.attempt} of ${notice.maxAttempts})`
}

/**
 * Whether an auto-retry notice may still be shown. The notice is live only
 * while its run is active AND its countdown is still meaningful. Once the
 * retry time has passed, a healthy/reconnected run must clear the warning
 * instead of leaving "retrying now…" on screen forever.
 *
 * `nowTick` lags up to 500 ms behind real time; a small grace window keeps
 * the strip stable across that tick boundary while still clearing promptly.
 */
export function isAutoRetryStripVisible(
  notice: AutoRetryStripNotice | null | undefined,
  running: boolean,
  now: number
): boolean {
  if (!notice || !running) return false
  return !hasAutoRetryNoticeExpired(notice, now)
}

/** True once a notice's countdown (plus tick grace) is behind us. */
export function hasAutoRetryNoticeExpired(
  notice: AutoRetryStripNotice | null | undefined,
  now: number
): boolean {
  return Boolean(notice && now >= notice.nextAt + AUTO_RETRY_STRIP_GRACE_MS)
}

/**
 * Drop every expired notice from the per-task map (ADR-38: notices are keyed
 * by task). Returns the SAME reference when nothing expired so the caller's
 * state update stays a no-op. Pruning the whole map — not just the visible
 * tab's notice — prevents a background task's stale notice from flashing a
 * frozen countdown when its tab is opened later.
 */
export function pruneExpiredRetryNotices<T extends AutoRetryStripNotice>(
  notices: Readonly<Record<string, T>>,
  now: number
): Record<string, T> {
  let changed = false
  const next: Record<string, T> = {}
  for (const [taskId, notice] of Object.entries(notices)) {
    if (hasAutoRetryNoticeExpired(notice, now)) {
      changed = true
      continue
    }
    next[taskId] = notice
  }
  return changed ? next : (notices as Record<string, T>)
}
