import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'

/**
 * CSS-contract test (not a DOM/behavior test). AskUserBanner sits between the
 * chat scroll view and the composer in a non-scrolling flex column. A round
 * with many questions used to grow the banner past the top of the window,
 * leaving its header (the only collapse affordance) unclickable. These
 * assertions lock the layout contract: a viewport-based height cap, a floor
 * that preserves the pinned header and action row, a scrolling question list,
 * and a single-line header subtitle so that floor stays predictable.
 */

const STYLES_PATH = join(import.meta.dir, '../src/renderer/src/styles.css')
const BANNER_PATH = join(import.meta.dir, '../src/renderer/src/components/AskUserBanner.tsx')
const css = readFileSync(STYLES_PATH, 'utf8')
const banner = readFileSync(BANNER_PATH, 'utf8')

/** Body of the first rule whose selector matches exactly `selector`. */
function ruleBody(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = css.match(new RegExp(`(?:^|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`, 'm'))
  return match?.[1] ?? ''
}

describe('ask-user dock', () => {
  test('dock is height-capped in viewport units so it cannot grow off-screen', () => {
    const dock = ruleBody('.ask-user-banner')
    // All three caps must be present in cascade order: vh fallback first, then
    // svh/dvh for mobile browsers where the URL bar changes the viewport.
    const caps = [...dock.matchAll(/max-height:\s*min\((\d+(?:\.\d+)?)(vh|svh|dvh),/g)].map((m) => m[2])
    expect(caps).toEqual(['vh', 'svh', 'dvh'])
    expect(dock).toMatch(/display:\s*flex/)
    expect(dock).toMatch(/flex-direction:\s*column/)
    expect(dock).toMatch(/flex-shrink:\s*1/)
    expect(dock).toMatch(/overflow:\s*hidden/)
  })

  test('height floor preserves both pinned rows, including WebView touch targets', () => {
    // Header + gap + action row; 104px leaves ~4px headroom on desktop.
    expect(ruleBody('.ask-user-banner')).toMatch(/min-height:\s*104px/)
    // 44px header button + 44px actions + gaps/padding need 126px.
    expect(ruleBody('.is-webview .ask-user-banner')).toMatch(/min-height:\s*128px/)
    // Collapsed only shows the header; the expanded floor would add dead space.
    expect(ruleBody('.ask-user-banner.collapsed')).toMatch(/min-height:\s*60px/)
  })

  test('header subtitle stays on one line so the floor remains accurate', () => {
    const subtitle = ruleBody('.ask-user-header .resume-text > span:last-child')
    expect(subtitle).toMatch(/white-space:\s*nowrap/)
    expect(subtitle).toMatch(/text-overflow:\s*ellipsis/)
    expect(subtitle).toMatch(/overflow:\s*hidden/)
  })

  test('questions scroll internally while the header and actions stay pinned', () => {
    const questions = ruleBody('.ask-user-questions')
    expect(questions).toMatch(/overflow-y:\s*auto/)
    expect(questions).toMatch(/min-height:\s*0/)

    expect(ruleBody('.ask-user-header')).toMatch(/flex-shrink:\s*0/)
    expect(ruleBody('.ask-user-actions')).toMatch(/flex-shrink:\s*0/)
  })

  test('banner binds the pinned header, scrolling body, pinned actions, and collapsed state', () => {
    expect(banner).toContain('resume-banner ask-user-banner')
    expect(banner).toContain("collapsed ? ' collapsed'")
    expect(banner).toContain('className="ask-user-header"')
    expect(banner).toContain('className="ask-user-questions"')
    expect(banner).toContain('className="ask-user-actions"')
  })
})
