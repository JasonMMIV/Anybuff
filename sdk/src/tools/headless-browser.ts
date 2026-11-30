/**
 * Local headless-browser rendering for `read_url` (ADR-39).
 *
 * Client-side rendered pages (SPAs) return an empty shell to a plain HTTP
 * fetch: the server HTML has the component tree, not the content. When the
 * first extraction looks like such a shell we re-fetch it through a locally
 * installed Chromium (`--headless=new --dump-dom`), which runs the page's
 * JavaScript and prints the resulting DOM. Only the rendered DOM is returned
 * — nothing is written anywhere except a throwaway profile directory that is
 * deleted before the promise settles.
 *
 * Chrome is preferred over Edge/Chromium because it is the browser the rest
 * of the app already expects, but either works for `--dump-dom`.
 */

import { spawn, type ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { platform } from 'node:process'

import { getScrubbedSystemProcessEnv } from '../impl/env-sanitize'

const DEFAULT_TIMEOUT_MS = 20_000
const DEFAULT_VIRTUAL_TIME_BUDGET_MS = 8_000
const DEFAULT_MAX_BYTES = 8_000_000

/** How much of Chrome's stderr is worth echoing back in an error message. */
const MAX_STDERR_CHARS = 2_000

export type RenderBrowser = {
  path: string
  label: 'Chrome' | 'Edge' | 'Chromium'
}

export type HeadlessRenderResult =
  | { html: string; truncated: boolean }
  | { error: string; code?: 'no-browser' | 'timeout' | 'failed' | 'empty' }

type BrowserCandidate = RenderBrowser

function windowsCandidates(env: NodeJS.ProcessEnv): BrowserCandidate[] {
  const programFiles = env.PROGRAMFILES ?? 'C:\\Program Files'
  const programFilesX86 = env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)'
  const localAppData = env.LOCALAPPDATA ?? ''
  return [
    {
      path: `${programFiles}\\Google\\Chrome\\Application\\chrome.exe`,
      label: 'Chrome',
    },
    {
      path: `${programFilesX86}\\Google\\Chrome\\Application\\chrome.exe`,
      label: 'Chrome',
    },
    ...(localAppData
      ? [
          {
            path: `${localAppData}\\Google\\Chrome\\Application\\chrome.exe`,
            label: 'Chrome' as const,
          },
        ]
      : []),
    {
      path: `${programFiles}\\Microsoft\\Edge\\Application\\msedge.exe`,
      label: 'Edge',
    },
    {
      path: `${programFilesX86}\\Microsoft\\Edge\\Application\\msedge.exe`,
      label: 'Edge',
    },
    ...(localAppData
      ? [
          {
            path: `${localAppData}\\Microsoft\\Edge\\Application\\msedge.exe`,
            label: 'Edge' as const,
          },
        ]
      : []),
  ]
}

/**
 * Delete the throwaway profile. Chrome's children can hold handles for a
 * moment after the parent exits (Windows: EBUSY), so retry briefly instead of
 * leaking a temp directory per render.
 */
async function removeProfileDir(dir: string): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await fs.promises.rm(dir, { recursive: true, force: true })
      return
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 150 * (attempt + 1)))
    }
  }
}

const BROWSER_CANDIDATES: Record<string, BrowserCandidate[]> = {
  darwin: [
    {
      path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      label: 'Chrome',
    },
    {
      path: '/Applications/Chromium.app/Contents/MacOS/Chromium',
      label: 'Chromium',
    },
    {
      path: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      label: 'Edge',
    },
  ],
  linux: [
    { path: '/usr/bin/google-chrome', label: 'Chrome' },
    { path: '/usr/bin/google-chrome-stable', label: 'Chrome' },
    { path: '/usr/bin/chromium', label: 'Chromium' },
    { path: '/usr/bin/chromium-browser', label: 'Chromium' },
    { path: '/snap/bin/chromium', label: 'Chromium' },
    { path: '/usr/bin/microsoft-edge', label: 'Edge' },
  ],
}

/**
 * Locate a browser that supports `--headless=new --dump-dom`.
 *
 * `ANYBUFF_RENDER_CHROME_PATH` overrides the search (useful for portable
 * Chromium installs and for the test suite). Returns null on Android and any
 * other host without a Chromium-family browser.
 */
export function resolveRenderBrowser(
  env: NodeJS.ProcessEnv = process.env,
): RenderBrowser | null {
  const override = env.ANYBUFF_RENDER_CHROME_PATH?.trim()
  if (override && fs.existsSync(override)) {
    return { path: override, label: 'Chrome' }
  }

  const candidates =
    platform === 'win32'
      ? windowsCandidates(env)
      : (BROWSER_CANDIDATES[platform] ?? [])
  for (const candidate of candidates) {
    if (candidate.path && fs.existsSync(candidate.path)) return candidate
  }
  return null
}

/**
 * Flags shared by every rendering call. `--virtual-time-budget` gives the
 * page's timers/network a budget after load, which is what makes
 * `--dump-dom` wait for client-side rendering instead of printing the shell.
 */
export function buildHeadlessArgs({
  url,
  profileDir,
  virtualTimeBudgetMs,
}: {
  url: string
  profileDir: string
  virtualTimeBudgetMs: number
}): string[] {
  return [
    '--headless=new',
    '--dump-dom',
    `--virtual-time-budget=${virtualTimeBudgetMs}`,
    '--disable-gpu',
    '--hide-scrollbars',
    '--mute-audio',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-default-apps',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--metrics-recording-only',
    '--window-size=1280,2000',
    `--user-data-dir=${profileDir}`,
    url,
  ]
}

/**
 * Render `url` in a local headless browser and return the post-JavaScript
 * DOM. The child process gets the ADR-12 scrubbed environment so a rendered
 * page cannot read provider API keys through the browser's environment.
 */
export async function renderWithHeadlessBrowser({
  url,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  virtualTimeBudgetMs = DEFAULT_VIRTUAL_TIME_BUDGET_MS,
  maxBytes = DEFAULT_MAX_BYTES,
  signal,
  browser,
}: {
  url: string
  timeoutMs?: number
  virtualTimeBudgetMs?: number
  maxBytes?: number
  signal?: AbortSignal
  /** Injectable for tests; `undefined` means "resolve the local browser". */
  browser?: RenderBrowser | null
}): Promise<HeadlessRenderResult> {
  const resolved = browser === undefined ? resolveRenderBrowser() : browser
  if (!resolved) {
    return {
      error:
        'No local Chrome, Edge, or Chromium installation was found for rendering.',
      code: 'no-browser',
    }
  }
  if (signal?.aborted) {
    return {
      error: 'Cancelled: the run was aborted by the user.',
      code: 'failed',
    }
  }

  const profileDir = path.join(
    os.tmpdir(),
    `anybuff-render-${crypto.randomUUID()}`,
  )
  try {
    return await new Promise<HeadlessRenderResult>((resolve) => {
      const chunks: Buffer[] = []
      let received = 0
      let truncated = false
      let stderr = ''
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      let child: ChildProcess | undefined
      let killed = false

      function finish(result: HeadlessRenderResult): void {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        resolve(result)
      }

      function kill(): void {
        if (killed || !child) return
        killed = true
        if (platform === 'win32' && child.pid) {
          // A plain kill leaves Chrome's renderer/GPU children behind, which
          // keeps the temp profile locked; remove the whole process tree.
          try {
            spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
              stdio: 'ignore',
              windowsHide: true,
            }).unref()
            return
          } catch {
            // fall through to the direct kill
          }
        }
        child.kill('SIGKILL')
      }

      function onAbort(): void {
        kill()
        finish({
          error: 'Cancelled: the run was aborted by the user.',
          code: 'failed',
        })
      }

      // Register before spawning so an abort in the spawn window still kills
      // the browser instead of leaving it running headless.
      signal?.addEventListener('abort', onAbort, { once: true })

      try {
        child = spawn(
          resolved.path,
          buildHeadlessArgs({ url, profileDir, virtualTimeBudgetMs }),
          {
            env: getScrubbedSystemProcessEnv(),
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
          },
        )
      } catch (error) {
        finish({
          error: `Failed to start the headless browser: ${
            error instanceof Error ? error.message : String(error)
          }`,
          code: 'failed',
        })
        return
      }

      timer = setTimeout(() => {
        kill()
        finish({
          error: `Headless rendering timed out after ${timeoutMs} ms`,
          code: 'timeout',
        })
      }, timeoutMs)

      child.stdout?.on('data', (chunk: Buffer) => {
        if (settled) return
        const remaining = maxBytes - received
        if (remaining <= 0) {
          truncated = true
          kill()
          return
        }
        received += chunk.byteLength
        if (chunk.byteLength > remaining) {
          truncated = true
          chunks.push(chunk.subarray(0, remaining))
          kill()
          return
        }
        chunks.push(chunk)
      })

      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderr.length < MAX_STDERR_CHARS) stderr += chunk.toString('utf8')
      })

      child.on('error', (error) => {
        finish({
          error: `Failed to start the headless browser: ${error.message}`,
          code: 'failed',
        })
      })

      child.on('close', (exitCode) => {
        if (settled) return
        const html = Buffer.concat(chunks).toString('utf8').trim()
        if (!html) {
          const detail = stderr.trim()
            ? `: ${stderr.trim().split('\n').slice(-3).join(' ')}`
            : ''
          finish({
            error: `The headless browser returned no HTML (exit code ${
              exitCode ?? 'unknown'
            })${detail}`,
            code: 'empty',
          })
          return
        }
        finish({ html, truncated })
      })
    })
  } finally {
    await removeProfileDir(profileDir)
  }
}
