import { describe, expect, it } from 'bun:test'

import {
  buildHeadlessArgs,
  renderWithHeadlessBrowser,
  resolveRenderBrowser,
} from '../tools/headless-browser'

describe('resolveRenderBrowser', () => {
  it('honours ANYBUFF_RENDER_CHROME_PATH when the file exists', () => {
    const browser = resolveRenderBrowser({
      ANYBUFF_RENDER_CHROME_PATH: process.execPath,
    })

    expect(browser?.path).toBe(process.execPath)
    expect(browser?.label).toBe('Chrome')
  })

  it('ignores an override pointing at a missing file', () => {
    const browser = resolveRenderBrowser({
      ANYBUFF_RENDER_CHROME_PATH: '/definitely/not/a/browser',
    })

    expect(browser?.path).not.toBe('/definitely/not/a/browser')
  })
})

describe('buildHeadlessArgs', () => {
  it('builds a dump-dom invocation with an isolated profile', () => {
    const args = buildHeadlessArgs({
      url: 'https://example.com/page',
      profileDir: 'C:\\tmp\\anybuff-profile',
      virtualTimeBudgetMs: 8_000,
    })

    expect(args).toContain('--headless=new')
    expect(args).toContain('--dump-dom')
    expect(args).toContain('--virtual-time-budget=8000')
    expect(args).toContain('--user-data-dir=C:\\tmp\\anybuff-profile')
    expect(args.at(-1)).toBe('https://example.com/page')
  })
})

describe('renderWithHeadlessBrowser', () => {
  it('fails fast when no browser is installed', async () => {
    const result = await renderWithHeadlessBrowser({
      url: 'https://example.com',
      browser: null,
    })

    expect('error' in result).toBe(true)
    if (!('error' in result)) return
    expect(result.code).toBe('no-browser')
  })

  it('refuses to start after the run was aborted', async () => {
    const controller = new AbortController()
    controller.abort()

    const result = await renderWithHeadlessBrowser({
      url: 'https://example.com',
      signal: controller.signal,
      browser: { path: process.execPath, label: 'Chrome' },
    })

    expect('error' in result).toBe(true)
    if (!('error' in result)) return
    expect(result.error).toContain('Cancelled')
  })
})
