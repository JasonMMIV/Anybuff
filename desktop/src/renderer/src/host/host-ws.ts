/**
 * WS-backed AnyBuff host (M-A3) — lets the same renderer UI run against a
 * headless @codebuff/host-core over a WebSocket when the Electron preload is
 * absent (browser preview, and Phase-B Android WebView).
 *
 * The renderer only ever talks to `window.AnyBuff`; this module produces an
 * object with the same shape as the Electron preload API (AnyBuffApi). Methods
 * that map onto host-core business channels use the WS request envelope
 * ({ id, channel, args } → { id, ok, result | error }); the onEvent/updater
 * subscriptions consume pushed event frames. Electron-only shell methods
 * (window controls, zoom, file dialogs, updater) degrade to safe no-ops or
 * nulls — the Android shell supplies its own equivalents later (Phase B).
 */

import type { AnyBuffApi } from '../../../preload'

const shellNoOps = (): void => {}

/**
 * Result shape of the desktop updater's check (AnyBuff:checkForUpdates /
 * updateCheck IPC). Kept structurally compatible with the Electron type so the
 * Settings About tab renders identically over WS.
 */
export interface UpdateCheckResult {
  ok: boolean
  updateAvailable: boolean
  currentVersion: string
  latestVersion: string
  url?: string
  error?: string
  /** WS shim only: the webview shell cannot download updates itself —
   *  "update available" must surface the release page, not a download UI.
   *  Electron IPC results never set this, so the About tab keeps its
   *  electron-updater flow there. */
  updateDownloadSupported?: boolean
}

export interface UpdateUiEvent {
  type:
    | 'checking-for-update'
    | 'update-available'
    | 'update-not-available'
    | 'download-progress'
    | 'update-downloaded'
    | 'update-error'
  version?: string
  percent?: number
  message?: string
}

/**
 * Optional native bridge injected by the shell (Phase-B Android WebView).
 * WebView JS cannot open SAF pickers or launch external browsers by itself, so
 * the shell registers a message-channel proxy here; when absent the methods
 * degrade to the browser-safe fallbacks below.
 */
export interface AnyBuffNativeBridge {
  /** Open the system folder/file picker; resolve the sandbox paths. */
  pickFolder?(): Promise<string | null>
  pickFiles?(): Promise<string[]>
  /** Open an external URL in the system browser (Android: ACTION_VIEW). */
  openExternal?(url: string): void
  /** Android-only app version (from BuildConfig). */
  getVersion?(): Promise<string>
  /** Android-only: stop + restart the local engine host (WS dead recovery). */
  restartEngine?(): void
  /** Android-only: tail of the on-device engine diagnostics log. */
  readEngineLog?: () => Promise<string>
  /** Android-only: append a renderer lifecycle event to the engine log. */
  logEvent?: (kind: string, detail: string) => void
  /** Android-only: pull a SAF folder staged while the page was (re)loading. */
  takeStagedFolder?(): Promise<string | null>
  /** §4.6 direct-bind trial: mirror of the All-Files-Access gate + the
   *  in-place pause preference. */
  storageStatus?(): Promise<{ ok: boolean; afaGranted: boolean; directPaused?: boolean }>
  /** §4.6 direct-bind trial: open the system AFA settings screen. */
  openStorageSettings?(): Promise<{ ok: boolean; error?: string }>
  /** §4.6: pause/resume in-place access — the in-app off switch (the
   *  platform forbids apps from revoking their own All-Files-Access). A live
   *  engine restarts to drop/re-add the mounts; the registry is kept. */
  setDirectPaused?(paused: boolean): Promise<{ ok: boolean }>
  /** §4.6: the registered in-place projects (management list). `exists:
   *  false` marks a folder that vanished or is no longer reachable. */
  listDirectBinds?(): Promise<{
    ok: boolean
    binds: Array<{ name: string; rawPath: string; exists: boolean }>
  }>
  /** §4.6: drop one in-place project registration (applies immediately). */
  removeDirectBind?(name: string): Promise<{ ok: boolean; removed: boolean }>
  /** §4.6: drop every in-place registration (the pause flag is kept). */
  clearDirectBinds?(): Promise<{ ok: boolean; removed: number }>
  /** Android-only (gap #14): open a sandbox file with an external app
   *  (FileProvider + ACTION_VIEW chooser); error when no handler exists. */
  openExternalFile?(guestPath: string): Promise<{ ok: boolean; error?: string }>
  /** Android-only (gap #14): copy a sandbox file into the device's public
   *  Downloads/AnyBuff folder (MediaStore — no storage permission needed). */
  downloadFile?(guestPath: string): Promise<{ ok: boolean; error?: string }>
  /** Android-only: save a markdown image (http(s) URL or data: URL) into
   *  Downloads/AnyBuff. Remote bytes are fetched natively so WebView CORS
   *  never applies; resolves {ok, canceled?, path?, error?}. */
  downloadImage?(
    url: string,
    defaultName?: string
  ): Promise<{ ok: boolean; canceled?: boolean; path?: string; error?: string }>
  /** Android-only: hand the FULL engine diagnostics log to the Android share
   *  sheet as a .txt file (FileProvider + ACTION_SEND) — the dependable export
   *  path for bug reports; the WebView clipboard is unreliable on many OEM
   *  WebViews. Resolves {ok, error?}; never rejects. */
  shareEngineLog?: () => Promise<{ ok: boolean; error?: string }>
  /** Android-only (#8 conversation export): write the renderer's Markdown to
   *  cache and hand it to the share sheet (Files/Drive/mail) — the WebView has
   *  no native save dialog. Resolves {ok, path?, error?}; never rejects. */
  exportConversation?: (
    content: string,
    fileName: string
  ) => Promise<{ ok: boolean; path?: string | null; error?: string }>
  /** Android-only: persist a provider/search key into the device keychain
   *  (Keystore) — the durable store behind the host's memory-only
   *  keyPersistence seam (plan §2.2 / §4.0 deviation 3). Resolves false on a
   *  Keystore failure; never rejects. */
  saveKey?(providerId: string, apiKey: string): Promise<boolean>
  /** Android-only: remove a key from the device keychain. */
  deleteKey?(providerId: string): Promise<boolean>
  /** Android-only (M-C3 keep-screen-on): report whether an agent run is
   *  in flight. The shell holds FLAG_KEEP_SCREEN_ON on the activity window
   *  for the duration of the run only — never a service wakelock, and the
   *  user locking the screen always wins (the flag lives on the window,
   *  so backgrounding/locking releases it with no extra signal). */
  setRunActive?(active: boolean): void
}

export interface WsHostOptions {
  /** WS URL with token, e.g. ws://127.0.0.1:8765?token=abc */
  url: string
  /**
   * Per-request INACTIVITY window in ms (round 12): any frame on the socket
   * re-arms it, so long-running channels (runPrompt replies only arrive when
   * the whole run finishes) no longer time out mid-run while their events
   * stream. Floored at 60s (2× the server's 30s heartbeat) so a single missed
   * keepalive cannot race the timer; every request is additionally bounded by
   * a 30min absolute cap. Default 30s (→ 60s effective).
   */
  timeoutMs?: number
  /** Installed app version reported by getAppVersion (default '0.0.0-ws'). */
  appVersion?: string
  /** Optional native bridge (Android shell / Electron preload absent). */
  native?: AnyBuffNativeBridge
  /** GitHub repo for the update check, e.g. 'JasonMMIV/Anybuff'. Default unset → update UI disabled. */
  updateRepo?: string
  /** The running app is the Android APK distribution: compare against the
   *  latest APK-asset release instead of the latest release tag, so a
   *  desktop-only release never reads as an Android update. Injected by
   *  NativeBridge.bootstrapJs (__ANYBUFF_UPDATE_APK_FILTER__). */
  updateApkFilter?: boolean
}

const GITHUB_RELEASES_PAGE_PREFIX = 'https://github.com/'

/**
 * Android builds compare against the latest APK-asset release, not the latest
 * release tag (M-C2 附帶工作項，2026-09-15): desktop v1.3.x releases ship only
 * the Windows installer (exe+blockmap+latest.yml), so a naive tag compare has
 * flagged "update available" ever since the first desktop GA — a mislead that
 * "Update now" then resolves to a Windows installer page. The Android shell
 * opts in via WsHostOptions.updateApkFilter; the desktop dev-shell path keeps
 * the unfiltered tag compare (its only match concern is desktop installers).
 *
 * On GitHub API failure this returns null and the caller reports "up to
 * date" rather than an error: a false negative on a flaky network beats a
 * false "update available" pointing at a Windows installer. It must NOT fall
 * back to the unfiltered tag compare — that would resurrect the exact
 * desktop-only mislead this filter exists to prevent (the common "null" here
 * is not an API hiccup but the pre-first-APK-release side-load period).
 */
async function latestApkReleaseTag(repo: string): Promise<{ tagName: string; url: string } | null> {
  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=15`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'AnyBuff' },
      signal: AbortSignal.timeout(15000),
    })
    if (!res.ok) return null
    const releases = (await res.json()) as Array<{ tag_name?: string; html_url?: string; assets?: Array<{ name?: string }> }>
    if (!Array.isArray(releases)) return null
    for (const rel of releases) {
      const tagName = (rel.tag_name ?? '').trim()
      if (!tagName) continue
      const hasApk = (rel.assets ?? []).some((a) => typeof a.name === 'string' && a.name.toLowerCase().endsWith('.apk'))
      if (hasApk) return { tagName, url: rel.html_url ?? `${GITHUB_RELEASES_PAGE_PREFIX}${repo}/releases/latest` }
    }
    return null
  } catch {
    return null
  }
}

/** Returns > 0 when a > b (numeric major.minor.patch, "v" prefix tolerated). */
function compareVersions(a: string, b: string): number {
  const pa = a.replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0)
  const pb = b.replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0)
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

/** Compare the running version against the latest GitHub release (dev/unpackaged parity). */
async function githubUpdateCheck(repo: string, currentVersion: string, apkFilter: boolean): Promise<UpdateCheckResult> {
  const latestUrl = `${GITHUB_RELEASES_PAGE_PREFIX}${repo}/releases/latest`
  try {
    if (apkFilter) {
      const apk = await latestApkReleaseTag(repo)
      if (apk) {
        return {
          ok: true,
          updateAvailable: compareVersions(apk.tagName, currentVersion) > 0,
          currentVersion,
          latestVersion: apk.tagName.replace(/^v/i, ''),
          url: apk.url,
          updateDownloadSupported: false,
        }
      }
      // No APK release at all → "up to date" (with the GitHub fallback URL).
      return { ok: true, updateAvailable: false, currentVersion, latestVersion: '', url: latestUrl, updateDownloadSupported: false }
    }
    const res = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'AnyBuff' },
      signal: AbortSignal.timeout(15000),
    })
    if (res.status === 404) return { ok: true, updateAvailable: false, currentVersion, latestVersion: '', url: latestUrl }
    if (!res.ok) return { ok: false, updateAvailable: false, currentVersion, latestVersion: '', error: `HTTP ${res.status}` }
    const data = (await res.json()) as { tag_name?: string; html_url?: string }
    const tagName = (data.tag_name ?? '').trim()
    if (!tagName) return { ok: false, updateAvailable: false, currentVersion, latestVersion: '', error: 'Malformed response from GitHub releases API' }
    return {
      ok: true,
      updateAvailable: compareVersions(tagName, currentVersion) > 0,
      currentVersion,
      latestVersion: tagName.replace(/^v/i, ''),
      url: data.html_url && /^https:\/\/github\.com\//.test(data.html_url) ? data.html_url : latestUrl,
      updateDownloadSupported: false,
    }
  } catch (e) {
    return { ok: false, updateAvailable: false, currentVersion, latestVersion: '', error: e instanceof Error ? e.message : String(e) }
  }
}

export function createWsAnyBuff(options: WsHostOptions): AnyBuffApi {
  const { url, timeoutMs = 30_000, appVersion = '0.0.0-ws', native, updateRepo, updateApkFilter = false } = options
  // Title generation is a one-shot host call with a 120s AbortSignal. The
  // generic 60s inactivity floor would kill it while the host is still
  // waiting (and the provider may already have billed the tokens). Give this
  // channel enough room for the host timeout to decide first; the 30min
  // absolute cap still catches a wedged engine.
  const TITLE_REQUEST_TIMEOUT_MS = 150_000

  let seq = 0
  /**
   * Pending requests. Each entry owns the resolver plus two timers (round 12):
   * an INACTIVITY window that any incoming frame re-arms (see onmessage) and
   * an ABSOLUTE cap armed once — see call() for why runPrompt legitimately
   * produces no reply frame for minutes while a long coding task streams
   * events over other frames.
   */
  interface PendingEntry {
    resolve: (v: unknown) => void
    /** Re-arm this request's inactivity window (any frame proves liveness). */
    armInactivity: () => void
    /** Clear both timers — the reply arrived or the request was superseded. */
    clearTimers: () => void
  }
  const pending = new Map<number, PendingEntry>()
  /** Requests parked while the socket is CONNECTING — drained on open (round 12). */
  const sendOnOpen: Array<{ id: number; channel: string; args: unknown[] }> = []
  const eventListeners = new Set<(event: unknown) => void>()
  const updateListeners = new Set<(event: UpdateUiEvent) => void>()

  /** The host died or the socket broke: fail every in-flight request NOW
   * (instead of letting each wait out its 30s timeout) and tell the UI, which
   * surfaces a restart affordance. Without this the renderer silently freezes
   * on a dead engine — every call resolves a timeout envelope and no events
   * ever arrive again. */
  function failPending(reason: string): void {
    for (const [id, entry] of [...pending]) {
      entry.clearTimers()
      pending.delete(id)
      entry.resolve({ ok: false, error: reason })
    }
  }

  // ── Reconnect loop ─────────────────────────────────────────────────────
  // A single socket would leave the page permanently dead after one close:
  // onclose fired, the UI shows the lost-connection overlay, and nothing ever
  // re-establishes the socket — the only escape was a full page reload (and on
  // Android, a shell-driven reboot + reload). The socket can also die while
  // the ENGINE is perfectly alive (OS network teardown, a transient loopback
  // hiccup); in that case the engine never reboots and only reconnecting
  // helps. So: keep trying the same URL with backoff, and tell the UI both
  // ways — 'anybuff:host-disconnected' when the socket drops (restart
  // affordance), 'anybuff:host-reconnected' when it comes back (overlay
  // auto-dismisses, no reload needed). The shell's own recovery (Android
  // reboot + reload with a FRESH URL) simply replaces this page, killing the
  // loop with it — no conflict.
  let ws: WebSocket | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let reconnectDelayMs = 1000

  // ── Liveness watchdog + engine auto-restart ────────────────────────
  // Two failure modes need different cures:
  //   1. Socket-only break (engine alive): reconnect loop fixes it — no
  //      reload, no reboot, overlay auto-dismisses on 'host-reconnected'.
  //   2. Engine process dead: reconnecting to the SAME URL can never
  //      succeed — the proot host is gone, its port+token are invalid. The
  //      page used to sit on the overlay forever; now, after several
  //      consecutive failed upgrades, we drive the native restart bridge
  //      ourselves (Kotlin tears the sandbox down, boots a fresh host,
  //      and reloads this page with a FRESH URL — the only real fix).
  // A reload alone can't help either: location.reload() re-reads the STALE
  // __ANYBUFF_WS_URL__ of the dead host. That is exactly why "reload page
  // 沒多久又 Engine connection lost" — the reload reconnected to a dead
  // engine and the overlay came right back. Only a fresh boot publishes a
  // new URL.
  const MAX_DEAD_UPGRADES = 3
  let failedUpgrades = 0
  let restartRequested = false
  let lastMessageAt = Date.now()
  let watchdogTimer: ReturnType<typeof setInterval> | null = null
  /** Whether the CURRENT socket ever reached open (reset in connect()). */
  let socketEverOpened = false

  /** On-device engine log (Android only; no-op elsewhere) — the app's Engine
   * diagnostics tab shows these entries so a tester without adb can see WHY
   * the connection drops. */
  const logEvent = (kind: string, detail: string): void => {
    try {
      native?.logEvent?.(kind, detail)
    } catch {
      // Logging must never break the transport.
    }
  }

  /** Half-dead socket detector: nothing (not even a pong or broadcast) for
   * 45s while the socket claims to be open → treat it as dead. The
   * server-side heartbeat (ping every 30s) normally surfaces a dead socket
   * as a clean 'close' long before this; this is the belt to the suspenders.
   */
  function startWatchdog(): void {
    if (watchdogTimer != null) return
    watchdogTimer = setInterval(() => {
      if (ws == null || ws.readyState !== WebSocket.OPEN) return
      if (Date.now() - lastMessageAt < 45_000) return
      // Force the socket through close → the reconnect loop takes over.
      try { ws.close() } catch {}
    }, 15_000)
    if (typeof watchdogTimer.unref === 'function') watchdogTimer.unref()
  }

  function requestEngineRestart(reason: string): void {
    if (restartRequested) return
    restartRequested = true
    const native = (typeof window !== 'undefined'
      ? (window as unknown as { __ANYBUFF_NATIVE__?: AnyBuffNativeBridge }).__ANYBUFF_NATIVE__
      : undefined)
    if (native?.restartEngine) {
      console.warn(`[host-ws] engine appears dead (${reason}) — requesting native restart`)
      logEvent('engine', `auto-restart requested: ${reason}`)
      try { native.restartEngine() } catch {}
      // Keep the reconnect loop running: if the reboot lands while this page
      // is still alive, the fresh URL re-injection reloads us anyway.
      setTimeout(() => { restartRequested = false }, 20_000)
    }
    // No native bridge (browser preview): the overlay's Restart button is
    // the manual path; the reconnect loop keeps trying the same URL.
  }

  function connect(): void {
    socketEverOpened = false
    const socket = new WebSocket(url)
    ws = socket

    socket.onopen = () => {
      if (socket !== ws) return // superseded by a newer attempt
      reconnectDelayMs = 1000
      failedUpgrades = 0
      socketEverOpened = true
      lastMessageAt = Date.now()
      startWatchdog()
      logEvent('ws', 'connected')
      // Drain requests parked while CONNECTING (see call()) — the socket is
      // OPEN now; their timers kept running the whole time, so a wedged
      // handshake still surfaces as a timeout rather than a hang. Skip any
      // that already timed out while parked (code-review round 12): their
      // pending entry was resolved and deleted, so re-sending would execute
      // host work nobody awaits — the duplicate-runPrompt hazard the onclose
      // flush guards against, on the slow-handshake path.
      for (const parked of sendOnOpen.splice(0)) {
        if (!pending.has(parked.id)) continue
        try { socket.send(JSON.stringify(parked)) } catch {
          const entry = pending.get(parked.id)
          if (entry) {
            pending.delete(parked.id)
            entry.clearTimers()
            entry.resolve({ ok: false, error: 'Host connection lost' })
          }
        }
      }
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('anybuff:host-reconnected'))
      }
    }

    socket.onerror = () => {
      // onclose follows; fail-fast there so the page can offer recovery.
    }

    socket.onclose = () => {
      if (socket !== ws) return // superseded by a newer attempt
      logEvent('ws', `closed (failedUpgrades=${failedUpgrades}, everOpened=${socketEverOpened})`)
      // Drop requests parked while CONNECTING — their pending entries are
      // resolved right below; re-sending them on the NEXT socket could
      // duplicate work on the host (a parked runPrompt would actually run).
      sendOnOpen.splice(0)
      failPending('Host connection lost')
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('anybuff:host-disconnected'))
      }
      // The upgrade was REJECTED (engine down / stale token) rather than
      // dropped mid-session? A handshake that never completes goes
      // error → close without ever opening. Count consecutive never-opened
      // failures — that signature means the engine is gone, not the socket.
      if (!socketEverOpened) failedUpgrades++
      if (failedUpgrades >= MAX_DEAD_UPGRADES) {
        requestEngineRestart('multiple failed connections')
      }
      // Schedule the next attempt (only once per close; the timer itself
      // re-arms via connect()).
      if (reconnectTimer == null) {
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null
          reconnectDelayMs = Math.min(reconnectDelayMs * 2, 5000)
          connect()
        }, reconnectDelayMs)
      }
    }

    socket.onmessage = (raw: MessageEvent) => {
      lastMessageAt = Date.now()
      // Any frame proves the socket AND the engine behind it are alive —
      // re-arm every pending request's inactivity window (round 12; see
      // call() for why runPrompt legitimately stays silent for minutes while
      // its own events stream over other frames).
      for (const entry of pending.values()) entry.armInactivity()
      let msg: { id?: number; ok?: boolean; result?: unknown; error?: string; event?: string; payload?: unknown }
      try {
        msg = JSON.parse(String(raw.data))
      } catch {
        return
      }
      if (msg.event === 'event') {
        for (const l of [...eventListeners]) l(msg.payload)
        return
      }
      if (msg.event === 'ping') {
        // Server heartbeat keepalive frame (round 12 — see ws-server.ts):
        // browsers cannot observe protocol-level pongs in JS, so the server
        // also emits this data frame to keep this watchdog (and the inactivity
        // re-arm above) fed on an otherwise idle socket. Nothing else to do —
        // lastMessageAt was already updated.
        return
      }
      if (typeof msg.id === 'number' && pending.has(msg.id)) {
        const p = pending.get(msg.id)!
        pending.delete(msg.id)
        p.clearTimers()
        if (msg.ok) p.resolve(msg.result)
        // Parity with the Electron IPC path: business-channel failures travel as
        // RESOLVED { ok: false, error } objects (dispatch never rejects and the
        // host-bridge returns the envelope), never as thrown exceptions. The
        // renderer branches on `.ok` either way — only a true transport failure
        // (timeout / dead socket) resolves an error envelope.
        else {
          // The server echoes the full failure envelope under `result`
          // (createSkill's `exists: true` drives the confirm-overwrite flow;
          // skills review finding 1). Merge it, then force ok/error LAST so a
          // stray field in the envelope can never masquerade as success.
          const extras =
            msg.result && typeof msg.result === 'object'
              ? (msg.result as Record<string, unknown>)
              : {}
          p.resolve({ ...extras, ok: false, error: msg.error ?? 'WS request failed' })
        }
      }
    }
  }

  connect()

  /** Invoke a host-core business channel over the WS envelope. */
  function call<T = unknown>(channel: string, ...args: unknown[]): Promise<T> {
    const id = ++seq
    return new Promise<T>((resolve) => {
      // ── Timeout semantics (round 12): INACTIVITY, not elapsed time ──────
      // runPrompt's reply only arrives when the ENTIRE run finishes — a
      // multi-minute coding task legitimately produces no response frame for
      // that channel while stream/tool events flow constantly over other
      // frames. Electron's invoke has no timeout, so the desktop never saw
      // this; over WS every >30s run used to resolve "WS request timed out:
      // runPrompt" while the run KEPT RUNNING on the host — the renderer
      // then flipped running=false and the next message collided with
      // "Another task is already running" (round 12 symptom 4, both strings
      // observed on device). Now: any incoming frame (server ping keepalive,
      // event broadcasts, other replies) proves socket+engine liveness and
      // re-arms the inactivity window (see onmessage); a per-request
      // ABSOLUTE 30min cap armed once still catches a wedged handler without
      // hanging forever.
      const requestTimeoutMs =
        channel === 'generateTaskTitle'
          ? Math.max(timeoutMs, TITLE_REQUEST_TIMEOUT_MS)
          : timeoutMs
      const inactivityMs = Math.max(requestTimeoutMs, 60_000)
      const absoluteMs = 30 * 60_000
      let inactivityTimer: ReturnType<typeof setTimeout> | null = null
      let absoluteTimer: ReturnType<typeof setTimeout> | null = null
      const clearTimers = (): void => {
        if (inactivityTimer != null) clearTimeout(inactivityTimer)
        if (absoluteTimer != null) clearTimeout(absoluteTimer)
        inactivityTimer = null
        absoluteTimer = null
      }
      const entry: PendingEntry = {
        resolve: (v) => {
          clearTimers()
          resolve(v as T)
        },
        armInactivity: () => {
          if (inactivityTimer != null) clearTimeout(inactivityTimer)
          inactivityTimer = setTimeout(() => {
            pending.delete(id)
            clearTimers()
            // Transport-level failure (no frame at all for the whole
            // inactivity window — dead socket/engine). Resolve an error
            // envelope rather than reject so the UI can render it like any
            // other failed call.
            resolve({ ok: false, error: `WS request timed out: ${channel}` } as T)
          }, inactivityMs)
        },
        clearTimers,
      }
      // Absolute cap: armed once, never re-armed — bounds a channel that
      // stopped responding at all without ever racing a legitimately long run.
      absoluteTimer = setTimeout(() => {
        pending.delete(id)
        clearTimers()
        resolve({ ok: false, error: `WS request timed out (absolute cap): ${channel}` } as T)
      }, absoluteMs)
      entry.armInactivity()
      pending.set(id, entry)
      const socket = ws
      if (!socket || (socket.readyState !== WebSocket.OPEN && socket.readyState !== WebSocket.CONNECTING)) {
        // Socket down (reconnecting): fail fast instead of throwing
        // InvalidStateError from send() on a closed socket. The overlay is up
        // and the reconnect loop owns recovery; the caller gets an error
        // envelope like any other failed call.
        pending.delete(id)
        entry.clearTimers()
        entry.resolve({ ok: false, error: 'Host connection lost' })
        return
      }
      if (socket.readyState === WebSocket.CONNECTING) {
        // Round 12 symptom 3: on Android cold start the page mounts while the
        // WS handshake is still CONNECTING (a proot/ptrace-bound loopback
        // handshake can take seconds); the old fail-fast made the initial
        // getState() resolve an error envelope, so state.cwd stayed undefined
        // — the welcome screen showed despite a persisted cwd, and the
        // sidebar listed no projects until the user opened Settings (whose
        // close handler re-fetches state once the socket was open). Park the
        // request and send it on open instead — matching the desktop IPC
        // feel where calls just work. If this attempt dies, onclose flushes
        // the queue and failPending resolves the request.
        sendOnOpen.push({ id, channel, args })
        return
      }
      socket.send(JSON.stringify({ id, channel, args }))
    })
  }

  // Result shape note: the WS host mirrors the Electron host-bridge unwrap —
  // bare-value handlers (listProjects → array) come back under `result`;
  // envelope handlers ({ ok, ...fields } — deleteTask, getTaskView, …) arrive
  // whole with their own ok field. call() resolves `result` for bare values
  // and the full envelope for envelope results; the renderer branches on
  // `.ok`/fields so both transports behave identically.

  const api: Record<string, unknown> = {
    // ── Business channels (WS) ─────────────────────────────────────────
    getState: () => call('getState'),
    /** #15 /diagnostics — host process snapshot (WS transport). */
    getDiagnostics: () => call('getDiagnostics'),
    saveSettings: (payload: unknown) => call('saveSettings', payload),
    listMcpServers: (cwd: string | null) => call('listMcpServers', cwd),
    saveMcpServer: (payload: unknown) => call('saveMcpServer', payload),
    deleteMcpServer: (payload: { id: string }) => call('deleteMcpServer', payload),
    updateMcpServerSettings: (payload: { cwd: string | null; id: string; enabled?: boolean; targetAgents?: string[] }) =>
      call('updateMcpServerSettings', payload),
    testMcpServer: (payload: { record: unknown }) => call('testMcpServer', payload),
    listSkills: (cwd: string) => call('listSkills', cwd),
    listLocalAgents: (cwd: string) => call('listLocalAgents', cwd),
    /** ADR-23 @-mention menu — mode-root spawnable agents (upstream semantics). */
    listMentionAgents: (cwd: string, mode?: 'default' | 'plan' | 'chat') => call('listMentionAgents', cwd, mode),
    createLocalAgent: (payload: unknown) => call('createLocalAgent', payload),
    deleteLocalAgent: (payload: { cwd: string; filePath?: string; id?: string }) => call('deleteLocalAgent', payload),
    readLocalAgentFile: (payload: { filePath: string }) => call('readLocalAgentFile', payload),
    saveLocalAgentFile: (payload: { filePath: string; content: string }) => call('saveLocalAgentFile', payload),
    readSkillFile: (path: string) => call('readSkillFile', path),
    /* Skills page (skills plan D3) — global-skills list/install/edit/delete */
    listGlobalSkills: () => call('listGlobalSkills'),
    createSkill: (payload: { name: string; description: string; body: string; confirm?: boolean }) =>
      call('createSkill', payload),
    importSkillFile: (payload: { sourcePath: string; confirm?: boolean; confirmFolder?: boolean }) =>
      call('importSkillFile', payload),
    saveSkillFile: (payload: { path: string; content: string }) => call('saveSkillFile', payload),
    deleteSkill: (payload: { path: string }) => call('deleteSkill', payload),
    /* GitHub download (skills plan P1) — repo scan + whole-folder install */
    listGithubSkills: (payload: { repo: string }) => call('listGithubSkills', payload),
    downloadGithubSkill: (payload: { repo: string; path: string; confirm?: boolean }) =>
      call('downloadGithubSkill', payload),
    listProjects: () => call('listProjects'),
    saveCwd: (cwd: string) => call('saveCwd', cwd),
    touchProject: (cwd: string) => call('touchProject', cwd),
    deleteTask: (taskId: string) => call('deleteTask', taskId),
    renameTask: (payload: { taskId: string; newPrompt: string }) => call('renameTask', payload),
    generateTaskTitle: (taskId: string) => call('generateTaskTitle', taskId),
    removeProject: (projectPath: string) => call('removeProject', projectPath),
    getTaskView: (taskId: string) => call('getTaskView', taskId),
    setTaskSelection: (payload: {
      taskId: string
      selection: {
        mode?: 'default' | 'plan' | 'chat'
        model?: string
        reasoningEffort?: string
      }
    }) => call('setTaskSelection', payload),
    trimTaskLastTurn: (payload: { taskId: string; userText: string }) => call('trimTaskLastTurn', payload),
    forkTask: (payload: { taskId: string; messageIndex: number; anchorText?: string }) =>
      call('forkTask', payload),
    moveTask: (payload: { taskId: string; projectPath: string }) => call('moveTask', payload),
    searchHistory: (query: string) => call('searchHistory', query),
    runPrompt: (payload: {
      cwd: string
      prompt: string
      displayText?: string
      taskId?: string
      resume?: boolean
      mode?: 'default' | 'plan' | 'chat'
      model?: string
      reasoningEffort?: string
      selection?: {
        mode?: 'default' | 'plan' | 'chat'
        model?: string
        reasoningEffort?: string
      }
      content?: Array<{ type: 'image'; image: string; mediaType: string }>
      /** ADR-41: conversation ids referenced with `@conv:` this turn. */
      referencedTaskIds?: string[]
    }) => call('runPrompt', payload),
    /** ADR-30 "Send now" mid-turn steering (WS transport mirrors the preload). */
    sendNow: (payload: { text: string; taskId?: string }) =>
      call<{ ok: boolean; pushId?: string; error?: string }>('sendNow', payload),
    abort: (payload?: { taskId?: string; runId?: string }) => call('abort', payload),
    runBashCommand: (payload: { command: string; cwd: string; timeoutSeconds?: number }) =>
      call('runBashCommand', payload),
    respondAskUser: (payload: unknown) => call('respondAskUser', payload),
    respondApproval: (
      input:
        | boolean
        | { approved?: boolean; promptId?: string; taskId?: string; runId?: string }
    ) => call('approvalResponse', input),
    /** Browser/WebView toast fallback; the Electron shell uses a native one. */
    showNotification: async (payload: { title?: string; body?: string; taskId?: string }) => {
      try {
        if (typeof Notification === 'undefined') {
          return { shown: false, reason: 'unsupported' }
        }
        if (Notification.permission !== 'granted') {
          return { shown: false, reason: 'permission' }
        }
        new Notification(payload.title?.trim() || 'AnyBuff', {
          body: payload.body?.trim() || 'A background task finished.',
          silent: true
        })
        return { shown: true }
      } catch (error) {
        return { shown: false, reason: String(error) }
      }
    },
    listFiles: (root: string) => call('listFiles', root),
    listDir: (dir: string) => call('listDir', dir),
    readFile: (path: string) => call('readFile', path),
    /** Gap #14 floating preview: text ≤ 4MB / images ≤ 8MB base64. */
    readFileData: (path: string) => call('readFileData', path),
    gitAccept: (payload: { cwd: string; file: string }) => call('gitAccept', payload),
    gitRevert: (payload: { cwd: string; file: string }) => call('gitRevert', payload),
    pathInfo: (path: string) => call('pathInfo', path),
    gitBranch: (cwd: string) => call('gitBranch', cwd),
    gitDiff: (cwd: string) => call('gitDiff', cwd),
    projectName: (cwd: string) => call('projectName', cwd),
    fetchModels: (payload: { baseURL: string; apiKey?: string; providerType?: string; providerId?: string }) =>
      call('fetchModels', payload),

    // ── ADR-27 model capabilities (Settings → Capabilities) ────────────
    // Business channels registered in host-core CHANNELS, so the WS server
    // already dispatches them — only the renderer shim was missing (the
    // Android Capabilities tab 500'd with "window.AnyBuff.listModelCapabilities
    // is not a function"). Keep in lockstep with the preload's invoke list.
    listModelCapabilities: (opts?: unknown) =>
      call('listModelCapabilities', ...(opts ? [opts] : [])),
    saveModelCapability: (payload: unknown) => call('saveModelCapability', payload),
    /** ADR-27 MC-2.1 — interactive two-round reasoning-effort probe. */
    probeReasoningEffort: (payload: unknown) => call('probeReasoningEffort', payload),
    listProbeSamples: () => call('listProbeSamples'),
    clearProbeSamples: () => call('clearProbeSamples'),

    // ── Events (WS pushed frames) ──────────────────────────────────────
    onEvent: (callback: (event: unknown) => void) => {
      eventListeners.add(callback)
      return () => eventListeners.delete(callback)
    },

    // ── Shell-only: safe no-ops / nulls until Phase B supplies real ones ──
    windowMinimize: shellNoOps,
    windowMaximize: shellNoOps,
    windowClose: shellNoOps,
    windowIsMaximized: async () => false,
    windowReload: shellNoOps,
    windowForceReload: shellNoOps,
    windowToggleFullScreen: shellNoOps,
    onWindowMaximizeChange: (_callback: (maximized: boolean) => void) => {
      // No window state over WS — nothing to subscribe to.
      return () => {}
    },
    getAppVersion: async () => ({ version: native?.getVersion ? await native.getVersion() : appVersion }),
    checkForUpdates: async () => (updateRepo ? githubUpdateCheck(updateRepo, appVersion, updateApkFilter) : { status: 'disabled' }),
    updateCheck: async () => (updateRepo ? githubUpdateCheck(updateRepo, appVersion, updateApkFilter) : { status: 'disabled' }),
    updateDownload: async () => ({ status: 'disabled' }),
    updateInstall: shellNoOps,
    onUpdateEvent: (callback: (event: UpdateUiEvent) => void) => {
      updateListeners.add(callback)
      return () => updateListeners.delete(callback)
    },
    selectFolder: async () => {
      if (!native?.pickFolder) return null
      const path = await native.pickFolder()
      // Parity with the desktop shell's selectFolder IPC handler, which
      // persists the picked folder (saveCwd + touchProject) so a page reload
      // restores the open project. Android must do the same or every reload
      // (renderer crash recovery, activity recreation, process restart) lands
      // back on the "select a project folder" welcome screen. Best-effort: a
      // dead/connecting socket must never swallow a successful pick — the UI
      // applies the returned path either way.
      if (path) {
        try {
          await call('saveCwd', path)
          await call('touchProject', path)
        } catch {
          // Host unreachable; the folder is still copied on the device and the
          // in-session cwd below still applies until the next reload.
        }
      }
      return path
    },
    selectFiles: async () => (native?.pickFiles ? await native.pickFiles() : []),
    getPathForFile: (_file: File) => '',
    /** #8 conversation export. Desktop owns a native save dialog; the Android
     *  shell has no save dialog, so the Markdown goes through the system share
     *  sheet (save to Files/Drive or send). No bridge → the renderer surfaces
     *  the error envelope as a notice (browser preview). */
    exportConversationFile: async (payload: {
      content: string
      defaultName: string
      startDir?: string | null
    }) => {
      if (!native?.exportConversation) {
        return { ok: false, error: 'Conversation export is not supported on this device yet.' }
      }
      const res = await native.exportConversation(payload.content, payload.defaultName)
      if (!res?.ok) {
        return { ok: false, error: res?.error ?? 'Failed to export the conversation.' }
      }
      // `shared` tells the renderer the file left through the chooser rather
      // than landing on a known path (notice wording differs from desktop).
      return { ok: true, path: res.path ?? payload.defaultName, shared: true }
    },
    // Android's prefers-color-scheme is pinned to the Activity theme (round
    // 12); the renderer follows the shell-injected system theme instead, so
    // this stays a no-op — it just accepts the new 'system' mode arg.
    setTheme: (_theme: 'dark' | 'light' | 'system') => {},
    getZoomFactor: () => 1,
    setZoomFactor: shellNoOps,
    /** Android-only: on-device engine diagnostics log (null elsewhere). */
    readEngineLog: async (): Promise<string | null> =>
      native?.readEngineLog ? await native.readEngineLog() : null,
    /** Android-only: share the full engine log as a .txt via the system share
     *  sheet (bug-report export; clipboard is the unreliable path on OEM
     *  WebViews). No-op returning an error envelope when the native bridge is
     *  absent (desktop / browser preview). */
    shareEngineLog: async (): Promise<{ ok: boolean; error?: string }> =>
      native?.shareEngineLog
        ? await native.shareEngineLog()
        : { ok: false, error: 'Not supported in this shell' },
    /** Android-only: pull a SAF folder staged while this page was (re)loading
     *  (push can race React mount, so the page also pulls once it is ready). */
    takeStagedFolder: async (): Promise<string | null> =>
      native?.takeStagedFolder ? await native.takeStagedFolder() : null,
    // Gap #14 file actions: the Electron shell serves them over IPC; Android
    // serves them through the native bridge (openExternalFile / downloadFile,
    // guest sandbox paths); the browser demo has neither. revealFile is
    // deliberately NOT wired on Android — files live in the app-private
    // sandbox copy with no user-visible location, so the UI hides the item
    // until SAF (or equivalent) write-back lands (see the Android plan doc).
    revealFile: async () => ({ ok: false, error: 'Not supported in this shell' }),
    openPathExternal: async (path: string) =>
      native?.openExternalFile
        ? await native.openExternalFile(path)
        : { ok: false, error: 'Not supported in this shell' },
    saveFileCopy: async (payload: { path: string; defaultName?: string }) =>
      native?.downloadFile
        ? await native.downloadFile(payload.path)
        : { ok: false, error: 'Not supported in this shell' },
    // Markdown image download: Android fetches natively (no CORS) and writes
    // through MediaStore; the browser demo has no native bridge.
    downloadImage: async (payload: { url: string; defaultName?: string }) =>
      native?.downloadImage
        ? await native.downloadImage(payload.url, payload.defaultName)
        : { ok: false, error: 'Not supported in this shell' },
  }

  return api as unknown as AnyBuffApi
}
