import { describe, expect, test } from 'bun:test'
import {
  AUTO_RETRY_STRIP_GRACE_MS,
  autoRetryStripText,
  hasAutoRetryNoticeExpired,
  isAutoRetryStripVisible,
  pruneExpiredRetryNotices,
  type AutoRetryStripNotice,
} from '../src/renderer/src/utils/auto-retry-strip'

const notice = (overrides: Partial<AutoRetryStripNotice> = {}): AutoRetryStripNotice => ({
  attempt: 2,
  maxAttempts: 4,
  nextAt: 10_000,
  reason: 'rate-limit',
  ...overrides,
})

describe('autoRetryStripText', () => {
  test('shows the rate-limit label while the countdown is active', () => {
    expect(autoRetryStripText(notice(), 8_000)).toBe(
      'Rate limit exceeded — retrying in 2s (attempt 2 of 4)'
    )
  })

  test('shows the transient retrying-now text at the deadline', () => {
    expect(autoRetryStripText(notice(), 10_000)).toBe('Rate limit exceeded — retrying now…')
  })

  test('falls back to a generic label for an unknown reason', () => {
    expect(autoRetryStripText(notice({ reason: undefined }), 8_000)).toBe(
      'Temporary issue — retrying in 2s (attempt 2 of 4)'
    )
  })
})

describe('isAutoRetryStripVisible', () => {
  test('hides the banner once the retry deadline has passed', () => {
    // Regression: after an auto retry recovers, the last `auto_retry` notice
    // stayed in retryNoticeByTask and "retrying now…" never disappeared.
    expect(isAutoRetryStripVisible(notice(), true, 10_000)).toBe(true)
    expect(isAutoRetryStripVisible(notice(), true, 10_000 + AUTO_RETRY_STRIP_GRACE_MS)).toBe(false)
  })

  test('hides the banner when the run is no longer active', () => {
    expect(isAutoRetryStripVisible(notice(), false, 9_000)).toBe(false)
  })

  test('hides the banner when no notice exists', () => {
    expect(isAutoRetryStripVisible(undefined, true, 9_000)).toBe(false)
    expect(isAutoRetryStripVisible(null, true, 9_000)).toBe(false)
  })

  test('expiry detection is stable across tick boundaries', () => {
    expect(hasAutoRetryNoticeExpired(notice(), 10_000)).toBe(false)
    expect(hasAutoRetryNoticeExpired(notice(), 10_000 + AUTO_RETRY_STRIP_GRACE_MS - 1)).toBe(false)
    expect(hasAutoRetryNoticeExpired(notice(), 10_000 + AUTO_RETRY_STRIP_GRACE_MS)).toBe(true)
  })
})

describe('pruneExpiredRetryNotices', () => {
  test('drops expired notices for every task, not just the visible one', () => {
    const notices = {
      'task-a': notice({ nextAt: 10_000 }),
      'task-b': notice({ nextAt: 50_000 }),
    }
    const now = 10_000 + AUTO_RETRY_STRIP_GRACE_MS
    const pruned = pruneExpiredRetryNotices(notices, now)
    expect(Object.keys(pruned)).toEqual(['task-b'])
    // The live notice instance is preserved (no needless remount).
    expect(pruned['task-b']).toBe(notices['task-b'])
  })

  test('returns the same reference when nothing expired', () => {
    const notices = { 'task-a': notice({ nextAt: 50_000 }) }
    expect(pruneExpiredRetryNotices(notices, 1_000)).toBe(notices)
    expect(pruneExpiredRetryNotices({}, 1_000)).toEqual({})
  })

  test('an empty map stays empty (idle render is a no-op)', () => {
    const empty: Record<string, AutoRetryStripNotice> = {}
    expect(pruneExpiredRetryNotices(empty, 10_000)).toBe(empty)
  })

  test('never mutates the input map', () => {
    const notices = { 'task-a': notice({ nextAt: 10_000 }) }
    const before = { ...notices }
    pruneExpiredRetryNotices(notices, 10_000 + AUTO_RETRY_STRIP_GRACE_MS)
    expect(notices).toEqual(before)
  })
})
