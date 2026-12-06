import { describe, expect, test } from 'bun:test'
import { timeAgo } from '../src/renderer/src/utils/time-ago'

const NOW = Date.UTC(2026, 11, 6, 12, 0, 0)
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

describe('timeAgo', () => {
  test('reports sub-minute ages as now', () => {
    expect(timeAgo(NOW, NOW)).toBe('now')
    expect(timeAgo(NOW - 59_000, NOW)).toBe('now')
  })

  test('steps through minutes, hours and days', () => {
    expect(timeAgo(NOW - MINUTE, NOW)).toBe('1m')
    expect(timeAgo(NOW - 59 * MINUTE, NOW)).toBe('59m')
    expect(timeAgo(NOW - HOUR, NOW)).toBe('1h')
    expect(timeAgo(NOW - 23 * HOUR, NOW)).toBe('23h')
    expect(timeAgo(NOW - DAY, NOW)).toBe('1d')
    expect(timeAgo(NOW - 6 * DAY, NOW)).toBe('6d')
  })

  test('switches to weeks, then months, then years', () => {
    expect(timeAgo(NOW - 7 * DAY, NOW)).toBe('1w')
    expect(timeAgo(NOW - 27 * DAY, NOW)).toBe('3w')
    expect(timeAgo(NOW - 34 * DAY, NOW)).toBe('4w')
    expect(timeAgo(NOW - 35 * DAY, NOW)).toBe('1mo')
    expect(timeAgo(NOW - 359 * DAY, NOW)).toBe('11mo')
    expect(timeAgo(NOW - 360 * DAY, NOW)).toBe('1y')
    expect(timeAgo(NOW - 730 * DAY, NOW)).toBe('2y')
  })

  test('clamps future timestamps to now', () => {
    expect(timeAgo(NOW + DAY, NOW)).toBe('now')
  })
})
