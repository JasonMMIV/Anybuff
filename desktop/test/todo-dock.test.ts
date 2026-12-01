import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'

/**
 * CSS-contract test (not a DOM/behavior test). The docked TodoCard sits between
 * the chat scroll view and the composer in a non-scrolling flex column. A long
 * checklist used to grow it past the top of the window, leaving the `To-dos`
 * header (the only collapse affordance) unclickable. These assertions lock the
 * three-part CSS contract that keeps the header reachable: a viewport-based
 * height cap on the dock, a scrolling checklist, and a non-shrinking header.
 */

const STYLES_PATH = join(import.meta.dir, '../src/renderer/src/styles.css')
const css = readFileSync(STYLES_PATH, 'utf8')

/** Body of the first rule whose selector matches exactly `selector`. */
function ruleBody(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = css.match(new RegExp(`(?:^|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`, 'm'))
  return match?.[1] ?? ''
}

describe('docked TodoCard', () => {
  test('dock is height-capped in viewport units so it cannot grow off-screen', () => {
    const dock = ruleBody('.todo-panel-dock')
    // All three caps must be present in cascade order: vh fallback first, then
    // svh/dvh for mobile browsers where the URL bar changes the viewport.
    const caps = [...dock.matchAll(/max-height:\s*min\((\d+(?:\.\d+)?)(vh|svh|dvh),/g)].map((m) => m[2])
    expect(caps).toEqual(['vh', 'svh', 'dvh'])
    expect(dock).toMatch(/display:\s*flex/)
    expect(dock).toMatch(/flex-direction:\s*column/)
    // It may shrink on a cramped window, but never below the header itself.
    expect(dock).toMatch(/min-height:\s*\d+px/)
    expect(dock).toMatch(/flex-shrink:\s*1/)
  })

  test('checklist scrolls internally while the header stays pinned', () => {
    const list = ruleBody('.todo-panel-dock .todo-list')
    expect(list).toMatch(/overflow-y:\s*auto/)
    expect(list).toMatch(/min-height:\s*0/)

    const header = ruleBody('.todo-panel-dock .todo-header')
    expect(header).toMatch(/flex-shrink:\s*0/)
  })

  test('the docked card is a flex column that can host a scrolling list', () => {
    const card = ruleBody('.todo-panel-dock .todo-card')
    expect(card).toMatch(/display:\s*flex/)
    expect(card).toMatch(/flex-direction:\s*column/)
    expect(card).toMatch(/min-height:\s*0/)
    expect(card).toMatch(/overflow:\s*hidden/)
  })

  test('collapsed dock drops its expanded minimum; expanded WebView keeps a touch-sized minimum', () => {
    const collapsed = ruleBody('.todo-panel-dock:has(.todo-card.collapsed)')
    expect(collapsed).toMatch(/min-height:\s*0/)

    const webview = ruleBody('.is-webview .todo-panel-dock')
    expect(webview).toMatch(/min-height:\s*60px/)
  })
})
