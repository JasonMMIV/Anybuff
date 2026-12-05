import './env-shim'
import { app, BrowserWindow, dialog, ipcMain, nativeTheme, net, Notification, screen, shell } from 'electron'
import { existsSync, readFileSync, writeFileSync } from 'fs'
import { basename, join } from 'path'
import { checkNow, initAutoUpdater, registerUpdaterIpc } from './updater'
import { bindHostToWindow, registerHostIpc } from './host-bridge'
import { isRunning } from '@codebuff/host-core'
import { abortAllRuns } from '@codebuff/host-core'

// Handle global uncaught errors gracefully to prevent silent crashes
process.on('uncaughtException', (error) => {
  console.error('[Main process] Uncaught exception:', error)
})

process.on('unhandledRejection', (reason) => {
  console.error('[Main process] Unhandled rejection:', reason)
})

// Packaged builds carry ripgrep via extraResources (<install>/resources/bin/rg.exe);
// point the SDK at it before any tool runs (executables cannot be spawned from inside
// app.asar). Dev mode resolves sdk/dist/vendor relative paths and needs no override.
if (app.isPackaged) {
  process.env.CODEBUFF_RG_PATH = join(process.resourcesPath, 'bin', 'rg.exe')
}

if (process.platform === 'win32') {
  app.setAppUserModelId('com.AnyBuff.desktop')
}

// Smoke-test hook (scripts/smoke-packaged.mjs): point the test instance at a
// throwaway userData dir so it never contends for the real single-instance
// lock or touches the user's session data while the real app is running.
if (process.env.ANYBUFF_SMOKE_USER_DATA) {
  app.setPath('userData', process.env.ANYBUFF_SMOKE_USER_DATA)
}

// Single instance lock to prevent duplicate concurrent processes
const gotSingleInstanceLock = app.requestSingleInstanceLock()
if (!gotSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const windows = BrowserWindow.getAllWindows()
    if (windows.length > 0) {
      const win = windows[0]
      if (win.isMinimized()) win.restore()
      win.focus()
    }
  })
}

function windowStateFile(): string {
  return join(app.getPath('userData'), 'window-state.json')
}

function loadWindowState(): { x?: number; y?: number; width: number; height: number; maximized?: boolean } {
  const fallback = { width: 1280, height: 820 }
  try {
    const raw = readFileSync(windowStateFile(), 'utf-8')
    const parsed = JSON.parse(raw) as { x?: number; y?: number; width?: number; height?: number; maximized?: boolean }
    if (typeof parsed.width !== 'number' || typeof parsed.height !== 'number') return fallback

    const displays = screen.getAllDisplays()
    let maxWorkAreaWidth = 1280
    let maxWorkAreaHeight = 820
    for (const d of displays) {
      if (d.workArea.width > maxWorkAreaWidth) maxWorkAreaWidth = d.workArea.width
      if (d.workArea.height > maxWorkAreaHeight) maxWorkAreaHeight = d.workArea.height
    }

    const clampedWidth = Math.max(960, Math.min(parsed.width, maxWorkAreaWidth))
    const clampedHeight = Math.max(640, Math.min(parsed.height, maxWorkAreaHeight))

    // Guard against the window being saved off-screen (e.g. monitor unplugged or resized)
    const visible = displays.some((d) => {
      const b = d.workArea
      return (
        typeof parsed.x === 'number' &&
        typeof parsed.y === 'number' &&
        parsed.x >= b.x - 100 &&
        parsed.x < b.x + b.width - 100 &&
        parsed.y >= b.y &&
        parsed.y < b.y + b.height - 100
      )
    })
    return {
      x: visible ? parsed.x : undefined,
      y: visible ? parsed.y : undefined,
      width: clampedWidth,
      height: clampedHeight,
      maximized: parsed.maximized,
    }
  } catch {
    return fallback
  }
}

function saveWindowState(win: BrowserWindow): void {
  try {
    const bounds = win.getNormalBounds()
    const state = {
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      maximized: win.isMaximized(),
    }
    writeFileSync(windowStateFile(), JSON.stringify(state))
  } catch {
    // ignore state save failures
  }
}

function getAppIconPath(): string | undefined {
  const isWin = process.platform === 'win32'
  const candidates = [
    ...(isWin
      ? [
          join(__dirname, '../../resources/icon.ico'),
          join(__dirname, '../../icon.ico'),
          join(app.getAppPath(), 'resources/icon.ico'),
          join(app.getAppPath(), 'icon.ico'),
          join(process.cwd(), 'resources/icon.ico'),
          join(process.cwd(), 'icon.ico'),
        ]
      : []),
    join(__dirname, '../../resources/icon.png'),
    join(__dirname, '../../icon.png'),
    join(app.getAppPath(), 'resources/icon.png'),
    join(app.getAppPath(), 'icon.png'),
    join(process.cwd(), 'resources/icon.png'),
    join(process.cwd(), 'icon.png'),
    join(__dirname, '../renderer/icon.png'),
  ]
  for (const p of candidates) {
    if (existsSync(p)) return p
  }
  return undefined
}

/** Module-level window ref for subsystems that push events to the renderer (updater). */
let activeWindow: BrowserWindow | null = null

function createWindow(): void {
  const saved = loadWindowState()
  const iconPath = getAppIconPath()
  const win = new BrowserWindow({
    x: saved.x,
    y: saved.y,
    width: saved.width,
    height: saved.height,
    minWidth: 960,
    minHeight: 640,
    frame: false,
    title: 'AnyBuff Desktop',
    icon: iconPath,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0b0d12' : '#f6f7f9',
    webPreferences: {
      preload: join(__dirname, '../preload/index.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  })

  if (saved.maximized) win.maximize()
  win.on('resize', () => saveWindowState(win))
  win.on('move', () => saveWindowState(win))
  win.on('maximize', () => {
    saveWindowState(win)
    win.webContents.send('AnyBuff:windowMaximizeChange', true)
  })
  win.on('unmaximize', () => {
    saveWindowState(win)
    win.webContents.send('AnyBuff:windowMaximizeChange', false)
  })
  win.on('close', () => {
    if (isRunning()) {
      abortAllRuns()
    }
    saveWindowState(win)
  })

  // Open external links securely in the system default browser
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https:') || url.startsWith('http:')) {
      void import('electron').then(({ shell }) => shell.openExternal(url))
    }
    return { action: 'deny' }
  })

  bindHostToWindow(win)
  activeWindow = win
  win.on('closed', () => {
    if (activeWindow === win) activeWindow = null
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

/* ─── Shell-only IPC (window, dialogs, theme, app version, updater) ─────── */
// All business channels (projects/tasks/settings/MCP/agents/files/runs) are
// registered by registerHostIpc() against @codebuff/host-core (ADR-21).

const MAX_IMAGE_BYTES = 64 * 1024 * 1024

const IMAGE_EXT_BY_MIME: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/avif': '.avif',
  'image/svg+xml': '.svg',
  'image/bmp': '.bmp',
  'image/x-icon': '.ico',
  'image/vnd.microsoft.icon': '.ico',
  'image/tiff': '.tiff',
  'image/heic': '.heic',
  'image/heif': '.heif'
}

const IMAGE_FILE_EXTENSION_RE = /\.(png|jpe?g|gif|webp|avif|svg|bmp|ico|tiff?|heic|heif)$/i

function safeImageFileName(raw: string, extension: string | null): string {
  const cleaned =
    raw.replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim() || 'image'
  if (IMAGE_FILE_EXTENSION_RE.test(cleaned)) return cleaned.slice(0, 120)
  return `${cleaned.slice(0, 116)}${extension ?? '.png'}`
}

/** Magic-byte fallback for hosts that omit Content-Type (or lie about it). */
function sniffImageExtension(bytes: Buffer): string | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return '.png'
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return '.jpg'
  if (bytes.length >= 6 && bytes.subarray(0, 3).toString('ascii') === 'GIF') return '.gif'
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return '.webp'
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return '.bmp'
  if (bytes.length >= 4 && bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00) {
    return '.ico'
  }
  const head = bytes.subarray(0, 512).toString('utf8').trimStart().toLowerCase()
  if (head.startsWith('<?xml') || head.startsWith('<svg')) return '.svg'
  return null
}

/** Resolve a markdown image source to bytes. Only http(s)/data are accepted —
 *  model-authored markup must never make the main process read arbitrary
 *  local paths. */
async function readImageSource(source: string): Promise<{ bytes: Buffer; contentType: string | null }> {
  if (/^data:/i.test(source)) {
    const comma = source.indexOf(',')
    if (comma === -1) throw new Error('Invalid data URL.')
    const meta = source.slice(5, comma)
    const contentType = meta.split(';')[0] || null
    const encoded = source.slice(comma + 1)
    const bytes = /;base64/i.test(meta)
      ? Buffer.from(encoded, 'base64')
      : Buffer.from(decodeURIComponent(encoded), 'utf8')
    if (bytes.length === 0) throw new Error('The image is empty.')
    if (bytes.length > MAX_IMAGE_BYTES) {
      throw new Error('The image is too large to download (64 MB limit).')
    }
    return { bytes, contentType }
  }

  let parsed: URL
  try {
    parsed = new URL(source)
  } catch {
    throw new Error('Unsupported image URL.')
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Only http(s) or data image URLs can be downloaded.')
  }
  const response = await net.fetch(parsed.toString(), { redirect: 'follow' })
  if (!response.ok) throw new Error(`Image download failed (HTTP ${response.status}).`)
  const declared = Number(response.headers.get('content-length') ?? 0)
  if (declared > MAX_IMAGE_BYTES) {
    throw new Error('The image is too large to download (64 MB limit).')
  }
  const bytes = Buffer.from(await response.arrayBuffer())
  if (bytes.length === 0) throw new Error('The image is empty.')
  if (bytes.length > MAX_IMAGE_BYTES) {
    throw new Error('The image is too large to download (64 MB limit).')
  }
  return { bytes, contentType: response.headers.get('content-type') }
}

function registerShellIpc(): void {
  /* ─── Window Controls (frameless title bar) ─────── */
  ipcMain.on('AnyBuff:windowMinimize', () => {
    BrowserWindow.getFocusedWindow()?.minimize()
  })
  ipcMain.on('AnyBuff:windowMaximize', () => {
    const win = BrowserWindow.getFocusedWindow()
    if (win) win.isMaximized() ? win.unmaximize() : win.maximize()
  })
  ipcMain.on('AnyBuff:windowClose', () => {
    BrowserWindow.getFocusedWindow()?.close()
  })
  ipcMain.handle('AnyBuff:windowIsMaximized', () => {
    return BrowserWindow.getFocusedWindow()?.isMaximized() ?? false
  })
  ipcMain.on('AnyBuff:windowReload', () => {
    BrowserWindow.getFocusedWindow()?.webContents.reload()
  })
  ipcMain.on('AnyBuff:windowForceReload', () => {
    BrowserWindow.getFocusedWindow()?.webContents.reloadIgnoringCache()
  })
  ipcMain.on('AnyBuff:windowToggleFullScreen', () => {
    const win = BrowserWindow.getFocusedWindow()
    if (win) win.setFullScreen(!win.isFullScreen())
  })

  ipcMain.handle('AnyBuff:selectFolder', async () => {
    const result = await dialog.showOpenDialog({
      title: 'Select the project folder to edit',
      properties: ['openDirectory', 'createDirectory'],
    })
    if (result.canceled || result.filePaths.length === 0) return null
    const folder = result.filePaths[0]
    // Persist the chosen cwd + project through the host (business logic).
    // touchProject mirrors the pre-extraction behavior: opening an existing
    // project re-promotes it to the front of the sidebar's recent list.
    const { saveCwd, touchProject } = await import('@codebuff/host-core')
    saveCwd(folder)
    touchProject(folder)
    return folder
  })

  ipcMain.handle('AnyBuff:selectFiles', async () => {
    const result = await dialog.showOpenDialog({
      title: 'Attach files',
      properties: ['openFile', 'multiSelections'],
    })
    if (result.canceled) return []
    return result.filePaths
  })

  // #8 對話匯出 — the renderer serializes the conversation into Markdown; the
  // shell owns the native save dialog + file write (dialog is Electron-only,
  // ADR-21: window/dialog handlers stay out of host-core).
  ipcMain.handle(
    'AnyBuff:exportConversationFile',
    async (_e, payload: { content?: string; defaultName?: string; startDir?: string | null }) => {
      const content = typeof payload?.content === 'string' ? payload.content : ''
      if (!content.trim()) return { ok: false, error: 'Nothing to export — the conversation is empty.' }
      const defaultName =
        typeof payload?.defaultName === 'string' && payload.defaultName.trim()
          ? payload.defaultName
          : 'conversation.md'
      // Default to the conversation's project folder when it still exists.
      const startDir =
        typeof payload?.startDir === 'string' && payload.startDir && existsSync(payload.startDir)
          ? payload.startDir
          : app.getPath('documents')
      const result = await dialog.showSaveDialog({
        title: 'Export conversation',
        defaultPath: join(startDir, defaultName),
        filters: [
          { name: 'Markdown', extensions: ['md'] },
          { name: 'Plain text', extensions: ['txt'] },
        ],
      })
      if (result.canceled || !result.filePath) return { ok: false, canceled: true }
      try {
        writeFileSync(result.filePath, content, 'utf8')
        return { ok: true, path: result.filePath }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }
  )

  // Gap #14 檔案選單（floating preview + file actions）— the Electron shell
  // owns Explorer reveal / open-with-default-app / save-a-copy; Android gets
  // the same three actions through its native bridge (host-ws.ts).
  ipcMain.handle('AnyBuff:revealFile', (_e, path: string) => {
    if (typeof path !== 'string' || !path || !existsSync(path)) {
      return { ok: false, error: 'File does not exist' }
    }
    shell.showItemInFolder(path)
    return { ok: true }
  })

  ipcMain.handle('AnyBuff:openPathExternal', async (_e, path: string) => {
    if (typeof path !== 'string' || !path || !existsSync(path)) {
      return { ok: false, error: 'File does not exist' }
    }
    const err = await shell.openPath(path)
    if (err) return { ok: false, error: err }
    return { ok: true }
  })

  ipcMain.handle('AnyBuff:saveFileCopy', async (_e, payload: { path?: string; defaultName?: string }) => {
    const src = typeof payload?.path === 'string' ? payload.path : ''
    if (!src || !existsSync(src)) return { ok: false, error: 'Source file does not exist' }
    const name =
      typeof payload?.defaultName === 'string' && payload.defaultName.trim() ? payload.defaultName : basename(src)
    const result = await dialog.showSaveDialog({
      title: 'Save a copy',
      defaultPath: join(app.getPath('downloads'), name),
    })
    if (result.canceled || !result.filePath) return { ok: false, canceled: true }
    try {
      writeFileSync(result.filePath, readFileSync(src))
      return { ok: true, path: result.filePath }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  // Markdown image download: fetch in the main process (no renderer CORS /
  // CSP fetch), then hand the bytes to the native save dialog. Remote images
  // are content-type/extension corrected; data: URLs are decoded locally.
  ipcMain.handle('AnyBuff:downloadImage', async (_e, payload: { url?: string; defaultName?: string }) => {
    const source = typeof payload?.url === 'string' ? payload.url : ''
    if (!source) return { ok: false, error: 'No image to save.' }

    let bytes: Buffer
    let contentType: string | null = null
    try {
      ;({ bytes, contentType } = await readImageSource(source))
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }

    const fallbackName = (() => {
      if (/^data:/i.test(source)) return ''
      try {
        return decodeURIComponent(new URL(source).pathname.split('/').filter(Boolean).pop() ?? '')
      } catch {
        return ''
      }
    })()
    const mime = contentType?.split(';')[0]?.trim().toLowerCase() ?? ''
    const extension = IMAGE_EXT_BY_MIME[mime] ?? sniffImageExtension(bytes)
    const requested =
      typeof payload?.defaultName === 'string' && payload.defaultName.trim()
        ? payload.defaultName
        : fallbackName || 'image'
    const name = safeImageFileName(requested, extension)

    const result = await dialog.showSaveDialog({
      title: 'Save image',
      defaultPath: join(app.getPath('downloads'), name),
      filters: [
        {
          name: 'Image',
          extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg', 'bmp', 'ico', 'tif', 'tiff', 'heic', 'heif']
        }
      ]
    })
    if (result.canceled || !result.filePath) return { ok: false, canceled: true }
    try {
      writeFileSync(result.filePath, bytes)
      return { ok: true, path: result.filePath }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.on('AnyBuff:setTheme', (_e, theme: 'dark' | 'light' | 'system') => {
    // 'system' keeps the native title bar (and the renderer's
    // prefers-color-scheme) tracking the OS setting live — pinning it to a
    // resolved 'dark'/'light' froze Follow System on Windows.
    nativeTheme.themeSource = theme === 'system' ? 'system' : theme
  })

  ipcMain.handle('AnyBuff:getAppVersion', () => {
    return { version: app.getVersion() }
  })

  /* Background-run completion toast. The renderer asks unconditionally; the
   * shell suppresses it while focused so the in-app chime is the only cue. */
  ipcMain.handle(
    'AnyBuff:showNotification',
    (_e, payload: { title?: string; body?: string; taskId?: string } | undefined) => {
      const win = activeWindow
      if (!win || win.isDestroyed() || win.isFocused()) return { shown: false, reason: 'focused' }
      if (!Notification.isSupported()) return { shown: false, reason: 'unsupported' }
      const notification = new Notification({
        title: payload?.title?.trim() || 'AnyBuff',
        body: payload?.body?.trim() || 'A background task finished.',
        silent: true
      })
      notification.on('click', () => {
        if (win.isDestroyed()) return
        if (win.isMinimized()) win.restore()
        win.show()
        win.focus()
      })
      notification.show()
      return { shown: true }
    }
  )

  ipcMain.handle('AnyBuff:checkForUpdates', async () => {
    // Single entry point: packaged installs go through electron-updater,
    // dev/unpackaged runs fall back to the plain GitHub API version check
    // (both live in ./updater so the logic cannot drift apart).
    return checkNow()
  })
}

app.whenReady().then(() => {
  if (process.platform === 'win32') {
    app.setAppUserModelId('com.AnyBuff.desktop')
  }
  registerHostIpc()
  registerShellIpc()
  createWindow()
  registerUpdaterIpc()
  initAutoUpdater(() => activeWindow)

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('before-quit', () => {
  if (isRunning()) {
    abortAllRuns()
  }
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
