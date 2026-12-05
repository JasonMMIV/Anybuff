package com.anybuff.android.bridge

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.ContentValues
import android.content.Intent
import android.net.Uri
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import android.util.Log
import android.webkit.MimeTypeMap
import android.webkit.WebView
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.FileProvider
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import com.anybuff.android.crypto.KeyVault
import com.anybuff.android.engine.EngineLog
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayInputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL

/**
 * NativeBridge — the WebView ↔ Kotlin message channel (M-B3).
 *
 * The renderer talks to `window.AnyBuff` (the WS shim). For the handful of
 * shell-only capabilities the WS shim cannot provide — SAF file/folder
 * pickers, opening external URLs, reporting the installed app version, and
 * Keystore-backed key persistence — the WebView posts messages here under
 * the channel name "__anybuff_native". See renderer host-ws.ts
 * `AnyBuffNativeBridge` for the consumer shape.
 *
 * The bridge registers an origin allowlist of exactly
 * https://appassets.androidplatform.net (the WebViewAssetLoader origin), so no
 * other origin can invoke it.
 */
class NativeBridge(
    private val activity: Activity,
    private val webView: WebView,
    private val pickFolderLauncher: ActivityResultLauncher<Uri?>,
    private val pickFilesLauncher: ActivityResultLauncher<Array<String>>,
    private val vault: KeyVault,
    private val appVersion: String,
    private val onRestartEngine: () -> Unit = {},
    /** §4.6 D1/D3: the direct-bind registry changed in a way a live host
     *  must re-spawn to see — a new/re-pointed bind (D1), or a bind removed
     *  by a copy-flow re-pick whose old mount would shadow the fresh copy
     *  (D3). MainActivity restarts only when a host is actually running. */
    private val onDirectBindChanged: () -> Unit = {},
    /** M-C3 keep-screen-on: renderer reports run in-flight transitions. */
    private val onSetRunActive: (active: Boolean) -> Unit = {},
    /** Set by MainActivity: true once the appassets page finished loading. */
    private val pageReady: java.util.concurrent.atomic.AtomicBoolean = java.util.concurrent.atomic.AtomicBoolean(false),
) {
    companion object {
        private const val TAG = "AnyBuffBridge"
        private const val OBJECT_NAME = "androidNative"
        private const val ALLOWED_ORIGIN = "https://appassets.androidplatform.net"
        private const val MAX_IMAGE_BYTES = 64L * 1024 * 1024

        /**
         * Guest path of a folder the user picked in SAF that arrived with NO
         * live pending request — the Activity/WebView was recreated while the
         * picker was open, so the page that asked for it is gone and its
         * replyProxy is dead (plan §4.0 deferred item "SAF pending 跨 navigation
         * 的 replyProxy 失效"). Kept process-wide; delivery to the freshly
         * loaded page happens either when the page becomes ready
         * (flushPendingFolder from onPageFinished) or immediately when the
         * result arrives on an already-ready page.
         */
        @Volatile
        var pendingFolderPath: String? = null
    }

    /** Pending SAF results routed by request id. */
    private val pendingFolder = mutableMapOf<Long, JavaScriptReplyProxy>()
    private val pendingFiles = mutableMapOf<Long, JavaScriptReplyProxy>()
    private var nextRequestId = 1L

    fun register() {
        WebViewCompat.addWebMessageListener(
            webView,
            OBJECT_NAME,
            setOf(ALLOWED_ORIGIN),
            object : WebViewCompat.WebMessageListener {
                override fun onPostMessage(
                    view: WebView,
                    message: WebMessageCompat,
                    sourceOrigin: Uri,
                    isMainFrame: Boolean,
                    replyProxy: JavaScriptReplyProxy,
                ) {
                    if (!isMainFrame) return
                    val data = message.data ?: return
                    handleMessage(data, replyProxy)
                }
            },
        )
    }

    private fun handleMessage(data: String, replyProxy: JavaScriptReplyProxy) {
        try {
            val msg = JSONObject(data)
            val id = msg.optLong("id", -1)
            val method = msg.optString("method")
            when (method) {
                "pickFolder" -> {
                    pendingFolder[id] = replyProxy
                    try {
                        EngineLog.append(activity, "pick: picker opening (id=$id)")
                        pickFolderLauncher.launch(null)
                    } catch (e: Exception) {
                        // Never leave the renderer's promise hanging: an
                        // unusable picker must resolve, not time out forever.
                        pendingFolder.remove(id)
                        Log.e(TAG, "pickFolder launch failed", e)
                        post(id, replyProxy) { put("ok", false); put("error", "failed to open folder picker") }
                    }
                }
                "storageStatus" -> {
                    // §4.6 direct-bind trial: the Storage tab mirrors the AFA
                    // gate (whether "Grant" still needs doing) AND the pause
                    // preference. Cheap, sync.
                    post(id, replyProxy) {
                        put("ok", true)
                        put("afaGranted", DirectAccess.isAfaGranted())
                        put("directPaused", DirectAccess.isPaused(activity))
                    }
                }
                "openStorageSettings" -> {
                    // AFA system screen (per-app toggle). The gate state is
                    // re-reported when the user comes back (onResume).
                    DirectAccess.afaSettingsIntent().let {
                        try {
                            activity.startActivity(it)
                            post(id, replyProxy) { put("ok", true) }
                        } catch (e: Exception) {
                            post(id, replyProxy) { put("ok", false); put("error", e.message ?: "could not open settings") }
                        }
                    }
                }
                "setDirectPaused" -> {
                    // §4.6 in-app off switch: the platform forbids an app from
                    // revoking its own MANAGE_EXTERNAL_STORAGE, so pausing is a
                    // preference (registry kept for resume). Mounts bake in at
                    // spawn — a live host restarts to drop/re-add them; a
                    // stopped/booting engine picks the preference up with its
                    // next spawn.
                    val paused = msg.optBoolean("paused")
                    val changed = DirectAccess.setPaused(activity, paused)
                    post(id, replyProxy) { put("ok", true); put("paused", paused) }
                    // Restart only when the mount set can actually change: a
                    // real preference flip with entries present AND AFA on —
                    // with AFA off nothing is mounted, so the toggle simply
                    // waits for the next natural spawn.
                    if (changed && DirectAccess.all(activity).isNotEmpty() && DirectAccess.isAfaGranted()) {
                        onDirectBindChanged()
                    }
                }
                "listDirectBinds" -> {
                    // §4.6 management: the panel's "In-place projects" list.
                    // `exists` marks entries whose folder vanished or is no
                    // longer reachable (File predicates collapse EACCES/ENOENT
                    // to false) so stale binds are visible for cleanup. The
                    // stats run off the main thread — FUSE I/O on SD cards.
                    val binds = DirectAccess.all(activity)
                    Thread {
                        val rows = binds.map { b ->
                            JSONObject()
                                .put("name", b.name)
                                .put("rawPath", b.rawPath)
                                .put("exists", File(b.rawPath).isDirectory)
                        }
                        post(id, replyProxy) {
                            put("ok", true)
                            put("binds", JSONArray(rows))
                        }
                    }.start()
                }
                "removeDirectBind" -> {
                    // §4.6 management: drop one entry. A live host keeps
                    // serving the old mount until a restart — unless paused,
                    // where no mount is active for it (no restart needed).
                    val name = msg.optString("name")
                    val removed = name.isNotEmpty() && DirectAccess.remove(activity, name)
                    post(id, replyProxy) { put("ok", true); put("removed", removed) }
                    if (removed && !DirectAccess.isPaused(activity)) onDirectBindChanged()
                }
                "clearDirectBinds" -> {
                    // §4.6 management: drop every entry (pause flag kept).
                    val removed = DirectAccess.clear(activity)
                    post(id, replyProxy) { put("ok", true); put("removed", removed) }
                    if (removed > 0 && !DirectAccess.isPaused(activity)) onDirectBindChanged()
                }
                "restartEngine" -> {
                    // WS-dead recovery (renderer shows the lost-connection
                    // overlay): stop + reboot the sandbox host, then the page
                    // reloads with the fresh WS URL (injectAndLoad).
                    post(id, replyProxy) { put("ok", true) }
                    onRestartEngine()
                }
                "pickFiles" -> {
                    pendingFiles[id] = replyProxy
                    try {
                        pickFilesLauncher.launch(arrayOf("*/*"))
                    } catch (e: Exception) {
                        // Same never-hang contract as pickFolder: an unusable
                        // picker must resolve, not leave the page's promise
                        // pending forever (pending entry removed on failure).
                        pendingFiles.remove(id)
                        Log.e(TAG, "pickFiles launch failed", e)
                        post(id, replyProxy) { put("ok", false); put("error", "failed to open file picker") }
                    }
                }
                "takeStagedFolder" -> {
                    // Page-mounted PULL of a staged SAF pick. The push
                    // (flushPendingFolder, from onPageFinished) can fire before
                    // the freshly (re)created page has mounted its listener —
                    // onPageFinished races React's module evaluation + mount —
                    // so a reload would silently lose the user's pick. The
                    // page therefore asks once it is actually ready to apply
                    // one. Delivery is single-shot: the holder clears HERE
                    // (the push never clears it).
                    val staged = pendingFolderPath
                    pendingFolderPath = null
                    EngineLog.append(activity, "pick: staged folder pulled (${staged ?: "none"})")
                    post(id, replyProxy) { put("path", staged ?: JSONObject.NULL) }
                }
                "openExternal" -> {
                    val url = msg.optString("url")
                    openExternal(url)
                    post(id, replyProxy) { put("ok", true) }
                }
                "getVersion" -> {
                    post(id, replyProxy) { put("version", appVersion) }
                }
                "setRunActive" -> {
                    // M-C3 keep-screen-on: the page's run lifecycle → the
                    // activity window's FLAG_KEEP_SCREEN_ON. Window-flag
                    // only (no wakelock): locking the screen or leaving the
                    // app releases it by construction — the user's explicit
                    // lock intent always wins.
                    val active = msg.optBoolean("active", false)
                    post(id, replyProxy) { put("ok", true) }
                    onSetRunActive(active)
                }
                "readEngineLog" -> {
                    // Engine diagnostics WITHOUT adb: the renderer reads the
                    // on-device ring buffer (host stdout, exits, WS events)
                    // and shows it in Settings → Engine.
                    val log = EngineLog.readTail(activity)
                    post(id, replyProxy) { put("ok", true); put("log", log) }
                }
                "logEvent" -> {
                    EngineLog.append(
                        activity,
                        "ui/${msg.optString("kind")}: ${msg.optString("detail")}",
                    )
                    post(id, replyProxy) { put("ok", true) }
                }
                "shareLog" -> {
                    // Diagnostics export: hand the FULL ring buffer (not the
                    // display tail) to the Android share sheet as a .txt file
                    // via FileProvider. The WebView clipboard is unreliable on
                    // many OEM WebViews (and <120KB text can also hit clipboard
                    // size caps) — the share sheet is the dependable export
                    // path for bug reports (M-B4 diagnostics round).
                    // The file I/O (readAll takes the EngineLog lock — the host
                    // stdout drainer appends under it, and the log is exactly
                    // busiest during a reconnect storm) runs OFF the main
                    // thread, mirroring downloadFile; the reply is posted back
                    // on the UI thread (replyProxy contract).
                    Thread {
                        val ok = shareEngineLog()
                        activity.runOnUiThread {
                            post(id, replyProxy) {
                                put("ok", ok)
                                if (!ok) put("error", "could not share the engine log")
                            }
                        }
                    }.start()
                }
                "exportConversation" -> {
                    // #8 conversation export: the renderer hands over the
                    // serialized Markdown; the shell writes it to cache/shared
                    // and offers it through the share sheet (Files/Drive/mail).
                    // The WebView has no native save dialog, and the share
                    // sheet is the dependable Android export path (same call
                    // as shareLog). File I/O runs OFF the main thread; the
                    // reply is posted back on the UI thread (replyProxy
                    // contract).
                    val content = msg.optString("content")
                    val fileName = msg.optString("filename")
                    Thread {
                        var name: String? = null
                        var error: String? = null
                        try {
                            name = exportConversation(content, fileName)
                        } catch (e: Exception) {
                            Log.e(TAG, "exportConversation failed", e)
                            EngineLog.append(activity, "export: FAILED (${e.message})")
                            error = e.message ?: "could not export the conversation"
                        }
                        val shared = name
                        val failure = error
                        activity.runOnUiThread {
                            post(id, replyProxy) {
                                put("ok", shared != null)
                                shared?.let { put("path", it) }
                                failure?.let { put("error", it) }
                            }
                        }
                    }.start()
                }
                "saveKey" -> {
                    // { providerId, apiKey } → Keystore encrypt → filesDir.
                    val providerId = msg.optString("providerId")
                    val apiKey = msg.optString("apiKey")
                    val ok = vault.saveProviderKey(providerId, apiKey)
                    // Round-10 breadcrumb: key saves used to fail with no
                    // trace — the engine log now records what landed.
                    EngineLog.append(
                        activity,
                        if (ok) "keys: saved $providerId" else "keys: save FAILED for $providerId",
                    )
                    post(id, replyProxy) { put("ok", ok) }
                }
                "deleteKey" -> {
                    val providerId = msg.optString("providerId")
                    val ok = vault.deleteProviderKey(providerId)
                    EngineLog.append(
                        activity,
                        if (ok) "keys: deleted $providerId" else "keys: delete FAILED for $providerId",
                    )
                    post(id, replyProxy) { put("ok", ok) }
                }
                "openExternalFile" -> {
                    // Gap #14 file menu "Open externally": ACTION_VIEW chooser on
                    // a FileProvider URI (read-only grant). Runs on the main
                    // thread — it only fires an intent, no I/O.
                    val result = openExternalFile(msg.optString("path"))
                    post(id, replyProxy) {
                        put("ok", result.ok)
                        result.error?.let { put("error", it) }
                    }
                }
                "downloadFile" -> {
                    // Gap #14 file menu "Download": copy into public
                    // Downloads/AnyBuff via MediaStore. The copy runs off the
                    // main thread; the reply must still be posted on the UI
                    // thread (replyProxy contract).
                    val guestPath = msg.optString("path")
                    Thread {
                        val result = downloadFile(guestPath)
                        activity.runOnUiThread {
                            post(id, replyProxy) {
                                put("ok", result.ok)
                                result.error?.let { put("error", it) }
                            }
                        }
                    }.start()
                }
                "downloadImage" -> {
                    // Markdown image lightbox download. http(s) bytes are
                    // fetched here (WebView CORS never applies) and data: URLs
                    // are decoded locally; both land in Downloads/AnyBuff via
                    // MediaStore. Network + disk I/O stay off the main thread.
                    val url = msg.optString("url")
                    val requestedName = msg.optString("filename")
                    Thread {
                        val result = downloadImage(url, requestedName)
                        activity.runOnUiThread {
                            post(id, replyProxy) {
                                put("ok", result.ok)
                                result.error?.let { put("error", it) }
                                result.path?.let { put("path", it) }
                            }
                        }
                    }.start()
                }
                else -> post(id, replyProxy) { put("ok", false); put("error", "unknown method $method") }
            }
        } catch (e: Exception) {
            Log.e(TAG, "bridge message failed", e)
        }
    }

    /* The durable provider-key store (filesDir/provider-keys.json,
     * Keystore-encrypted values) lives in KeyVault — moved there in round 10
     * so the app-process singleton SandboxManager can read the FRESH key set
     * at every host spawn without capturing an Activity. */

    /* ── SAF result delivery ─────────────────────────────────── */

    fun onFolderPicked(uri: Uri?) {
        // The request may be gone: opening DocumentsUI (a heavyweight activity)
        // frequently gets the app's activity killed and recreated on return,
        // which destroys this bridge's pending map along with the old page.
        EngineLog.append(activity, "pick: SAF result uri=${uri ?: "null"}")
        val entry = pendingFolder.entries.firstOrNull()
        if (entry != null) pendingFolder.remove(entry.key)
        val id = entry?.key ?: -1L
        val replyProxy = entry?.value
        if (entry == null) EngineLog.append(activity, "pick: no live pending request — result will be staged")

        // Keep the tree grant regardless of the direct/copy outcome (§4.6):
        // probe fallback re-picks, the Route A write-back engine, and a later
        // re-open of the same folder all reuse it. Persisted grants cap at 512
        // per app with silent LRU eviction — re-taking is always harmless.
        if (uri != null) {
            try {
                activity.contentResolver.takePersistableUriPermission(
                    uri,
                    android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION or
                        android.content.Intent.FLAG_GRANT_WRITE_URI_PERMISSION,
                )
                EngineLog.append(activity, "pick: tree grant persisted")
            } catch (e: Exception) {
                // Provider may hand a non-persistable uri — the copy flow does
                // not need the grant beyond this result anyway.
                EngineLog.append(activity, "pick: grant persist failed: ${e.message}")
            }
        }

        // The direct-bind attempt AND the copy both run OFF the main thread —
        // §4.6 item 2's probe is FUSE disk I/O (write + delete on possibly a
        // slow SD card), exactly the ANR class the copy path's thread hop was
        // added for. Single background path: direct first, copy as fallback.
        Thread {
            // §4.6 direct-bind attempt: map the tree URI to a raw path and
            // probe it. Any failure falls through to the legacy copy flow
            // with feature parity (R11 — "AFA off → copy flow, no regression").
            val direct = tryDirectBind(uri)
            if (direct.result != null) {
                deliverPick(id, replyProxy, direct.result)
                // §4.6 D1: a fresh bind is only mounted at host SPAWN time —
                // if a host already exists, restart it so the new spawn picks
                // the bind up (the staged-folder flow re-opens the project on
                // the reloaded page). Otherwise the just-picked folder is a
                // ghost path until the next natural restart.
                if (direct.bindChanged) onDirectBindChanged()
                return@Thread
            }
            val result = if (uri == null) CopyResult(null, null) else copyTreeToUpload(uri, direct.skipReason)
            if (result.error != null) {
                // Surface copy failures as a UI notice too — a failed pick must
                // never look like a silent no-op on the welcome screen.
                pushProgress("{\"phase\":\"error\",\"error\":${JSONObject.quote(result.error)}}")
            } else if (result.path != null) {
                pushProgress(progressJson("done", null, direct.skipReason))
            }
            deliverPick(id, replyProxy, result)
            // §4.6 D3: a copy that displaced a direct bind needs the same
            // host refresh as a fresh bind — until the restart, the live
            // host's old mount keeps shadowing the copy at /workspace/<name>.
            if (result.removedDirectBind) onDirectBindChanged()
        }.start()
    }

    /**
     * Deliver a pick result to the live page when possible and stage it for
     * the loaded page either way (the staged holder is the self-healing
     * fallback when the live reply is lost — round-9 discipline).
     */
    private fun deliverPick(id: Long, replyProxy: JavaScriptReplyProxy?, result: CopyResult) {
        if (replyProxy != null && postSafely(id, replyProxy, result)) {
            EngineLog.append(activity, "pick: replied live id=$id path=${result.path}")
        }
        if (result.path != null) {
            pendingFolderPath = result.path
            EngineLog.append(activity, "pick: staged ${result.path} for the loaded page")
            activity.runOnUiThread {
                if (pageReady.get()) flushPendingFolder()
            }
        }
    }

    /**
     * Result of the §4.6 direct-bind attempt for one folder pick.
     *
     * @property result the copy-free guest path when a bind was recorded,
     *   null when the legacy copy flow takes over.
     * @property skipReason machine-readable fallback reason (paused, afa-off,
     *   no-raw-mapping, raw-missing, probe-rejected, blank-name, unsafe-name,
     *   volume-root) — carried to the renderer so a copied-into-sandbox
     *   project never looks mysterious.
     * @property bindChanged true when the registry actually changed and a
     *   running host must restart to mount the new bind.
     */
    private data class DirectOutcome(
        val result: CopyResult?,
        val skipReason: String?,
        val bindChanged: Boolean,
    )

    /**
     * §4.6 item 2: try to turn a SAF tree pick into a direct bind.
     * Returns the copy-free CopyResult on success, or a skip reason for the
     * legacy copy. Every step logs its reason to the EngineLog (probe result
     * and reason are plan-mandated breadcrumbs).
     */
    private fun tryDirectBind(uri: Uri?): DirectOutcome {
        if (uri == null) return DirectOutcome(null, null, false)
        // §4.6: the pause preference gates direct access WITHOUT touching the
        // AFA permission (the platform forbids apps from revoking it).
        // Explicit user intent wins the messaging over afa-off — resuming is
        // the actionable step when both apply.
        if (DirectAccess.isPaused(activity)) {
            EngineLog.append(activity, "direct: paused — copy flow")
            return DirectOutcome(null, "paused", false)
        }
        if (!DirectAccess.isAfaGranted()) {
            EngineLog.append(activity, "direct: AFA not granted — copy flow")
            return DirectOutcome(null, "afa-off", false)
        }
        val rawPath = DirectAccess.rawPathOf(uri)
        if (rawPath == null) {
            EngineLog.append(activity, "direct: tree uri has no raw mapping (cloud provider?) — copy flow")
            return DirectOutcome(null, "no-raw-mapping", false)
        }
        val dir = File(rawPath)
        if (!dir.isDirectory) {
            EngineLog.append(activity, "direct: raw path missing ($rawPath) — copy flow")
            return DirectOutcome(null, "raw-missing", false)
        }
        val (writable, reason) = DirectAccess.probeWritable(dir)
        if (!writable) {
            EngineLog.append(activity, "direct: probe rejected $rawPath ($reason) — copy flow")
            return DirectOutcome(null, "probe-rejected", false)
        }
        // Guest project name = the folder's last segment. An empty/blank name
        // is possible (filesystem oddity) and the copy flow silently falls
        // back to "folder" for it — direct bind has no such fallback, so it
        // bails to the copy flow instead of recording a nameless entry.
        val name = dir.name.takeIf { it.isNotBlank() } ?: run {
            EngineLog.append(activity, "direct: blank folder name — copy flow")
            return DirectOutcome(null, "blank-name", false)
        }
        // Reject names that would escape the guest /workspace root.
        if (name == "." || name == ".." || name.contains('/') || name.contains('\\')) {
            EngineLog.append(activity, "direct: unsafe folder name '$name' — copy flow")
            return DirectOutcome(null, "unsafe-name", false)
        }
        // A VOLUME ROOT pick (primary storage or an SD card itself) has no
        // usable last segment: dir.name would be "0" or the volume UUID and
        // would collide with any same-named project. Whole-volume access is
        // not a trial target — the copy flow handles it (and keeps the old
        // behavior for users who pick the root out of habit).
        if (DirectAccess.isVolumeRoot(rawPath)) {
            EngineLog.append(activity, "direct: volume-root pick has no project name — copy flow")
            return DirectOutcome(null, "volume-root", false)
        }
        val changed = DirectAccess.record(activity, name, rawPath, uri.toString())
        EngineLog.append(activity, "direct: DIRECT bind '$name' ($rawPath) — copy skipped")
        pushProgress("{\"phase\":\"direct\"}")
        return DirectOutcome(CopyResult("/workspace/$name", null), null, changed)
    }

    /**
     * Push a staged SAF folder to the current page (main thread only). Called
     * from onPageFinished and from onFolderPicked when the page is already
     * ready. The renderer listens for 'anybuff:folder-pending' and applies the
     * path like a successful pickFolder (setCwd + persist).
     */
    fun flushPendingFolder() {
        val p = pendingFolderPath ?: return
        EngineLog.append(activity, "pick: flushing staged folder $p")
        val escaped = p.replace("\\", "\\\\").replace("'", "\\'").replace("\n", "\\n").replace("\r", "\\r")
        try {
            webView.evaluateJavascript(
                "window.dispatchEvent(new CustomEvent('anybuff:folder-pending', { detail: '$escaped' }));",
                null,
            )
        } catch (e: Exception) {
            // Page not in a state that can run JS (still loading / destroyed).
            // The holder is deliberately NOT cleared here: this push can also
            // land before the fresh page's React app has mounted its listener
            // (onPageFinished races module evaluation), so the only reliable
            // delivery is the page's own pull (takeStagedFolder), which is
            // also the only place that clears the holder.
            Log.w(TAG, "pending folder push failed", e)
        }
    }

    /** Reply to the live page (main thread); false when the proxy is dead. */
    private fun postSafely(id: Long, replyProxy: JavaScriptReplyProxy, result: CopyResult): Boolean {
        val latch = java.util.concurrent.CountDownLatch(1)
        val failed = java.util.concurrent.atomic.AtomicBoolean(false)
        activity.runOnUiThread {
            try {
                post(id, replyProxy) {
                    if (result.path != null) {
                        put("path", result.path)
                    } else {
                        put("path", JSONObject.NULL)
                        if (result.error != null) put("error", result.error)
                    }
                }
            } catch (e: Exception) {
                Log.w(TAG, "replyProxy postMessage failed (page likely recreated)", e)
                EngineLog.append(activity, "pick: live reply failed (${e.message})")
                failed.set(true)
            } finally {
                latch.countDown()
            }
        }
        return try {
            latch.await(5, java.util.concurrent.TimeUnit.SECONDS)
            !failed.get()
        } catch (e: InterruptedException) {
            false
        }
    }

    fun onFilesPicked(uris: List<Uri>) {
        val entry = pendingFiles.entries.firstOrNull() ?: return
        pendingFiles.remove(entry.key)
        val id = entry.key
        val replyProxy = entry.value
        // Copy OFF the main thread — mirror of the folder path (ANR comment
        // there) and downloadFile: picked attachments are arbitrary files
        // (*/* picker), so DocumentsProvider IPC + a full copy can easily
        // exceed the 5s input-dispatch ANR window on large files. The reply
        // itself must land on the UI thread (JavaScriptReplyProxy contract),
        // posted via runOnUiThread; a dead proxy (page recreated mid-copy)
        // is caught instead of crashing the launcher callback.
        Thread {
            val paths = uris.map { copyToUpload(it) }.filterNotNull()
            val failed = uris.size - paths.size
            EngineLog.append(
                activity,
                "pick: files copied ${paths.size}/${uris.size} → /upload" + (if (failed > 0) " ($failed failed)" else ""),
            )
            activity.runOnUiThread {
                try {
                    post(id, replyProxy) { put("paths", JSONArray(paths)) }
                } catch (e: Exception) {
                    Log.w(TAG, "files reply failed (page likely recreated)", e)
                    EngineLog.append(activity, "pick: files reply failed (${e.message})")
                }
            }
        }.start()
    }

    private data class CopyResult(
        val path: String?,
        val error: String?,
        /** §4.6 D3: a stale direct bind with the same name was dropped — a
         *  live host must restart to stop shadowing the fresh copy. */
        val removedDirectBind: Boolean = false,
    )

    /** JSON payload for a folder-progress event (all fields explicit). */
    private fun progressJson(phase: String, copied: Int?, directSkip: String?): String {
        val o = JSONObject().put("phase", phase)
        if (copied != null) o.put("copied", copied)
        if (directSkip != null) o.put("directSkip", directSkip)
        return o.toString()
    }

    /**
     * Push folder-import progress to the page (main thread, best-effort).
     * [detailJson] is a raw JSON object literal. The renderer listens for
     * 'anybuff:folder-progress' and surfaces it as a notice — a large project
     * can copy for minutes over DocumentsProvider IPC, and silence reads as
     * "the pick did nothing" (the exact welcome-screen complaint).
     */
    private fun pushProgress(detailJson: String) {
        activity.runOnUiThread {
            try {
                webView.evaluateJavascript(
                    "window.dispatchEvent(new CustomEvent('anybuff:folder-progress', { detail: $detailJson }));",
                    null,
                )
            } catch (_: Exception) {
                // Progress is cosmetic; never let it break the pick.
            }
        }
    }

    private fun copyTreeToUpload(uri: Uri, directSkip: String?): CopyResult = try {
        val docFile = androidx.documentfile.provider.DocumentFile.fromTreeUri(activity, uri)
            ?: return CopyResult(null, "could not open the selected folder")
        val name = docFile.name ?: "folder"
        // A picked FOLDER becomes a project workspace: it must live under the
        // dir ProotRunner binds at /workspace (filesDir/workspaces/workspace),
        // and the returned path must be the GUEST path — a host-absolute
        // /data/user/0/... path does not exist inside the chrooted host.
        val destRoot = File(activity.filesDir, "workspaces/workspace").apply { mkdirs() }
        val dest = File(destRoot, name)
        if (dest.exists()) dest.deleteRecursively()
        EngineLog.append(activity, "pick: copying '$name' → /workspace/$name")
        pushProgress(progressJson("copying", 0, directSkip))
        val copied = intArrayOf(0)
        copyDocTree(docFile, dest, copied, directSkip)
        // §4.6 D3: drop any stale direct bind with this name. A LIVE host
        // keeps serving its old mount (direct binds are nested after the
        // base /workspace mount and win), and the next spawn would re-mount
        // the raw folder OVER this fresh copy — the caller restarts the
        // host when an entry was actually removed (removedDirectBind).
        // EXCEPTION — picks made while direct access is PAUSED keep the
        // registration: pause is a temporary, user-reversible override
        // ("resume brings the projects back without a re-pick"), so a paused
        // copy must not silently convert the project; the resume restart
        // remounts the raw folder over this copy (documented orphan-copy
        // behavior).
        val unbound = if (directSkip == "paused") false else DirectAccess.remove(activity, name)
        EngineLog.append(
            activity,
            "pick: copy done ${copied[0]} files → /workspace/$name" +
                (if (unbound) " (stale direct bind removed)" else ""),
        )
        CopyResult("/workspace/$name", null, unbound)
    } catch (e: Exception) {
        Log.e(TAG, "copyTreeToUpload failed", e)
        EngineLog.append(activity, "pick: copy FAILED: ${e.message}")
        CopyResult(null, e.message ?: "could not copy the selected folder")
    }

    private fun copyDocTree(
        doc: androidx.documentfile.provider.DocumentFile,
        dest: File,
        copied: IntArray,
        directSkip: String?,
    ) {
        dest.mkdirs()
        doc.listFiles().forEach { child ->
            val out = File(dest, child.name ?: return@forEach)
            if (child.isDirectory) copyDocTree(child, out, copied, directSkip)
            else {
                activity.contentResolver.openInputStream(child.uri)?.use { input ->
                    out.outputStream().use { input.copyTo(it) }
                }
                copied[0]++
                if (copied[0] % 100 == 0) {
                    pushProgress(progressJson("copying", copied[0], directSkip))
                }
            }
        }
    }

    private fun copyToUpload(uri: Uri): String? = try {
        val name = queryDisplayName(uri) ?: "upload_${System.currentTimeMillis()}"
        // Picked FILES are agent attachments: copy under the dir ProotRunner
        // binds at /upload (filesDir/workspaces/upload) and return the GUEST
        // path, which is what the sandboxed host can actually read.
        val destRoot = File(activity.filesDir, "workspaces/upload").apply { mkdirs() }
        val dest = File(destRoot, name)
        activity.contentResolver.openInputStream(uri)?.use { input ->
            dest.outputStream().use { input.copyTo(it) }
        }
        "/upload/$name"
    } catch (e: Exception) {
        Log.e(TAG, "copyToUpload failed", e)
        null
    }

    private fun queryDisplayName(uri: Uri): String? = try {
        activity.contentResolver.query(
            uri, arrayOf(android.provider.OpenableColumns.DISPLAY_NAME), null, null, null,
        )?.use { c ->
            if (c.moveToFirst()) c.getString(0) else null
        }
    } catch (e: Exception) {
        null
    }

    /* ── Gap #14 file actions (menu: Open externally / Download) ─────────── */

    /** Result of a native file action (open externally / download). */
    private data class FileActionResult(val ok: Boolean, val error: String? = null, val path: String? = null)

    /**
     * Map a GUEST path (what the renderer/host sees inside proot — e.g.
     * /workspace/Proj/src/a.ts) to the host file on disk. ProotRunner binds
     * filesDir/workspaces/{workspace,upload,skills} at /workspace, /upload and
     * /skills; the host-absolute /data/user/0/... path does not exist inside
     * the chroot and vice versa.
     */
    private fun guestToHost(guestPath: String): File? {
        // §4.6 D2: a direct-bound project's files live at their REAL storage
        // location (the proot bind maps /workspace/<name> → raw path), not
        // under filesDir — consult the bind registry before falling back to
        // the copied-workspace roots.
        if (guestPath.startsWith("/workspace/")) {
            val rest = guestPath.removePrefix("/workspace/")
            val name = rest.substringBefore('/')
            val bind = if (name.isEmpty()) null else DirectAccess.forName(activity, name)
            if (bind != null) {
                val remainder = rest.substringAfter('/', "")
                return if (remainder.isEmpty()) File(bind.rawPath) else File(bind.rawPath, remainder)
            }
        }
        val roots = listOf(
            "/workspace/" to File(activity.filesDir, "workspaces/workspace"),
            "/upload/" to File(activity.filesDir, "workspaces/upload"),
            "/skills/" to File(activity.filesDir, "workspaces/skills"),
        )
        for ((prefix, hostDir) in roots) {
            if (guestPath.startsWith(prefix)) return File(hostDir, guestPath.removePrefix(prefix))
        }
        return null
    }

    /** MIME by file name — system map first, then AnyBuff fallbacks it misses. */
    private fun mimeFor(fileName: String): String? {
        val ext = fileName.substringAfterLast('.', "").lowercase()
        val system = if (ext.isEmpty()) null else MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext)
        if (system != null) return system
        return when (ext) {
            "svg" -> "image/svg+xml"
            "md", "markdown" -> "text/markdown"
            "ts", "tsx", "jsx", "mjs", "cjs" -> "text/plain"
            else -> null
        }
    }

    /**
     * Open a sandbox file with an external app (FileProvider + ACTION_VIEW
     * chooser). The grant is read-only — external apps can never mutate the
     * workspace through this URI.
     */
    private fun openExternalFile(guestPath: String): FileActionResult {
        val file = guestToHost(guestPath)
        if (file == null || !file.isFile) {
            EngineLog.append(activity, "file: openExternal rejected guest path $guestPath")
            return FileActionResult(false, "file does not exist")
        }
        val uri = FileProvider.getUriForFile(activity, activity.packageName + ".fileprovider", file)
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, mimeFor(file.name) ?: "application/octet-stream")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        return try {
            activity.startActivity(Intent.createChooser(intent, "Open with"))
            EngineLog.append(activity, "file: ACTION_VIEW ${file.name} ($guestPath)")
            FileActionResult(true)
        } catch (e: ActivityNotFoundException) {
            EngineLog.append(activity, "file: no app handles ${file.name}")
            FileActionResult(false, "no app on this device can open ${file.name}")
        } catch (e: Exception) {
            Log.e(TAG, "openExternalFile failed", e)
            EngineLog.append(activity, "file: openExternal FAILED ${file.name} (${e.message})")
            FileActionResult(false, e.message ?: "could not open the file")
        }
    }

    /**
     * Hand the full engine diagnostics log (EngineLog ring buffer, main +
     * rotation tail — NOT the trimmed display tail) to the Android share
     * sheet as anybuff-engine-log.txt. Caller runs this off the main thread
     * (readAll holds the EngineLog lock; writeText is ~640KB of disk I/O) —
     * startActivity + createChooser are safe from any thread.
     */
    private fun shareEngineLog(): Boolean = try {
        val log = EngineLog.readAll(activity)
        val dir = File(activity.cacheDir, "shared").apply { mkdirs() }
        val out = File(dir, "anybuff-engine-log.txt")
        out.writeText(log)
        val uri = FileProvider.getUriForFile(activity, activity.packageName + ".fileprovider", out)
        val send = Intent(Intent.ACTION_SEND).apply {
            type = "text/plain"
            putExtra(Intent.EXTRA_STREAM, uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        // Belt-and-suspenders for OEM chooser quirks: propagate the grant
        // flag onto the chooser intent too (modern Android copies it from
        // the target, but some OEM variants have broken that plumbing).
        val chooser = Intent.createChooser(send, "Share engine log")
        chooser.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        activity.startActivity(chooser)
        EngineLog.append(activity, "log: shared engine log (${log.length} chars)")
        true
    } catch (e: Exception) {
        Log.e(TAG, "shareEngineLog failed", e)
        EngineLog.append(activity, "log: share FAILED (${e.message})")
        false
    }

    /**
     * #8 conversation export (Android): write the renderer's Markdown into
     * cache/shared/<name> and hand it to the share sheet, where the user picks
     * where it goes (Files, Drive, mail, another agent…). Caller runs this off
     * the main thread; startActivity + createChooser are safe from any thread.
     * Returns the sanitized file name that was shared.
     */
    private fun exportConversation(content: String, requestedName: String): String {
        if (content.isBlank()) throw IllegalArgumentException("nothing to export")
        val name = safeExportName(requestedName)
        val dir = File(activity.cacheDir, "shared").apply { mkdirs() }
        val out = File(dir, name)
        out.writeText(content, Charsets.UTF_8)
        val uri = FileProvider.getUriForFile(activity, activity.packageName + ".fileprovider", out)
        val send = Intent(Intent.ACTION_SEND).apply {
            // text/plain (not text/markdown): the share sheet only lists apps
            // whose intent filters match the type, and many note/mail targets
            // declare text/plain only. The .md extension still carries the
            // format, and the payload is plain readable Markdown either way.
            type = "text/plain"
            putExtra(Intent.EXTRA_STREAM, uri)
            putExtra(Intent.EXTRA_SUBJECT, name)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        // Belt-and-suspenders for OEM chooser quirks (see shareEngineLog).
        val chooser = Intent.createChooser(send, "Export conversation")
        chooser.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        activity.startActivity(chooser)
        EngineLog.append(activity, "export: shared conversation $name (${content.length} chars)")
        return name
    }

    /**
     * Keep the renderer's suggested name usable in a FileProvider URI and on
     * FAT/Documents providers: strip path separators + reserved characters,
     * collapse whitespace, cap the stem and always end in `.md`.
     */
    private fun safeExportName(raw: String): String {
        val cleaned = raw
            .replace(Regex("[\\\\/:*?\"<>|\\u0000-\\u001f]"), " ")
            .replace(Regex("\\s+"), " ")
            .trim()
        val stem = cleaned
            .removeSuffix(".md")
            .removeSuffix(".MD")
            .ifBlank { "anybuff-conversation" }
        return stem.take(80) + ".md"
    }

    /**
     * Copy a sandbox file into the device's public Downloads/AnyBuff folder
     * (MediaStore — no storage permission needed on modern Android). The file
     * lands in the system Files app, visible to the user.
     */
    private fun downloadFile(guestPath: String): FileActionResult {
        val file = guestToHost(guestPath)
        if (file == null || !file.isFile) {
            EngineLog.append(activity, "file: download rejected guest path $guestPath")
            return FileActionResult(false, "file does not exist")
        }
        return try {
            val values = ContentValues().apply {
                put(MediaStore.MediaColumns.DISPLAY_NAME, file.name)
                put(MediaStore.MediaColumns.MIME_TYPE, mimeFor(file.name) ?: "application/octet-stream")
                put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/AnyBuff")
                put(MediaStore.MediaColumns.IS_PENDING, 1)
            }
            val uri = activity.contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                ?: return FileActionResult(false, "could not write to Downloads")
            try {
                activity.contentResolver.openOutputStream(uri)?.use { out ->
                    file.inputStream().use { input -> input.copyTo(out) }
                } ?: throw IllegalStateException("could not open Downloads output")
            } catch (e: Exception) {
                // Clean up the pending row — a failed copy must never leave an
                // invisible IS_PENDING=1 orphan behind in MediaStore.
                try {
                    activity.contentResolver.delete(uri, null, null)
                } catch (_: Exception) {
                    // best-effort cleanup
                }
                throw e
            }
            values.clear()
            values.put(MediaStore.MediaColumns.IS_PENDING, 0)
            activity.contentResolver.update(uri, values, null, null)
            EngineLog.append(activity, "file: downloaded ${file.name} → Downloads/AnyBuff ($guestPath)")
            FileActionResult(true)
        } catch (e: Exception) {
            Log.e(TAG, "downloadFile failed", e)
            EngineLog.append(activity, "file: download FAILED ${file.name} (${e.message})")
            FileActionResult(false, e.message ?: "could not save the file")
        }
    }

    /**
     * Markdown image lightbox download: accept http(s) or data: sources.
     * Remote bytes are fetched HERE (WebView CORS never applies) and both
     * routes stream into Downloads/AnyBuff via MediaStore. A 64 MB cap keeps
     * a runaway URL from filling internal storage; the partially inserted
     * MediaStore row is deleted when the copy fails.
     */
    private fun downloadImage(source: String, requestedName: String): FileActionResult {
        if (source.isBlank()) return FileActionResult(false, "no image to save")
        return try {
            if (source.startsWith("data:", ignoreCase = true)) {
                val comma = source.indexOf(',')
                if (comma < 0) throw IllegalArgumentException("invalid data URL")
                val meta = source.substring(5, comma)
                val mime = meta.substringBefore(';').trim().ifBlank { "image/png" }
                val encoded = source.substring(comma + 1)
                val bytes = if (meta.contains(";base64", ignoreCase = true)) {
                    Base64.decode(encoded, Base64.DEFAULT)
                } else {
                    Uri.decode(encoded).toByteArray(Charsets.UTF_8)
                }
                if (bytes.isEmpty()) throw IOException("the image is empty")
                if (bytes.size.toLong() > MAX_IMAGE_BYTES) {
                    throw IOException("the image is too large (64 MB limit)")
                }
                saveImageToDownloads(
                    requestedName,
                    mime,
                    ByteArrayInputStream(bytes),
                    bytes.copyOf(minOf(bytes.size, 512)),
                )
            } else {
                val scheme = try {
                    Uri.parse(source).scheme?.lowercase()
                } catch (e: Exception) {
                    null
                }
                if (scheme != "http" && scheme != "https") {
                    return FileActionResult(false, "only http(s) or data image URLs can be downloaded")
                }
                val connection = URL(source).openConnection() as HttpURLConnection
                connection.instanceFollowRedirects = true
                connection.connectTimeout = 15_000
                connection.readTimeout = 30_000
                connection.setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android) AnyBuff")
                connection.setRequestProperty("Accept", "image/*,*/*;q=0.8")
                try {
                    val status = connection.responseCode
                    if (status !in 200..299) throw IOException("image download failed (HTTP $status)")
                    val mime = connection.contentType
                        ?.substringBefore(';')
                        ?.trim()
                        ?.takeIf { it.isNotEmpty() }
                    if (mime != null && mime.startsWith("text/", ignoreCase = true)) {
                        throw IOException("the URL did not return an image")
                    }
                    BufferedInputStream(connection.inputStream).use { input ->
                        input.mark(512)
                        val head = ByteArray(512)
                        val headLength = input.read(head)
                        input.reset()
                        saveImageToDownloads(
                            requestedName,
                            mime,
                            input,
                            if (headLength > 0) head.copyOf(headLength) else ByteArray(0),
                        )
                    }
                } finally {
                    connection.disconnect()
                }
            }
        } catch (e: Exception) {
            Log.e(TAG, "downloadImage failed", e)
            EngineLog.append(activity, "file: image download FAILED (${e.message})")
            FileActionResult(false, e.message ?: "could not save the image")
        }
    }

    private fun saveImageToDownloads(
        requestedName: String,
        declaredMime: String?,
        input: InputStream,
        head: ByteArray,
    ): FileActionResult {
        val knownMime = declaredMime
            ?.takeIf { it.startsWith("image/", ignoreCase = true) }
            ?: mimeFor(requestedName)
        val extension = imageExtensionForMime(knownMime) ?: sniffImageExtension(head) ?: ".png"
        val name = safeImageName(requestedName, extension)
        // Re-derive from the final name: an extensionless request corrected by
        // magic bytes must report the matching MIME to MediaStore.
        val mime = knownMime ?: mimeFor(name) ?: "image/png"
        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, name)
            put(MediaStore.MediaColumns.MIME_TYPE, mime)
            put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/AnyBuff")
            put(MediaStore.MediaColumns.IS_PENDING, 1)
        }
        val uri = activity.contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
            ?: return FileActionResult(false, "could not write to Downloads")
        var total = 0L
        try {
            activity.contentResolver.openOutputStream(uri)?.use { output ->
                val buffer = ByteArray(16 * 1024)
                while (true) {
                    val read = input.read(buffer)
                    if (read < 0) break
                    total += read
                    if (total > MAX_IMAGE_BYTES) {
                        throw IOException("the image is too large (64 MB limit)")
                    }
                    output.write(buffer, 0, read)
                }
            } ?: throw IOException("could not open Downloads output")
            if (total == 0L) throw IOException("the image is empty")
        } catch (e: Exception) {
            // Never leave an invisible IS_PENDING=1 orphan behind.
            try {
                activity.contentResolver.delete(uri, null, null)
            } catch (_: Exception) {
                // best-effort cleanup
            }
            throw e
        }
        values.clear()
        values.put(MediaStore.MediaColumns.IS_PENDING, 0)
        activity.contentResolver.update(uri, values, null, null)
        EngineLog.append(activity, "file: image downloaded $name → Downloads/AnyBuff ($total bytes)")
        return FileActionResult(true, path = "Downloads/AnyBuff/$name")
    }

    private fun imageExtensionForMime(mime: String?): String? = when (mime?.lowercase()?.substringBefore(';')?.trim()) {
        "image/png" -> ".png"
        "image/jpeg", "image/jpg" -> ".jpg"
        "image/gif" -> ".gif"
        "image/webp" -> ".webp"
        "image/avif" -> ".avif"
        "image/svg+xml" -> ".svg"
        "image/bmp" -> ".bmp"
        "image/x-icon", "image/vnd.microsoft.icon" -> ".ico"
        "image/tiff" -> ".tiff"
        "image/heic" -> ".heic"
        "image/heif" -> ".heif"
        else -> null
    }

    private fun sniffImageExtension(head: ByteArray): String? {
        fun byteAt(index: Int): Int = head[index].toInt() and 0xff
        if (head.size >= 8 && byteAt(0) == 0x89 && byteAt(1) == 0x50 && byteAt(2) == 0x4e && byteAt(3) == 0x47) return ".png"
        if (head.size >= 3 && byteAt(0) == 0xff && byteAt(1) == 0xd8 && byteAt(2) == 0xff) return ".jpg"
        if (head.size >= 6 && String(head, 0, 3, Charsets.US_ASCII) == "GIF") return ".gif"
        if (head.size >= 12 &&
            String(head, 0, 4, Charsets.US_ASCII) == "RIFF" &&
            String(head, 8, 4, Charsets.US_ASCII) == "WEBP"
        ) {
            return ".webp"
        }
        if (head.size >= 2 && byteAt(0) == 0x42 && byteAt(1) == 0x4d) return ".bmp"
        if (head.size >= 4 && byteAt(0) == 0 && byteAt(1) == 0 && byteAt(2) == 1 && byteAt(3) == 0) return ".ico"
        val text = String(head, 0, minOf(head.size, 512), Charsets.UTF_8).trimStart().lowercase()
        if (text.startsWith("<?xml") || text.startsWith("<svg")) return ".svg"
        return null
    }

    private fun safeImageName(raw: String, extension: String): String {
        val cleaned = raw
            .replace(Regex("[\\\\/:*?\"<>|\\u0000-\\u001f]"), " ")
            .replace(Regex("\\s+"), " ")
            .trim()
            .ifBlank { "image" }
        val knownExtension = Regex(
            "\\.(png|jpe?g|gif|webp|avif|svg|bmp|ico|tiff?|heic|heif)$",
            RegexOption.IGNORE_CASE,
        )
        if (knownExtension.containsMatchIn(cleaned)) return cleaned.take(120)
        return cleaned.take(116) + extension
    }

    private fun openExternal(url: String) {
        // Only http(s) — never allow renderer content (model output, links) to
        // reach file:/intent:/… handlers on the device.
        val parsed = try {
            Uri.parse(url)
        } catch (e: Exception) {
            null
        }
        val scheme = parsed?.scheme?.lowercase()
        if (scheme != "http" && scheme != "https") {
            Log.w(TAG, "openExternal rejected non-http(s) url: $url")
            return
        }
        try {
            activity.startActivity(Intent(Intent.ACTION_VIEW, parsed))
        } catch (e: Exception) {
            Log.w(TAG, "no handler for $url", e)
        }
    }

    /* ── reply helper ────────────────────────────────────────── */

    private fun post(id: Long, replyProxy: JavaScriptReplyProxy, fill: JSONObject.() -> Unit) {
        val obj = JSONObject()
        if (id >= 0) obj.put("id", id)
        obj.fill()
        replyProxy.postMessage(obj.toString())
    }

    /**
     * The JS the WS shim expects — a bridge that returns Promises.
     *
     * [systemTheme] ("dark"|"light", round 12) is the TRUE system uiMode at
     * page-load time: the WebView's prefers-color-scheme media query is
     * derived from the hosting Activity theme's android:isLightTheme
     * attribute — not from the system uiMode — and stays frozen once the
     * theme is applied (Chromium aw_dark_mode.cc / DarkModeHelper.java), so
     * the shell supplies the renderer's 'system' mode itself. MainActivity
     * pushes later dark-mode toggles as 'anybuff:system-theme-change' DOM
     * events.
     */
    fun bootstrapJs(wsUrl: String, systemTheme: String = "light"): String {
        // The renderer's createWsAnyBuff reads __ANYBUFF_NATIVE__ (host-ws.ts)
        // for pickFolder/pickFiles/openExternal/getVersion/restartEngine. This
        // exposes that object backed by the message channel.
        val escapedWs = wsUrl.replace("\\", "\\\\").replace("'", "\\'")
        return """
        (function () {
          const send = (method, payload) =>
            new Promise((resolve) => {
              const id = Math.floor(Math.random() * 1e9);
              // Replies from JavaScriptReplyProxy.postMessage are delivered to
              // the injected object's OWN onmessage/addEventListener('message')
              // — they are NEVER dispatched as DOM 'message' events on window
              // (the WebMessageListener channel lives outside Blink's event
              // machinery; see androidx.webkit WebViewCompat#addWebMessageListener
              // javadoc and components/js_injection/renderer/js_binding.cc).
              // The old window.addEventListener here never fired: the picker
              // opened and the copy succeeded, but the reply was silently
              // dropped and the awaiting pickFolder() promise hung forever —
              // the "selected a folder, UI still shows no project" bug.
              const handler = (ev) => {
                let msg;
                try { msg = JSON.parse(ev.data); } catch (e) { return; }
                if (!msg || msg.id !== id) return;
                try { androidNative.removeEventListener('message', handler); } catch (e) {}
                // Diagnostic breadcrumb (logged on the MATCHED reply only, so
                // concurrent sends cannot mislabel it): confirms bridge replies
                // reach the page — the round-9 bug made every one of these silent.
                try { androidNative.postMessage(JSON.stringify({ method: 'logEvent', kind: 'bridge', detail: 'reply ' + method + ' id=' + id })); } catch (e) {}
                resolve(msg);
              };
              androidNative.addEventListener('message', handler);
              androidNative.postMessage(JSON.stringify(Object.assign({ id, method }, payload || {})));
            });
          window.__ANYBUFF_WS_URL__ = '$escapedWs';
          window.__ANYBUFF_APP_VERSION__ = '$appVersion';
          window.__ANYBUFF_SYSTEM_THEME__ = '$systemTheme';
          // M-C2 附帶工作項 (gap #1): enables the About-tab update check in
          // the shared renderer's host-ws shim (version compare + open the
          // matching APK release page). __ANYBUFF_UPDATE_APK_FILTER__ opts the
          // check into the APK-asset filter — only releases carrying a .apk
          // asset count as newer, so desktop-only releases can never mislead
          // the side-loaded app.
          window.__ANYBUFF_UPDATE_REPO__ = 'JasonMMIV/Anybuff';
          window.__ANYBUFF_UPDATE_APK_FILTER__ = true;
          // §4.6 direct-bind trial: capability flag for the renderer's Storage
          // settings section. The live gate state arrives via
          // 'anybuff:storage-gate' DOM events (pushed from onResume), so the
          // tab never goes stale after the user returns from system settings.
          window.__ANYBUFF_AFA_SUPPORTED__ = true;
          window.__ANYBUFF_NATIVE__ = {
            pickFolder: () => send('pickFolder').then(r => (r.error ? Promise.reject(new Error(r.error)) : r.path || null)),
            pickFiles: () => send('pickFiles').then(r => r.paths || []),
            openExternal: (url) => { androidNative.postMessage(JSON.stringify({ method: 'openExternal', url })); },
            getVersion: () => send('getVersion').then(r => r.version),
            restartEngine: () => { androidNative.postMessage(JSON.stringify({ method: 'restartEngine' })); },
            // M-C3 keep-screen-on: run in-flight transitions keep the screen
            // on for the run's duration (activity window flag — locking the
            // screen always wins). Fire-and-forget; no reply expected.
            setRunActive: (active) => { try { androidNative.postMessage(JSON.stringify({ method: 'setRunActive', active: !!active })); } catch (e) {} },
            readEngineLog: () => send('readEngineLog').then(r => r.log || ''),
            takeStagedFolder: () => send('takeStagedFolder').then(r => r.path || null),
            // §4.6 direct-bind trial: AFA gate mirror + pause preference +
            // system settings hop.
            storageStatus: () => send('storageStatus').then(r => ({ ok: r.ok !== false, afaGranted: !!r.afaGranted, directPaused: !!r.directPaused })),
            openStorageSettings: () => send('openStorageSettings').then(r => ({ ok: r.ok !== false, error: r.error || null })),
            // §4.6 in-app off switch + registry management: mutations apply
            // immediately — a live host restarts via the same direct-bind
            // activation path, the page then reloads with fresh state.
            setDirectPaused: (paused) => send('setDirectPaused', { paused: !!paused }).then(r => ({ ok: r.ok !== false })),
            listDirectBinds: () => send('listDirectBinds').then(r => ({ ok: r.ok !== false, binds: Array.isArray(r.binds) ? r.binds : [] })),
            removeDirectBind: (name) => send('removeDirectBind', { name: String(name || '') }).then(r => ({ ok: r.ok !== false, removed: !!r.removed })),
            clearDirectBinds: () => send('clearDirectBinds').then(r => ({ ok: r.ok !== false, removed: r.removed || 0 })),
            logEvent: (kind, detail) => { try { androidNative.postMessage(JSON.stringify({ method: 'logEvent', kind: String(kind || ''), detail: String(detail || '') })); } catch (e) {} },
            // saveKey/deleteKey hand a freshly-typed key to the shell for
            // Keystore storage (same transient renderer→native crossing the
            // desktop IPC does). Stored keys are NEVER readable back by the
            // page (§2.2 — the host rehydrates from Keystore at boot).
            saveKey: (providerId, apiKey) => send('saveKey', { providerId, apiKey }).then(r => r.ok),
            deleteKey: (providerId) => send('deleteKey', { providerId }).then(r => r.ok),
            // Gap #14 file actions — sandbox GUEST paths; the shell maps them
            // to host files (FileProvider ACTION_VIEW / MediaStore Downloads).
            openExternalFile: (path) => send('openExternalFile', { path }).then(r => ({ ok: r.ok !== false, error: r.error || null })),
            downloadFile: (path) => send('downloadFile', { path }).then(r => ({ ok: r.ok !== false, error: r.error || null })),
            // Markdown image lightbox: the shell fetches http(s) itself (no
            // WebView CORS) or decodes data: URLs, then writes Downloads/AnyBuff.
            downloadImage: (imageUrl, filename) => send('downloadImage', { url: String(imageUrl || ''), filename: String(filename || '') }).then(r => ({ ok: r.ok !== false, canceled: false, path: r.path || null, error: r.error || null })),
            // Diagnostics export: full engine log → Android share sheet (.txt).
            shareEngineLog: () => send('shareLog').then(r => ({ ok: r.ok !== false, error: r.error || null })),
            // #8 conversation export: Markdown → cache/shared → share sheet.
            exportConversation: (content, filename) => send('exportConversation', { content: String(content || ''), filename: String(filename || '') }).then(r => ({ ok: r.ok !== false, path: r.path || null, error: r.error || null })),
          };
        })();
        """.trimIndent()
    }
}
