import { describe, expect, test } from 'bun:test'
import * as fs from 'fs'
import * as path from 'path'
import {
  collectCustomProps,
  parseCssRules,
  pseudoHitExpansion,
  scanStylesheet,
  type InteractiveElement,
} from '../../scripts/scan-touch-targets'

const BTN: InteractiveElement[] = [
  { tag: 'button', classes: ['pill'], ref: 'test.tsx:1' },
]

describe('scan-touch-targets ::after/::before hit expansion', () => {
  test('passes when a 36px positioned mobile button expands by -4px via ::after', () => {
    const css = `
      .is-webview .pill {
        position: relative;
        width: 36px;
        height: 36px;
      }
      .is-webview .pill::after {
        content: '';
        position: absolute;
        inset: -4px;
      }
    `
    const { findings } = scanStylesheet(css, BTN, 'inline')
    expect(findings).toHaveLength(0)
  })

  test('flags the 36px button when ::after is absent', () => {
    const css = `
      .is-webview .pill {
        position: relative;
        width: 36px;
        height: 36px;
      }
    `
    const { findings } = scanStylesheet(css, BTN, 'inline')
    expect(findings).toHaveLength(2)
    expect(findings[0]).toMatchObject({
      target: 'pill',
      floorPx: 36,
      shortfallPx: 8,
    })
  })

  test('flags the 36px button when host lacks a positioning context', () => {
    const css = `
      .is-webview .pill {
        width: 36px;
        height: 36px;
      }
      .is-webview .pill::after {
        content: '';
        position: absolute;
        inset: -4px;
      }
    `
    const { findings } = scanStylesheet(css, BTN, 'inline')
    expect(findings).toHaveLength(2)
    expect(findings.every((f) => f.floorPx === 36 && f.shortfallPx === 8)).toBe(
      true,
    )
  })

  test('ignores ::after when pointer-events: none or inset is positive', () => {
    const pointerNone = `
      .is-webview .pill { position: relative; width: 36px; height: 36px; }
      .is-webview .pill::after { content: ''; position: absolute; inset: -4px; pointer-events: none; }
    `
    expect(scanStylesheet(pointerNone, BTN, 'inline').findings).toHaveLength(2)

    const positiveInset = `
      .is-webview .pill { position: relative; width: 36px; height: 36px; }
      .is-webview .pill::after { content: ''; position: absolute; inset: 4px; }
    `
    expect(scanStylesheet(positiveInset, BTN, 'inline').findings).toHaveLength(2)
  })

  test('computes asymmetric inset shorthands and explicit side overrides', () => {
    const cssTwoVal = `
      .is-webview .pill { position: relative; width: 44px; height: 34px; }
      .is-webview .pill::after { content: ''; position: absolute; inset: -5px 0; }
    `
    const rules2 = parseCssRules(cssTwoVal)
    const props2 = collectCustomProps(rules2)
    const relevant2 = rules2.filter((r) => !r.selector.includes('::after'))
    expect(
      pseudoHitExpansion(rules2, new Set(['pill']), relevant2, props2, 'h'),
    ).toBe(10)
    expect(
      pseudoHitExpansion(rules2, new Set(['pill']), relevant2, props2, 'w'),
    ).toBe(0)
    expect(scanStylesheet(cssTwoVal, BTN, 'inline').findings).toHaveLength(0)

    const cssFourValOverride = `
      .is-webview .pill { position: relative; width: 40px; height: 34px; }
      .is-webview .pill::before {
        content: '';
        position: absolute;
        inset: -6px -2px -2px -2px;
        bottom: -4px;
      }
    `
    const rules4 = parseCssRules(cssFourValOverride)
    const props4 = collectCustomProps(rules4)
    const relevant4 = rules4.filter((r) => !r.selector.includes('::before'))
    expect(
      pseudoHitExpansion(rules4, new Set(['pill']), relevant4, props4, 'h'),
    ).toBe(10)
    expect(
      pseudoHitExpansion(rules4, new Set(['pill']), relevant4, props4, 'w'),
    ).toBe(4)
    expect(
      scanStylesheet(cssFourValOverride, BTN, 'inline').findings,
    ).toHaveLength(0)
  })

  test('audits real styles.css with 0 mobile-scoped findings and passes compact WebView controls', () => {
    const cssPath = path.resolve(
      import.meta.dir,
      '..',
      'src',
      'renderer',
      'src',
      'styles.css',
    )
    const cssText = fs.readFileSync(cssPath, 'utf8')
    const { meta, findings } = scanStylesheet(cssText)
    expect(meta.byScope.mobile).toBe(0)

    const flaggedTargets = new Set(findings.map((f) => f.target))
    for (const compactTarget of [
      'attach-btn',
      'token-ring-wrap',
      'send-btn',
      'panel-toggle',
      'project-name-btn',
      'topbar-select-folder-btn',
      'topbar-set-key-btn',
      'sidebar-close-btn',
      'sidebar-settings-btn',
    ]) {
      for (const flagged of flaggedTargets) {
        expect(flagged.split('.')).not.toContain(compactTarget)
      }
    }
  })
})
