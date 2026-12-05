package com.anybuff.android

import android.annotation.SuppressLint
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.util.Log
import android.view.ViewGroup
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.enableEdgeToEdge
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewCompat
import com.anybuff.android.bridge.NativeBridge
import com.anybuff.android.crypto.KeyVault
import com.anybuff.android.engine.EngineLog
import com.anybuff.android.engine.EngineService
import com.anybuff.android.engine.SandboxManager

/**
 * MainActivity — hosts the AnyBuff renderer (shared React UI) inside a WebView.
 *
 * Boot flow (M-B0 + M-B1 + M-B3):
 *  1. Load a static boot screen from assets (renderer's index.html shows a
 *     "starting engine" splash while the sandbox boots).
 *  2. SandboxManager.start() installs rootfs+Node (first run) and starts the
 *     proot host (anybuff-host.mjs over WS).
 *  3. On host-ready, NativeBridge.bootstrapJs(wsUrl) injects the globals the
 *     renderer's WS shim needs (__ANYBUFF_WS_URL__, __ANYBUFF_NATIVE__,
 *     __ANYBUFF_APP_VERSION__) and reloads the page → the React app mounts and
 *     talks to the engine exactly like the desktop renderer talks to Electron.
 */
class MainActivity : ComponentActivity() {

    private lateinit var webView: WebView
    private lateinit var bridge: NativeBridge
    private lateinit var vault: KeyVault
    /**
     * Boot-injection state (M-B4). The old `booted` boolean latch dropped the
     * FRESH wsUrl when the exit-monitor auto-rebooted the host while this
     * activity (and its page) were still alive: start() replayed
     * onHostReady(newUrl) into injectAndLoad, which returned early on
     * `booted` — the page kept reconnecting to the DEAD host's URL forever.
     * Now: URL-generation equality decides no-op vs. re-point. A reboot
     * always publishes a new dynamic port + token, so a different URL ⇒ swap
     * the document-start script (remove the old handler, register the fresh
     * one, reload the page — the renderer's WS shim reads the injected
     * __ANYBUFF_WS_URL__ at mount, so reload is the only re-point mechanism).
     * Same URL (activity recreation against a live host) ⇒ no-op.
     */
    private var injectedUrl: String? = null
    /** Handle of the currently-registered document-start script (remove = handler.remove()). */
    private var startScriptHandler: androidx.webkit.ScriptHandler? = null
    /** True while the WebView shows the inline boot-error page (loadDataWithBaseURL) — see showBootError. */
    private var onErrorPage = false
    /** True once the appassets page finished loading (pending-folder push gate). */
    private val pageReady = java.util.concurrent.atomic.AtomicBoolean(false)

    /**
     * True while a back probe/consume round-trip to the page is in flight.
     * Some gesture-nav builds double-fire the back callback on a single
     * swipe; the second invocation must be swallowed whole — the first one
     * may still be waiting on the page's answer, and a re-entry could close
     * two layers for one gesture (or double-finish).
     */
    private var backProbePending = false

    /**
     * Single back-press sink (OnBackPressedDispatcher). Registered in
     * onCreate; the callback stays enabled for the activity's whole life —
     * WHAT a press means is decided by handleBackPress's page probe, not by
     * an enabled flag. Keeping the flag static also means predictive back
     * never starts a to-home animation underneath a page that was about to
     * consume the press (androidx routes both the legacy onBackPressed path
     * and the API 33+ OnBackInvokedCallback path through the dispatcher, so
     * no manifest opt-in is needed for interception to work).
     */
    private val backCallback = object : OnBackPressedCallback(enabled = true) {
        override fun handleOnBackPressed() = handleBackPress()
    }

    /**
     * Current system dark/light theme (round 12) — the shell is the source of
     * truth for the renderer's 'system' theme mode: the WebView's
     * prefers-color-scheme media query is derived from this Activity's theme
     * (isLightTheme), not from the system uiMode, and never live-updates (see
     * onConfigurationChanged). UI-thread confined: written in onCreate /
     * onConfigurationChanged, read by injectAndLoad's runOnUiThread block.
     */
    private var systemTheme: String = "light"

    private val pickFolder = registerForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri ->
        bridge.onFolderPicked(uri)
    }
    private val pickFiles =
        registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
            bridge.onFilesPicked(uris)
        }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        vault = KeyVault(this)
        // Round 12: capture the true system theme before the first bootstrap —
        // the renderer's 'system' mode reads this, not the WebView media query
        // (see onConfigurationChanged).
        systemTheme = themeFromConfiguration(resources.configuration)
        webView = WebView(this)
        setContentView(webView)

        // Back navigation wiring (see backCallback / handleBackPress): the
        // dispatcher routes every back press through the page-aware probe.
        onBackPressedDispatcher.addCallback(this, backCallback)

        // Crash-loop guard landed (see onRenderProcessGone): the fresh WebView
        // is healthy, but re-loading the app right now would just crash again
        // (the memory pressure is still there). Show the error page instead of
        // re-booting the engine (which is already running). Retry re-boots.
        if (showCrashLoopError) {
            showCrashLoopError = false
            showBootError("The app UI crashed repeatedly (likely memory pressure). Free some memory and retry.")
            return
        }

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            mediaPlaybackRequiresUserGesture = true
        }

        val assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest,
            ): android.webkit.WebResourceResponse? = assetLoader.shouldInterceptRequest(request.url)

            /**
             * External links (chat markdown, web-search results, docs links) must
             * never load INSIDE this WebView. The app is a single-document SPA,
             * so a same-view navigation replaces the whole UI; the hardware-back
             * probe in handleBackPress then runs against a foreign page with no
             * __ANYBUFF_BACK__ handler and falls through to finish() — the
             * "link opens in-app and back exits the app" bug.
             *
             * Parity with the desktop shell's setWindowOpenHandler
             * (desktop/src/main/index.ts): http(s) goes to the system browser;
             * everything else is refused, mirroring NativeBridge.openExternal's
             * policy (model output must never reach file:/intent:/content:
             * handlers). Multiple-window support stays off, so target="_blank"
             * and window.open() arrive here as ordinary top-level navigations.
             */
            override fun shouldOverrideUrlLoading(
                view: WebView,
                request: WebResourceRequest,
            ): Boolean {
                if (!request.isForMainFrame) return false
                val url = request.url
                val scheme = url.scheme?.lowercase()
                // The app's own asset origin (same-document links, reloads):
                // let the WebView handle it.
                if (scheme == "https" && url.host == APPASSETS_HOST) return false
                if (scheme == "http" || scheme == "https") {
                    openInBrowser(url)
                } else {
                    Log.w(TAG, "blocked in-WebView navigation to non-http(s) url: $url")
                }
                return true
            }

            override fun onPageStarted(view: WebView, url: String?, favicon: android.graphics.Bitmap?) {
                // Any new main-frame document means the app page is no longer
                // mounted. In particular, a foreign page must never inherit the
                // stale ready flag (pushSystemTheme / pushStorageGate would
                // evaluate JS into it); navigation is intercepted above, this
                // keeps the invariant if one ever slips through.
                pageReady.set(false)
            }

            override fun onPageFinished(view: WebView, url: String?) {
                if (url?.startsWith(APPASSETS_ORIGIN) == true) {
                    // M-B4 desk-check: a render-process crash can rebuild the
                    // activity and land HERE on the OLD webview object before
                    // onRenderProcessGone's recreate() runs — the queued
                    // flushPendingFolder would then run JS into a WebView the
                    // recovery path is about to destroy.
                    if (isFinishing || isDestroyed) return
                    pageReady.set(true)
                    // A folder picked in SAF while this page was being (re)created
                    // may have been staged after the load started — deliver it
                    // now that the page can run JS.
                    bridge.flushPendingFolder()
                    // Round 12: re-sync the injected system theme on every page
                    // load — a dark-mode toggle during the load (or before the
                    // renderer mounted its listener) left the page with a stale
                    // value; the re-dispatch is idempotent for the renderer.
                    pushSystemTheme(systemTheme)
                }
            }
            // Render-process crash recovery (R5): recreate the WebView. The
            // renderer is usually killed by system memory pressure (the proot
            // Node host + long conversations push the device), so recovery must
            // be robust: detach BEFORE destroy (destroy while still attached is
            // an IllegalStateException on some WebView versions → app crash
            // instead of recovery), and stop after 3 crashes in 30s — an endless
            // destroy/recreate loop would leave a permanently white screen. On
            // the crash-loop path we still recreate() (a dead WebView cannot
            // host ANY page, not even the error page) and let the fresh
            // activity's onCreate show the error UI instead of re-booting.
            override fun onRenderProcessGone(view: WebView, detail: android.webkit.RenderProcessGoneDetail): Boolean {
                val now = android.os.SystemClock.elapsedRealtime()
                if (now - firstRenderCrashAt > CRASH_GUARD_WINDOW_MS) {
                    firstRenderCrashAt = now
                    rendererCrashes = 0
                }
                rendererCrashes++
                runOnUiThread {
                    (webView.parent as? ViewGroup)?.removeView(webView)
                    webView.destroy()
                    if (rendererCrashes >= MAX_RENDERER_RECREATES) {
                        rendererCrashes = 0
                        firstRenderCrashAt = 0
                        showCrashLoopError = true
                    }
                    recreate()
                }
                return true
            }
        }

        bridge = NativeBridge(
            activity = this,
            webView = webView,
            pickFolderLauncher = pickFolder,
            pickFilesLauncher = pickFiles,
            vault = vault,
            appVersion = BuildConfig.VERSION_NAME,
            onRestartEngine = { restartEngine("renderer overlay") },
            onDirectBindChanged = { activateDirectBinds() },
            onSetRunActive = { active -> setRunActive(active) },
            pageReady = pageReady,
        )
        bridge.register()

        // Start the engine FGS and boot the sandbox. Keys are read from the
        // Keystore at spawn time inside SandboxManager and handed to the host
        // in one shot (never to the page).
        startEngineService()
        bootEngine()
    }

    private fun bootEngine() {
        SandboxManager.get(this).start(
            listener = object : SandboxManager.Listener {
                override fun onStage(stage: String) { /* splash shows stage */ }
                // M-B4 desk-check: start() has no cancel — if the activity
                // dies mid-boot (user backs out during the rootfs install),
                // the boot completes anyway. Swallow the callbacks so the
                // zombie boot neither loads pages into a destroyed WebView
                // nor pops the boot-error dialog after the user left. The
                // engine itself is torn down by the finishing onDestroy.
                override fun onHostReady(wsUrl: String) {
                    if (isFinishing || isDestroyed) return
                    injectAndLoad(wsUrl)
                }
                override fun onError(error: String) {
                    if (isFinishing || isDestroyed) return
                    showBootError(error)
                }
            },
        )
    }

    /**
     * Inject the WS/native globals then (re)load the app. Idempotent per
     * URL-generation (M-B4 — see the injectedUrl field doc): a different
     * URL (engine reboot: new port + token) swaps the document-start script
     * and reloads the live page onto the fresh host; the same URL (activity
     * recreation against a live host) is a no-op. The error-page escape hatch
     * (onErrorPage) covers boot-error + retry-after-auto-reboot interplay —
     * retry must reload even when the URL happens to match.
     */
    private fun injectAndLoad(wsUrl: String) {
        runOnUiThread {
            // A background auto-reboot can finish after the activity was
            // destroyed (system killed the app while rebooting) — loadUrl on a
            // destroyed WebView throws; skip and let the next creation boot.
            if (isFinishing || isDestroyed) return@runOnUiThread
            if (injectedUrl == wsUrl && !onErrorPage) return@runOnUiThread
            startScriptHandler?.let { old ->
                try {
                    old.remove()
                } catch (_: Exception) {
                    // Removing is best-effort: if the device WebView does not
                    // support it, the stale generation stays registered and
                    // runs first (registration order), while the fresh script
                    // still overwrites the globals — correct, one bounded leak.
                }
            }
            val script = bridge.bootstrapJs(wsUrl, systemTheme)
            startScriptHandler = WebViewCompat.addDocumentStartJavaScript(
                webView,
                script,
                setOf(APPASSETS_ORIGIN),
            )
            injectedUrl = wsUrl
            onErrorPage = false
            webView.loadUrl(APPASSETS_ORIGIN + "/assets/www/index.html")
        }
    }

    /**
     * WS-dead recovery: the renderer detected the host socket closed (engine
     * process died / was killed) and the user tapped "Restart Engine". Tear
     * down the sandbox, clear the boot latch and boot again — the fresh host
     * publishes a NEW port+token, which injectAndLoad re-injects on reload.
     *
     * @param reason EngineLog breadcrumb — distinguishes the renderer overlay
     *   path from §4.6 direct-bind activation.
     */
    fun restartEngine(reason: String) {
        EngineLog.append(this, "engine restart requested ($reason)")
        // No latch reset needed (M-B4): the reboot publishes a fresh dynamic
        // port + token, so injectAndLoad sees a different URL generation and
        // re-points the page. The stop itself can block several seconds
        // (process waitFor + tree kill) — keep it off the UI thread or every
        // restart stutters/ANRs the activity.
        Thread {
            SandboxManager.get(this).stop()
            runOnUiThread { bootEngine() }
        }.start()
    }

    /**
     * §4.6 D1/D3: the direct-bind registry changed (new/re-pointed bind, or
     * a bind removed by a copy-flow re-pick). proot mounts are baked into the
     * host launch arguments, so only a fresh spawn can change the mount set.
     *
     * Restart ONLY when a host process is running right now. With no live
     * host — first boot still installing, or the teardown window of a
     * concurrent restart — the next spawn reads direct-binds.json at launch
     * and picks the change up for free; stop()/start() here would no-op
     * (start() just queues behind an in-flight boot), so leave a breadcrumb
     * instead of pretending. After a restart, the page reloads and the
     * staged-folder flow re-opens the picked project automatically.
     */
    private fun activateDirectBinds() {
        val sandbox = SandboxManager.get(this)
        if (sandbox.isHostRunning()) {
            restartEngine("direct-bind activation")
        } else {
            EngineLog.append(this, "direct-bind activation: no live host — next spawn picks up the change")
        }
    }

    private fun showBootError(error: String) {
        runOnUiThread {
            onErrorPage = true
            // Inline error page (renderer may not be reachable). The retry
            // button calls back into the activity via the JS bridge object —
            // location.reload() cannot re-run the Kotlin boot path.
            webView.addJavascriptInterface(BootErrorJs { bootEngine() }, "__AnyBuffBoot")
            webView.loadDataWithBaseURL(
                null,
                "<html><body style='background:#0F1115;color:#e5e7eb;font-family:sans-serif;padding:24px'>" +
                    "<h2>引擎啟動失敗</h2><p style='color:#9ca3af'>$error</p>" +
                    "<p><button onclick='__AnyBuffBoot.retry()'>重試</button></p></body></html>",
                "text/html", "utf-8", null,
            )
        }
    }

    /** JS entry point for the boot-error page's retry button. */
    private inner class BootErrorJs(private val onRetry: () -> Unit) {
        @android.webkit.JavascriptInterface
        fun retry() {
            // No latch reset needed (M-B4): onErrorPage tracks the state the
            // old booted flag existed for — retry reloads even when the URL
            // generation happens to match (e.g. auto-reboot succeeded while
            // the error page was showing, so start() replayed the same URL).
            runOnUiThread { onRetry() }
        }
    }

    /**
     * Hand an http(s) URL to the system browser (default browser, or the
     * chooser when several are installed). Called from the WebView's
     * shouldOverrideUrlLoading on the UI thread; no custom tab dependency.
     */
    private fun openInBrowser(url: Uri) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, url))
        } catch (e: Exception) {
            // No browser installed / URL not resolvable — never crash a chat.
            Log.w(TAG, "no browser handler for $url", e)
        }
    }

    private fun startEngineService() {
        val intent = Intent(this, EngineService::class.java)
        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.O) {
            startForegroundService(intent)
        } else {
            startService(intent)
        }
    }

    /**
     * M-C3 keep-screen-on (plan §M-C3 設計基準): while an agent run is in
     * flight, hold FLAG_KEEP_SCREEN_ON on THIS activity's window so OEM
     * killers that trigger on screen-off (MIUI/HyperOS, PowerGenie, OPPO)
     * never fire mid-run when the user simply waits. Design constraints:
     *  - Window flag on the activity, NOT a service wakelock: backgrounding
     *    or locking the screen drops it by construction — the user's lock
     *    intent always wins, and background survival stays the FGS's job.
     *  - Run-scoped only: cleared on the first run end/abort.
     *  - EngineLog breadcrumb per state change, mirroring the renderer's
     *    other lifecycle breadcrumbs.
     *  - Never touches the WebView (window flags are safe pre/teardown).
     */
    private fun setRunActive(active: Boolean) {
        val had = (window.attributes.flags and android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) != 0
        if (had == active) return
        EngineLog.append(
            this,
            if (active) "screen: keep-on ON (run in flight)" else "screen: keep-on OFF (run ended)",
        )
        if (active) {
            window.addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        } else {
            window.clearFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
    }

    /** Map a configuration's night mode onto the renderer's theme ids. */
    private fun themeFromConfiguration(config: android.content.res.Configuration): String =
        if ((config.uiMode and android.content.res.Configuration.UI_MODE_NIGHT_MASK) ==
            android.content.res.Configuration.UI_MODE_NIGHT_YES
        ) "dark" else "light"

    /**
     * Round 12: forward system dark-mode toggles to the renderer. The
     * manifest keeps uiMode in android:configChanges deliberately —
     * recreating the Activity would tear down the WebView and re-race the
     * sandbox boot path (round-8 crash-recovery discipline) — so the change
     * is pushed instead: the live page gets a DOM event, and a later page
     * reload picks the fresh value up from the document-start bootstrap
     * (bootstrapJs reads systemTheme at injection time).
     */
    override fun onConfigurationChanged(newConfig: android.content.res.Configuration) {
        super.onConfigurationChanged(newConfig)
        val next = themeFromConfiguration(newConfig)
        if (next != systemTheme) {
            systemTheme = next
            pushSystemTheme(next)
        }
    }

    /**
     * §4.6 direct-bind trial: re-report the All-Files-Access gate whenever the
     * activity resumes — the canonical return path from the system AFA screen
     * ("返回後重驗"). The Storage tab listens for the DOM event and flips its
     * UI between "grant needed" and "direct bind active" without a reload;
     * a page load that raced the toggle picks the fresh state up from the
     * document-start bootstrap on the next injection anyway.
     */
    override fun onResume() {
        super.onResume()
        pushStorageGate()
    }

    /** Push the AFA gate state to the live page (main thread, best-effort). */
    private fun pushStorageGate() {
        runOnUiThread {
            if (isFinishing || isDestroyed) return@runOnUiThread
            if (!pageReady.get()) return@runOnUiThread
            try {
                val granted = com.anybuff.android.bridge.DirectAccess.isAfaGranted()
                webView.evaluateJavascript(
                    "window.dispatchEvent(new CustomEvent('anybuff:storage-gate', " +
                        "{ detail: { granted: $granted } }));",
                    null,
                )
            } catch (_: Exception) {
                // Page not in a state that can run JS — the next load covers it.
            }
        }
    }

    /** Push the current system theme to the live page (main thread, best-effort). */
    private fun pushSystemTheme(theme: String) {
        runOnUiThread {
            // A config change can race activity teardown — never touch a
            // destroyed WebView (explicit intent guard; the try/catch below
            // is the belt).
            if (isFinishing || isDestroyed) return@runOnUiThread
            // pageReady gates evaluateJavascript: a mid-load page may not run
            // JS reliably, and the document-start bootstrap carries the fresh
            // value into the next load anyway.
            if (!pageReady.get()) return@runOnUiThread
            try {
                webView.evaluateJavascript(
                    "window.__ANYBUFF_SYSTEM_THEME__ = '$theme';" +
                        " window.dispatchEvent(new CustomEvent('anybuff:system-theme-change'));",
                    null,
                )
            } catch (_: Exception) {
                // Page not in a state that can run JS — the bootstrap covers it.
            }
        }
    }

    override fun onDestroy() {
        super.onDestroy()
        // Activity finishing (back / swipe): tear down the sandbox AND the
        // engine service together — a live START_STICKY FGS must not outlive
        // a killed sandbox (notification would claim a running engine).
        // NOTE: onDestroy also fires on config-change recreation; those paths
        // are avoided here because configChanges handles rotation and the
        // activity is not finishing in those cases.
        if (isFinishing) {
            SandboxManager.get(this).stop()
            startService(EngineService.shutdownIntent(this))
        }
        (webView.parent as? ViewGroup)?.removeView(webView)
        webView.destroy()
    }

    /**
     * Hardware back navigation, page-aware (renderer App.tsx owns the
     * overlay stack):
     *
     *  - The app is a SPA — the WebView sits on a single document for its
     *    whole life, so webView.canGoBack() was always false and back exited
     *    the app from ANY screen (Settings, file preview, right panel…).
     *  - Now every press first probes the page: window.__ANYBUFF_BACK__
     *    (registered by the renderer ONLY in the Android shell) answers
     *    canPop() — true when an overlay (settings modal, preview, drawers,
     *    context menus…) can absorb the press — and consume calls pop()
     *    in the SAME evaluation, popping the topmost layer (probe+consume
     *    are atomic: no TOCTOU gap between the check and the close).
     *  - When the page has nothing to close, the callback stays unconsumed →
     *    system default: an open IME keyboard is dismissed first (same
     *    back-gesture stream, framework behavior), otherwise the activity
     *    finishes (the press exits to home as before).
     *
     * Threading: evaluateJavascript runs its result callback on the UI
     * thread, so backProbePending is confined to the main thread.
     *
     * Boot/error pages have no __ANYBUFF_BACK__ probe: back falls through to
     * the system default (exit) — unchanged legacy behavior.
     */
    private fun handleBackPress() {
        if (backProbePending) return
        if (isFinishing || isDestroyed) return
        // Belt-and-braces for "foreign page in the bridge WebView":
        // shouldOverrideUrlLoading now keeps external navigations out, but if
        // one slips through anyway (OEM WebView quirk, redirect chain, a
        // window.open path), back must walk the WebView history to the app —
        // never finish() the activity while the user is looking at a web page.
        val currentUrl = webView.url
        if (!onErrorPage && currentUrl != null &&
            !currentUrl.startsWith(APPASSETS_ORIGIN) && webView.canGoBack()
        ) {
            webView.goBack()
            return
        }
        if (!pageReady.get()) {
            // Boot splash / boot-error page: no renderer to probe (the
            // back-gesture keyboard dismissal still applies for free) — exit.
            finish()
            return
        }
        backProbePending = true
        webView.evaluateJavascript(
            "(function(){var b=window.__ANYBUFF_BACK__;" +
                "if(b&&b.canPop&&b.canPop()){b.pop();return 'consumed';}" +
                "return 'default';})()",
        ) { value ->
            backProbePending = false
            if (!isFinishing && !isDestroyed && (value?.contains("consumed") != true)) {
                // Nothing to navigate back to: system default. Re-dispatch
                // with this callback temporarily disabled so the system
                // default runs — never a re-entry loop.
                backCallback.isEnabled = false
                try {
                    onBackPressedDispatcher.onBackPressed()
                } finally {
                    backCallback.isEnabled = true
                }
            }
        }
    }

    private companion object {
        const val APPASSETS_HOST = "appassets.androidplatform.net"
        const val APPASSETS_ORIGIN = "https://$APPASSETS_HOST"
        const val TAG = "AnyBuffMain"
        const val MAX_RENDERER_RECREATES = 3
        const val CRASH_GUARD_WINDOW_MS = 30_000L

        /** Process-wide: set when the crash-loop guard trips, read + cleared
         * by the next activity's onCreate so it shows the error page. */
        @Volatile
        var showCrashLoopError = false
    }

    /** Renderer crash-loop guard state (see onRenderProcessGone). */
    private var rendererCrashes = 0
    private var firstRenderCrashAt = 0L
}
