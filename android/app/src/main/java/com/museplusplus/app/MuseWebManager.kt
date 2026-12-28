package com.museplusplus.app

import android.annotation.SuppressLint
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.view.View
import android.webkit.ConsoleMessage
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.ConcurrentHashMap
import kotlin.coroutines.resume

/**
 * Android 多账号 Muse 网页管理器：
 * 优先使用 AndroidX WebKit MULTI_PROFILE 实现每个账号独立的 Cookie / LocalStorage 隔离
 */
class MuseWebManager(
    private val context: Context,
    private val bgContainer: FrameLayout,
    private val fgContainer: FrameLayout,
    private val store: Store,
    private val emit: (channel: String, payload: JSONObject) -> Unit,
    private val onForegroundChanged: (museId: String?, title: String?) -> Unit
) {
    private val mainHandler = Handler(Looper.getMainLooper())
    private val webViews = ConcurrentHashMap<String, WebView>()
    private val mutexes = ConcurrentHashMap<String, Mutex>()
    private val syncMutexes = ConcurrentHashMap<String, Mutex>()
    private val busySet = ConcurrentHashMap.newKeySet<String>()
    private var currentForegroundId: String? = null

    val multiProfileSupported: Boolean by lazy {
        try {
            WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)
        } catch (_: Exception) {
            false
        }
    }

    fun isBusy(museId: String): Boolean = busySet.contains(museId)
    fun isLoaded(museId: String): Boolean = webViews.containsKey(museId)
    fun foregroundId(): String? = currentForegroundId

    private fun cookieManagerFor(museId: String): CookieManager {
        if (multiProfileSupported) {
            try {
                val muse = store.getMuse(museId)
                val pName = muse?.optString("profileName").orEmpty().ifEmpty { "muse_$museId" }
                val profile = ProfileStore.getInstance().getOrCreateProfile(pName)
                return profile.cookieManager
            } catch (_: Exception) {}
        }
        return CookieManager.getInstance()
    }

    @SuppressLint("SetJavaScriptEnabled")
    suspend fun ensureWebView(museId: String): WebView = withContext(Dispatchers.Main) {
        webViews[museId]?.let { return@withContext it }
        val muse = store.getMuse(museId) ?: throw IllegalArgumentException("Muse 不存在")
        val wv = WebView(context)

        // 必须在加载任何网页之前设置独立 Profile，确保账号隔离
        if (multiProfileSupported) {
            val pName = muse.optString("profileName").ifEmpty { "muse_$museId" }
            try {
                ProfileStore.getInstance().getOrCreateProfile(pName)
                WebViewCompat.setProfile(wv, pName)
            } catch (_: Exception) {}
        }

        val cm = cookieManagerFor(museId)
        cm.setAcceptCookie(true)
        cm.setAcceptThirdPartyCookies(wv, true)

        wv.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            useWideViewPort = true
            loadWithOverviewMode = true
            setSupportMultipleWindows(false)
            // 去掉 "; wv" 标记避免部分站点拦截手机端登录
            userAgentString = userAgentString.replace("; wv", "").replace(Regex("Version/\\S+\\s"), "")
        }

        wv.addJavascriptInterface(object {
            @JavascriptInterface
            fun onPicked(json: String) {
                try {
                    val data = JSONObject(json)
                    data.put("museId", museId)
                    emit("muse:picked", data)
                } catch (_: Exception) {}
            }

            @JavascriptInterface
            fun onUsagePayload(kind: String, raw: String) {
                if (raw.isBlank()) return
                try {
                    val usageInfo = if (kind == "net") {
                        MuseProfile.extractFromNetworkText(raw).first
                    } else {
                        MuseProfile.parseUsageText(raw)
                    }
                    if (usageInfo != null && usageInfo.optString("text").isNotEmpty()) {
                        applyUsagePatch(museId, usageInfo, if (kind == "net") "network" else "dom")
                    }
                } catch (_: Exception) {}
            }
        }, "MuseppPickerBridge")

        wv.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean = false

            override fun onPageFinished(view: WebView?, url: String?) {
                // 若存在桌面端迁移包导出的待注入 localStorage，按 origin 一次性写入并重载（先删后写防死循环）
                if (!url.isNullOrBlank()) {
                    val pendingFile = store.pendingLocalStorageFile(museId)
                    if (pendingFile.exists()) {
                        try {
                            val parsed = URL(url)
                            val origin = buildString {
                                append(parsed.protocol).append("://").append(parsed.host)
                                val defaultPort = if (parsed.protocol == "https") 443 else 80
                                if (parsed.port != -1 && parsed.port != defaultPort) append(":").append(parsed.port)
                            }
                            val allOrigins = JSONObject(pendingFile.readText(Charsets.UTF_8))
                            val kv = allOrigins.optJSONObject(origin)
                            if (kv != null && kv.length() > 0) {
                                allOrigins.remove(origin)
                                if (allOrigins.length() == 0) {
                                    pendingFile.delete()
                                } else {
                                    pendingFile.writeText(allOrigins.toString(), Charsets.UTF_8)
                                }
                                val injectJs = "(function(){try{var d=" + kv.toString() + ";Object.keys(d).forEach(function(k){try{window.localStorage.setItem(k,d[k]);}catch(e){}});}catch(e){}return 'ok';})()"
                                view?.evaluateJavascript(injectJs) {
                                    view.reload()
                                }
                                return
                            }
                        } catch (_: Exception) {
                            try { pendingFile.delete() } catch (_: Exception) {}
                        }
                    }
                }
                emit("muse:status", JSONObject().put("museId", museId).put("loaded", true))
                mainHandler.postDelayed({ syncProfileAsync(museId, false) }, 2000)
                mainHandler.postDelayed({
                    val m = store.getMuse(museId)
                    val needProbe = m != null && m.optString("usageText").isEmpty() && currentForegroundId != museId
                    syncProfileAsync(museId, needProbe)
                }, 6000)
            }
        }
        wv.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(consoleMessage: ConsoleMessage?): Boolean {
                val msg = consoleMessage?.message() ?: return false
                if (msg.startsWith("__MUSEPP_PICK__")) {
                    try {
                        val data = JSONObject(msg.removePrefix("__MUSEPP_PICK__"))
                        data.put("museId", museId)
                        emit("muse:picked", data)
                    } catch (_: Exception) {}
                    return true
                }
                return false
            }
        }

        val lp = FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT,
            FrameLayout.LayoutParams.MATCH_PARENT
        )
        bgContainer.addView(wv, lp)
        webViews[museId] = wv
        wv.loadUrl(muse.optString("url", "https://muse.ai/"))
        wv
    }

    suspend fun show(museId: String) = withContext(Dispatchers.Main) {
        val wv = ensureWebView(museId)
        val muse = store.getMuse(museId)
        // 如果当前已有前台网页，先放回后台
        currentForegroundId?.let { prevId ->
            if (prevId != museId) moveToBackground(prevId)
        }
        (wv.parent as? FrameLayout)?.removeView(wv)
        fgContainer.removeAllViews()
        fgContainer.addView(
            wv,
            FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
        )
        fgContainer.visibility = View.VISIBLE
        currentForegroundId = museId
        onForegroundChanged(museId, "${muse?.optString("name", "Muse")} · 网页")
    }

    private fun moveToBackground(museId: String) {
        val wv = webViews[museId] ?: return
        (wv.parent as? FrameLayout)?.removeView(wv)
        bgContainer.addView(
            wv,
            FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
        )
    }

    fun hideForeground() {
        mainHandler.post {
            currentForegroundId?.let { moveToBackground(it) }
            fgContainer.removeAllViews()
            fgContainer.visibility = View.GONE
            currentForegroundId = null
            onForegroundChanged(null, null)
        }
    }

    fun reload(museId: String, url: String? = null) {
        mainHandler.post {
            val wv = webViews[museId] ?: return@post
            if (!url.isNullOrBlank()) wv.loadUrl(url) else wv.reload()
        }
    }

    suspend fun logout(museId: String) = withContext(Dispatchers.Main) {
        val muse = store.getMuse(museId) ?: return@withContext
        val cm = cookieManagerFor(museId)
        cm.removeAllCookies(null)
        cm.flush()
        webViews[museId]?.apply {
            clearCache(true)
            loadUrl("javascript:localStorage.clear();sessionStorage.clear();")
            loadUrl(muse.optString("url", "https://muse.ai/"))
        }
    }

    fun destroy(museId: String) {
        mainHandler.post {
            if (currentForegroundId == museId) hideForeground()
            webViews.remove(museId)?.let { wv ->
                (wv.parent as? FrameLayout)?.removeView(wv)
                wv.destroy()
            }
        }
    }

    /**
     * 将桌面端迁移包中的 Cookie 与 localStorage 导入到对应账号的独立 WebView Profile
     */
    suspend fun importSessions(sessionsObj: JSONObject): Pair<Int, Int> {
        var cookieCount = 0
        var lsAccountCount = 0
        withContext(Dispatchers.Main) {
            destroyAll()
            val keys = sessionsObj.keys()
            while (keys.hasNext()) {
                val museId = keys.next()
                val sData = sessionsObj.optJSONObject(museId) ?: continue
                val cm = cookieManagerFor(museId)
                cm.setAcceptCookie(true)
                val cookiesArr = sData.optJSONArray("cookies")
                if (cookiesArr != null) {
                    for (i in 0 until cookiesArr.length()) {
                        val c = cookiesArr.optJSONObject(i) ?: continue
                        val entry = MigrationPack.buildCookieEntry(c) ?: continue
                        suspendCancellableCoroutine<Boolean> { cont ->
                            cm.setCookie(entry.url, entry.header) { ok ->
                                if (cont.isActive) cont.resume(ok)
                            }
                        }
                        cookieCount++
                    }
                    cm.flush()
                }
                val lsObj = sData.optJSONObject("localStorage")
                if (lsObj != null && lsObj.length() > 0) {
                    try {
                        store.pendingLocalStorageFile(museId).writeText(lsObj.toString(), Charsets.UTF_8)
                        lsAccountCount++
                    } catch (_: Exception) {}
                }
            }
        }
        return Pair(cookieCount, lsAccountCount)
    }

    fun destroyAll() {
        webViews.keys.toList().forEach { destroy(it) }
    }

    private suspend fun evalJs(museId: String, script: String): String {
        val wv = ensureWebView(museId)
        return withContext(Dispatchers.Main) {
            suspendCancellableCoroutine { cont ->
                wv.evaluateJavascript(script) { value ->
                    if (cont.isActive) cont.resume(decodeJsString(value))
                }
            }
        }
    }

    private fun decodeJsString(raw: String?): String {
        if (raw == null || raw == "null" || raw == "undefined") return ""
        return try {
            JSONObject("{\"v\":$raw}").optString("v", "")
        } catch (_: Exception) {
            raw
        }
    }

    private fun mergedSelectors(museId: String): JSONObject {
        val out = JSONObject(store.settings().getJSONObject("defaultSelectors").toString())
        val museSel = store.getMuse(museId)?.optJSONObject("selectors")
        museSel?.keys()?.forEach { k ->
            val v = museSel.optString(k)
            if (v.isNotEmpty()) out.put(k, v)
        }
        return out
    }

    private suspend fun execHelper(museId: String, expr: String): String {
        evalJs(museId, PAGE_HELPERS)
        return evalJs(museId, "JSON.stringify($expr)")
    }

    suspend fun startPicker(museId: String, mode: String) {
        show(museId)
        evalJs(museId, pickerScript(mode))
    }

    suspend fun testSelectors(museId: String): JSONObject {
        val sel = mergedSelectors(museId).toString()
        val raw = execHelper(
            museId,
            """(() => {
                const s = $sel;
                const snap = window.__musepp.snapshot(s, '');
                const pulled = window.__musepp.pullLatest(s, '');
                const input = !!window.__musepp.focusAndClear(s).ok;
                const av = window.__musepp.avatar(s);
                return {
                    input,
                    messages: snap.count,
                    lastText: (snap.lastText || '').slice(0, 200),
                    universalText: (pulled && pulled.text ? pulled.text : '').slice(0, 200),
                    universalSource: pulled ? pulled.source : 'none',
                    generating: snap.generating,
                    usage: window.__musepp.usage(s),
                    hasAvatar: !!av
                };
            })()"""
        )
        return try { JSONObject(raw) } catch (_: Exception) { JSONObject() }
    }

    suspend fun pullLatestReply(museId: String, anchorText: String): JSONObject {
        ensureWebView(museId)
        val sel = mergedSelectors(museId).toString()
        val raw = execHelper(museId, "window.__musepp.pullLatest($sel, ${JSONObject.quote(anchorText)})")
        return try { JSONObject(raw) } catch (_: Exception) { JSONObject().put("text", "").put("source", "none") }
    }

    private fun applyUsagePatch(museId: String, usageInfo: JSONObject, source: String = "dom") {
        val muse = store.getMuse(museId) ?: return
        if (!MuseProfile.isValidUsageInfo(usageInfo)) return
        val newText = usageInfo.optString("text")
        if (newText.isEmpty()) return
        val prevInfo = muse.optJSONObject("usageInfo")
        val prevValid = MuseProfile.isValidUsageInfo(prevInfo)
        val prevUpdatedAt = prevInfo?.optLong("updatedAt", 0L) ?: 0L
        val prevFresh = prevValid && (System.currentTimeMillis() - prevUpdatedAt < 30L * 60L * 1000L)
        if (source == "network" && prevFresh && MuseProfile.scoreUsageInfo(prevInfo) > MuseProfile.scoreUsageInfo(usageInfo)) {
            return
        }
        val prevText = muse.optString("usageText")
        val prevPct = prevInfo?.opt("percent")
        val newPct = usageInfo.opt("percent")
        if (newText != prevText || newPct != prevPct) {
            val patch = JSONObject()
                .put("usageText", newText)
                .put("usageInfo", usageInfo)
            val updated = store.updateMuse(museId, patch)
            updated?.put("loaded", isLoaded(museId))
            updated?.let { emit("muse:updated", it) }
        }
    }

    private fun syncProfileAsync(museId: String, allowUiProbe: Boolean = false) {
        Thread {
            try {
                kotlinx.coroutines.runBlocking { syncProfile(museId, false, allowUiProbe) }
            } catch (_: Exception) {}
        }.start()
    }

    private suspend fun fetchAvatarAsDataUrl(museId: String, url: String): String = withContext(Dispatchers.IO) {
        if (!url.startsWith("http")) return@withContext ""
        try {
            val cookies = cookieManagerFor(museId).getCookie(url)
            val conn = (URL(url).openConnection() as HttpURLConnection).apply {
                connectTimeout = 10000
                readTimeout = 10000
                if (!cookies.isNullOrEmpty()) setRequestProperty("Cookie", cookies)
            }
            try {
                if (conn.responseCode !in 200..299) return@withContext ""
                val ct = (conn.contentType ?: "image/png").substringBefore(';').trim()
                if (!ct.startsWith("image/")) return@withContext ""
                val bytes = conn.inputStream.use { it.readBytes() }
                if (bytes.isEmpty() || bytes.size > 512 * 1024) return@withContext ""
                "data:$ct;base64,${Base64.encodeToString(bytes, Base64.NO_WRAP)}"
            } finally {
                conn.disconnect()
            }
        } catch (_: Exception) {
            ""
        }
    }

    private suspend fun waitPageHydrated(museId: String) {
        val deadline = System.currentTimeMillis() + 6000L
        while (System.currentTimeMillis() < deadline) {
            val ready = try {
                evalJs(
                    museId,
                    "String(!!(document.querySelector('[data-testid=\"hatch-dock-more\"], textarea, [contenteditable=\"true\"]') || (document.body && (document.body.innerText || '').trim().length > 40)))"
                )
            } catch (_: Exception) {
                ""
            }
            if (ready == "true") break
            delay(350)
        }
    }

    private suspend fun probeUsageViaSettings(museId: String, sel: String): String {
        val existing = try { evalJs(museId, "window.__musepp.usage($sel)") } catch (_: Exception) { "" }
        if (existing.isNotEmpty() && Regex("""(?:\d+\s*%|词元|tokens?)""", RegexOption.IGNORE_CASE).containsMatchIn(existing)) {
            return existing
        }
        val alreadyOpen = try { evalJs(museId, "String(window.__musepp.hasSettingsDialog())") == "true" } catch (_: Exception) { false }
        var opened = alreadyOpen
        if (!opened) {
            val step1 = try { evalJs(museId, "window.__musepp.openSettingsMenu()") } catch (_: Exception) { "none" }
            if (step1 == "dialog") {
                opened = true
            } else if (step1 == "menu") {
                delay(400)
                val step2 = try { evalJs(museId, "window.__musepp.clickSettingsMenuItem()") } catch (_: Exception) { "false" }
                opened = step2 == "true"
                if (!opened) {
                    try { evalJs(museId, "window.__musepp.closeSettings()") } catch (_: Exception) {}
                }
            }
        }
        if (!opened) return ""
        var text = ""
        val deadline = System.currentTimeMillis() + 4000L
        while (System.currentTimeMillis() < deadline) {
            delay(250)
            text = try { evalJs(museId, "window.__musepp.usage($sel)") } catch (_: Exception) { "" }
            if (text.isNotEmpty() && Regex("""(?:\d+\s*%|词元|tokens?)""", RegexOption.IGNORE_CASE).containsMatchIn(text)) break
        }
        if (!alreadyOpen) {
            try { evalJs(museId, "window.__musepp.closeSettings()") } catch (_: Exception) {}
        }
        return if (text.isNotEmpty() && Regex("""(?:\d+\s*%|词元|tokens?)""", RegexOption.IGNORE_CASE).containsMatchIn(text)) text else ""
    }

    suspend fun syncProfile(museId: String, forceAvatar: Boolean = false, allowUiProbe: Boolean = false): JSONObject {
        val lock = syncMutexes.getOrPut(museId) { Mutex() }
        return lock.withLock {
            val muse = store.getMuse(museId) ?: return@withLock JSONObject().put("ok", false).put("error", "Muse 不存在")
            if (!webViews.containsKey(museId)) {
                return@withLock JSONObject().put("ok", false).put("error", "请先打开该账号网页完成登录")
            }
            try {
                waitPageHydrated(museId)
                val sel = mergedSelectors(museId).toString()
                val raw = execHelper(
                    museId,
                    "(() => { const s = $sel; return { usage: window.__musepp.usage(s), usageNet: window.__musepp.usageNet(), avatar: window.__musepp.avatar(s) }; })()"
                )
                val res = JSONObject(raw)
                val usageRaw = res.optString("usage", "")
                var usageInfo = if (usageRaw.isNotEmpty()) MuseProfile.parseUsageText(usageRaw) else null
                var netAvatarUrl = ""
                if (usageInfo == null || usageInfo.isNull("percent")) {
                    val netRaw = res.optString("usageNet", "")
                    if (netRaw.isNotEmpty()) {
                        val (netUsage, netAv) = MuseProfile.extractFromNetworkText(netRaw)
                        if (netUsage != null) usageInfo = netUsage
                        if (netAv.isNotEmpty()) netAvatarUrl = netAv
                    }
                }

                val avObj = res.optJSONObject("avatar")
                var dataUrl = avObj?.optString("dataUrl", "") ?: ""
                if (dataUrl.isEmpty()) {
                    val avUrl = (avObj?.optString("url", "") ?: "").ifEmpty { netAvatarUrl }
                    if (avUrl.isNotEmpty()) dataUrl = fetchAvatarAsDataUrl(museId, avUrl)
                }

                // 仍未拿到额度或用户显式点击“同步”时，在不干扰发送任务的情况下通过设置弹窗读取
                val needProbe = (usageInfo == null || usageInfo.isNull("percent")) || allowUiProbe
                val canProbe = !isBusy(museId) && (currentForegroundId != museId || allowUiProbe)
                if (needProbe && canProbe) {
                    val probedText = probeUsageViaSettings(museId, sel)
                    if (probedText.isNotEmpty()) {
                        val probedInfo = MuseProfile.parseUsageText(probedText)
                        if (probedInfo != null && (!probedInfo.isNull("percent") || usageInfo == null)) {
                            usageInfo = probedInfo
                        }
                    }
                }

                val patch = JSONObject()
                var changed = false
                val uInfo = usageInfo
                if (uInfo != null && uInfo.optString("text").isNotEmpty()) {
                    val prevText = muse.optString("usageText")
                    val prevPct = muse.optJSONObject("usageInfo")?.opt("percent")
                    if (uInfo.optString("text") != prevText || uInfo.opt("percent") != prevPct) {
                        patch.put("usageText", uInfo.optString("text"))
                        patch.put("usageInfo", uInfo)
                        changed = true
                    }
                }
                val canUpdateAv = forceAvatar || muse.optString("avatarSource") != "manual"
                if (canUpdateAv && dataUrl.startsWith("data:image/") && dataUrl != muse.optString("avatar")) {
                    patch.put("avatar", dataUrl)
                    patch.put("avatarSource", "auto")
                    changed = true
                }
                if (changed) {
                    val updated = store.updateMuse(museId, patch)
                    updated?.put("loaded", true)
                    updated?.let { emit("muse:updated", it) }
                }
                val latest = store.getMuse(museId) ?: muse
                JSONObject().apply {
                    put("ok", true)
                    put("hasAvatar", latest.optString("avatar").isNotEmpty())
                    put("usageText", latest.optString("usageText"))
                    put("usageInfo", latest.opt("usageInfo") ?: JSONObject.NULL)
                }
            } catch (e: Exception) {
                JSONObject().put("ok", false).put("error", e.message ?: "同步失败")
            }
        }
    }

    suspend fun ask(museId: String, text: String, onProgress: (String) -> Unit): Pair<String, Boolean> {
        val mutex = mutexes.getOrPut(museId) { Mutex() }
        return mutex.withLock {
            busySet.add(museId)
            emit("muse:busy", JSONObject().put("museId", museId).put("busy", true))
            try {
                val settings = store.settings()
                val sel = mergedSelectors(museId).toString()
                ensureWebView(museId)

                // 等待输入框出现（最多 12 秒）
                var focused = false
                var focusErr = "未找到输入框，请打开网页确认已登录或拾取输入框"
                val waitEnd = System.currentTimeMillis() + 12000L
                while (System.currentTimeMillis() < waitEnd) {
                    val raw = execHelper(museId, "window.__musepp.focusAndClear($sel)")
                    val obj = try { JSONObject(raw) } catch (_: Exception) { JSONObject() }
                    if (obj.optBoolean("ok")) { focused = true; break }
                    focusErr = obj.optString("error", focusErr)
                    delay(500)
                }
                if (!focused) throw IllegalStateException(focusErr)

                val beforeRaw = execHelper(museId, "window.__musepp.snapshot($sel, '')")
                val before = try { JSONObject(beforeRaw) } catch (_: Exception) { JSONObject() }
                execHelper(museId, "window.__musepp.captureBaseline($sel)")

                // 在网页里写入文本（兼容 React/Lexical/textarea）
                val setRaw = execHelper(museId, "window.__musepp.setInputText($sel, ${JSONObject.quote(text)})")
                val setObj = try { JSONObject(setRaw) } catch (_: Exception) { JSONObject() }
                if (!setObj.optBoolean("ok")) throw IllegalStateException(setObj.optString("error", "文本未能写入输入框"))
                delay(350)

                val clickRaw = execHelper(museId, "window.__musepp.clickSendOrEnter($sel)")
                if (clickRaw != "true") throw IllegalStateException("未能触发发送，请拾取“发送按钮”")

                val timeoutMs = settings.optInt("replyTimeoutSec", 300) * 1000L
                val stableMs = settings.optInt("stableMs", 3500).toLong()
                val deadline = System.currentTimeMillis() + timeoutMs
                val sentHead = text.trim().take(60)
                val sentJson = JSONObject.quote(text)

                var lastText = ""
                var stableSince = 0L
                var started = false

                while (System.currentTimeMillis() < deadline) {
                    delay(900)
                    val snapRaw = try { execHelper(museId, "window.__musepp.snapshot($sel, $sentJson)") } catch (_: Exception) { continue }
                    val snap = try { JSONObject(snapRaw) } catch (_: Exception) { continue }
                    val candidate = snap.optString("lastText", "")
                    if (candidate.isEmpty() || snap.optBoolean("thinking")) continue
                    if (sentHead.isNotEmpty() && candidate.startsWith(sentHead)) continue
                    val source = snap.optString("source")
                    val isNew = source == "anchor" || source == "diff" ||
                        snap.optInt("count") > before.optInt("count") ||
                        candidate != before.optString("lastText")
                    if (!isNew) continue

                    started = true
                    if (candidate != lastText) {
                        lastText = candidate
                        stableSince = System.currentTimeMillis()
                        onProgress(lastText)
                    } else if (!snap.optBoolean("generating") && System.currentTimeMillis() - stableSince >= stableMs) {
                        break
                    }
                }
                if (!started) {
                    throw IllegalStateException("等待回复超时：未检测到新回复，可点击“拉取最新回复”或在设置中拾取 AI 回复选择器")
                }

                store.getMuse(museId)?.let { m ->
                    val stats = m.optJSONObject("stats") ?: JSONObject()
                    val nextStats = JSONObject().apply {
                        put("sentChars", stats.optInt("sentChars") + text.length)
                        put("recvChars", stats.optInt("recvChars") + lastText.length)
                        put("tasks", stats.optInt("tasks") + 1)
                    }
                    store.updateMuse(museId, JSONObject().put("stats", nextStats))?.let { updated ->
                        updated.put("loaded", true)
                        emit("muse:updated", updated)
                    }
                }
                syncProfileAsync(museId)
                lastText to (System.currentTimeMillis() >= deadline)
            } finally {
                try { execHelper(museId, "window.__musepp.clearBaseline()") } catch (_: Exception) {}
                busySet.remove(museId)
                emit("muse:busy", JSONObject().put("museId", museId).put("busy", false))
            }
        }
    }

    companion object {
        private val PAGE_HELPERS = """
(() => {
  if (window.__musepp && window.__musepp.v === 8) return;
  const visible = el => {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  const qsa = (sel, root = document) => { try { return Array.from(root.querySelectorAll(sel)); } catch { return []; } };
  const outermost = list => list.filter(el => !list.some(o => o !== el && o.contains(el)));
  const textOf = el => (el ? (el.innerText || el.textContent || '') : '').replace(/\u00a0/g, ' ').trim();
  const norm = s => String(s || '').replace(/\s+/g, ' ').trim();

  const INPUT_CANDIDATES = ['textarea', '[contenteditable="true"]', '[contenteditable="plaintext-only"]', '[contenteditable=""]', '[role="textbox"]', 'input[type="text"]'];
  const MSG_CANDIDATES = ['[data-message-author-role="assistant"]', '[data-role="assistant"]', '[data-author="assistant"]', '[class*="assistant-message" i]', '[class*="bot-message" i]', '[class*="ai-message" i]', '.markdown', '[class*="markdown" i]'];
  const SEND_CANDIDATES = ['button[data-testid*="send" i]', 'button[aria-label*="send" i]', 'button[aria-label*="发送"]', 'button[title*="发送"]', 'button[class*="send" i]', '[role="button"][class*="send" i]', 'button[type="submit"]'];
  const STOP_CANDIDATES = ['button[aria-label*="stop" i]', 'button[aria-label*="停止"]', 'button[data-testid*="stop" i]', '[class*="stop-generat" i]', '[class*="typing" i]', '[class*="generating" i]'];
  const SKIP_TAGS = new Set(['BUTTON', 'SVG', 'PATH', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'INPUT', 'SELECT', 'IFRAME']);

  function isThinkingText(t) {
    const s = norm(t).toLowerCase();
    if (!s) return false;
    if (/^[.·•…\s]+$/.test(s)) return true;
    return /^(?:thinking|generating|searching|working|loading|typing|reasoning|思考中|正在思考|生成中|正在生成|输入中|检索中|搜索中|请稍候)[.·•…!\s]*$/i.test(s);
  }
  function isNoiseLine(line) {
    const s = norm(line);
    if (!s) return true;
    if (/^\d{1,2}:\d{2}(?:\s*(?:am|pm))?$/i.test(s)) return true;
    if (/^(?:copy|copied|edit|share|regenerate|retry|like|dislike|good response|bad response|reply|more|sent|delivered|read|复制|已复制|编辑|分享|重新生成|重试|赞|踩|回复|更多|已读|已发送)$/i.test(s)) return true;
    return false;
  }
  function cleanReplyText(el) {
    if (!el || !visible(el)) return '';
    const pieces = [];
    const BLOCK = new Set(['P', 'DIV', 'LI', 'BR', 'TR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'PRE', 'BLOCKQUOTE']);
    function walk(n) {
      if (n.nodeType === 3) { if (n.nodeValue) pieces.push(n.nodeValue); return; }
      if (n.nodeType !== 1 || SKIP_TAGS.has(n.tagName)) return;
      if (n.getAttribute('role') === 'button' || n.getAttribute('aria-hidden') === 'true' || n.getAttribute('contenteditable') === 'true') return;
      const st = getComputedStyle(n);
      if (st.display === 'none' || st.visibility === 'hidden') return;
      if (n.tagName === 'BR') { pieces.push('\n'); return; }
      const b = BLOCK.has(n.tagName);
      if (b && pieces.length && pieces[pieces.length - 1] !== '\n') pieces.push('\n');
      for (const ch of n.childNodes) walk(ch);
      if (b && pieces.length && pieces[pieces.length - 1] !== '\n') pieces.push('\n');
    }
    walk(el);
    return pieces.join('').replace(/\u00a0/g, ' ').split(/\n+/).map(l => l.trim()).filter(l => l && !isNoiseLine(l)).join('\n').trim();
  }
  function findInput(sel) {
    if (sel) return qsa(sel).filter(visible).pop() || null;
    for (const c of INPUT_CANDIDATES) {
      const list = qsa(c).filter(visible).filter(el => !el.disabled && !el.readOnly);
      if (list.length) return list.sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom)[0];
    }
    return null;
  }
  function findComposerRoot(input) {
    if (!input) return null;
    const form = input.closest('form');
    if (form && form.getBoundingClientRect().height < window.innerHeight * 0.4) return form;
    let cur = input, best = input;
    for (let i = 0; i < 6 && cur && cur !== document.body; i++) {
      if (cur.getBoundingClientRect().height > window.innerHeight * 0.35) break;
      best = cur; cur = cur.parentElement;
    }
    return best;
  }
  function inChatColumn(el, composerRoot) {
    if (!el || !visible(el)) return false;
    if (composerRoot && (composerRoot === el || composerRoot.contains(el) || el.contains(composerRoot))) return false;
    if (el.closest('nav, aside')) return false;
    return true;
  }
  function buildAnchors(sentText) {
    const raw = String(sentText || '').trim();
    if (!raw) return [];
    const out = [];
    const push = s => { const n = norm(s); if (n.length >= 2 && !out.includes(n)) out.push(n); };
    const after = raw.split(/——\s*来自\s*.*?\s*的消息\s*——/);
    if (after.length > 1) {
      const taskPart = after[after.length - 1].split(/请直接给出你在群里的回复/)[0].trim();
      push(taskPart);
      const ls = taskPart.split(/\n+/).map(x => x.trim()).filter(Boolean);
      if (ls.length) { push(ls[0].slice(0, 60)); push(ls[ls.length - 1].slice(0, 60)); }
    }
    if (raw.length <= 120) push(raw);
    const lines = raw.split(/\n+/).map(x => x.trim()).filter(Boolean);
    if (lines.length) { push(lines[0].slice(0, 60)); if (lines.length > 1) push(lines[lines.length - 1].slice(0, 60)); }
    push(raw.slice(0, 48));
    return out.sort((a, b) => b.length - a.length).slice(0, 8);
  }
  function isSameAnchor(text, anchors) {
    const nt = norm(text);
    return anchors.some(a => a && (nt === a || (a.length >= 12 && nt.includes(a)) || (nt.length >= 12 && a.includes(nt))));
  }
  function extractAfterAnchor(sentText, input) {
    const composerRoot = findComposerRoot(input);
    const anchors = buildAnchors(sentText);
    const all = qsa('div, p, span, li, article, section');
    let anchorEl = null;
    for (const anchor of anchors) {
      const needle = anchor.slice(0, 48);
      for (let i = all.length - 1; i >= 0; i--) {
        const el = all[i];
        if (!inChatColumn(el, composerRoot)) continue;
        const t = norm(textOf(el));
        if (!t || t.length > Math.max(2400, needle.length * 4)) continue;
        const hit = needle.length <= 6 ? t === needle : t.includes(needle);
        if (!hit) continue;
        const deeper = Array.from(el.children).some(ch => visible(ch) && (needle.length <= 6 ? norm(textOf(ch)) === needle : norm(textOf(ch)).includes(needle)));
        if (!deeper) { anchorEl = el; break; }
      }
      if (anchorEl) break;
    }
    if (!anchorEl) return '';
    const pieces = [], seen = new Set();
    let cur = anchorEl;
    for (let depth = 0; depth < 16 && cur && cur !== document.body && cur.tagName !== 'MAIN'; depth++) {
      let sib = cur.nextElementSibling;
      while (sib) {
        if (inChatColumn(sib, composerRoot) && !['HEADER', 'FOOTER', 'NAV', 'ASIDE'].includes(sib.tagName)) {
          const cleaned = cleanReplyText(sib);
          if (cleaned && !isSameAnchor(cleaned, anchors) && !seen.has(cleaned)) { seen.add(cleaned); pieces.push(cleaned); }
        }
        sib = sib.nextElementSibling;
      }
      if (pieces.some(p => !isThinkingText(p))) break;
      cur = cur.parentElement;
    }
    return pieces.join('\n').trim();
  }
  function extractBlocks(input) {
    const composerRoot = findComposerRoot(input);
    const out = [], seen = new Set();
    for (const el of qsa('div, p, article, li')) {
      if (!inChatColumn(el, composerRoot) || ['HEADER', 'FOOTER', 'NAV', 'ASIDE'].includes(el.tagName)) continue;
      const r = el.getBoundingClientRect();
      if (r.height > window.innerHeight * 0.78 || r.width < 30) continue;
      const hasLargeChild = Array.from(el.children).some(ch => visible(ch) && norm(textOf(ch)).length >= 2 && !['STRONG','EM','CODE','A','SPAN'].includes(ch.tagName));
      if (hasLargeChild && el.tagName !== 'P') continue;
      const t = cleanReplyText(el);
      if (t && !seen.has(t)) { seen.add(t); out.push(t); }
    }
    return out;
  }
  function findMessages(sel) {
    if (sel) return outermost(qsa(sel));
    for (const c of MSG_CANDIDATES) {
      const list = outermost(qsa(c)).filter(el => textOf(el).length > 0 && !el.querySelector('textarea,[contenteditable="true"]'));
      if (list.length) return list;
    }
    return [];
  }
  function isGenerating(sel) {
    if (sel) return qsa(sel).some(visible);
    return STOP_CANDIDATES.some(c => qsa(c).some(visible)) || qsa('button').some(b => visible(b) && /^(停止|停止生成|Stop|Stop generating)$/i.test(textOf(b)));
  }
  const USAGE_RE = /(?:额外的使用额度|额外使用额度|周限额重置时间|额外\s*\d|已使用\s*\d|已用\s*\d|剩余\s*[\d.,]+\s*(?:亿|万)?\s*(?:个)?(?:muse\s+)?(?:词元|token)|余\s*[\d.,]+\s*(?:亿|万)?\s*(?:个)?(?:muse\s+)?(?:词元|token)|weekly\s+limit|extra\s+usage|tokens?\s+remaining|\d+\s*%\s*(?:used|left|remaining)|[\d.,]+\s*[bmk]?\s*(?:muse\s+)?tokens?\s*(?:left|remaining|used))/i;
  const USAGE_NET_KW_RE = /(?:quota|allowance|entitlement|weekly_limit|extra_usage|overage|used_percent|percent_used|remaining_tokens|token_usage|usage_limit|reset_time|reset_at|周限额|额外的使用额度|词元)/i;
  const USAGE_API_RE = /(?:graphql|trpc|\/api\/|quota|usage|token|billing|account|profile|settings|entitlement|subscription|plan)/i;
  const USAGE_API_SKIP_RE = /(?:\/api\/falco|marketing\/.*pixel|\/og-metadata)/i;

  function notifyUsage(kind, raw) {
    try {
      if (window.MuseppPickerBridge && window.MuseppPickerBridge.onUsagePayload) {
        window.MuseppPickerBridge.onUsagePayload(kind, raw);
      }
    } catch {}
  }

  function installNetUsageHook() {
    if (window.__museppNetHooked) return;
    window.__museppNetHooked = true;
    const emitNet = raw => {
      try {
        if (!raw || raw.length > 2 * 1024 * 1024 || !USAGE_NET_KW_RE.test(raw)) return;
        window.__museppNetUsage = raw;
        const sig = raw.length + ':' + raw.slice(0, 80);
        if (window.__museppLastNetSig === sig) return;
        window.__museppLastNetSig = sig;
        notifyUsage('net', raw.slice(0, 260000));
      } catch {}
    };
    const origFetch = window.fetch;
    if (origFetch) {
      window.fetch = async function(...args) {
        const url = String((args[0] && args[0].url) || args[0] || '');
        const res = await origFetch.apply(this, args);
        try {
          if (USAGE_API_RE.test(url) && !USAGE_API_SKIP_RE.test(url)) {
            res.clone().text().then(emitNet).catch(() => {});
          }
        } catch {}
        return res;
      };
    }
    const oo = XMLHttpRequest.prototype.open, os = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function(m, u, ...r) { this.__museppUrl = String(u || ''); return oo.call(this, m, u, ...r); };
    XMLHttpRequest.prototype.send = function(...r) {
      this.addEventListener('load', () => {
        try {
          if (USAGE_API_RE.test(this.__museppUrl || '') && !USAGE_API_SKIP_RE.test(this.__museppUrl || '')) {
            if (typeof this.responseText === 'string') emitNet(this.responseText);
          }
        } catch {}
      });
      return os.call(this, ...r);
    };
  }

  function scanSsrUsage() {
    if (window.__museppSsrScanned) return window.__museppSsrUsage || '';
    window.__museppSsrScanned = true;
    try {
      for (const sc of qsa('script[type="application/json"]')) {
        const txt = sc.textContent || '';
        if (txt.length > 20 && txt.length < 3 * 1024 * 1024 && USAGE_NET_KW_RE.test(txt)) {
          window.__museppSsrUsage = txt;
          return txt;
        }
      }
    } catch {}
    return '';
  }

  function extractUsageCardText(root = document) {
    for (const el of qsa('h1, h2, h3, h4, div, span, p', root)) {
      if (!visible(el)) continue;
      if (!/^(?:使用情况|Usage)$/i.test(norm(textOf(el)))) continue;
      let cur = el.parentElement;
      for (let i = 0; i < 3 && cur && cur !== document.body; i++) {
        const ct = textOf(cur);
        if (ct.length >= 16 && ct.length <= 500 && /(?:已使用|已用|used|剩余|remaining|词元|tokens?|%)/i.test(ct)) {
          return ct.replace(/\s+/g, ' ').trim().slice(0, 400);
        }
        cur = cur.parentElement;
      }
    }
    const cards = [];
    for (const el of qsa('div, section, article', root)) {
      if (!visible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 120 || r.height < 36) continue;
      const t = textOf(el);
      if (t.length < 16 || t.length > 520) continue;
      if (/(?:使用情况|周限额|额外的使用额度|Weekly limit|Extra usage)/i.test(t) && /(?:\d+\s*%|词元|tokens?)/i.test(t)) {
        cards.push(t.replace(/\s+/g, ' ').trim());
      }
    }
    if (cards.length) { cards.sort((a, b) => a.length - b.length); return cards[0].slice(0, 400); }
    return '';
  }

  function dispatchClick(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    const o = { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y, button: 0 };
    el.dispatchEvent(new PointerEvent('pointerdown', { ...o, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
    el.dispatchEvent(new MouseEvent('mousedown', o));
    el.dispatchEvent(new PointerEvent('pointerup', { ...o, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
    el.dispatchEvent(new MouseEvent('mouseup', o));
    el.click();
    return true;
  }

  function closeSettingsDialog() {
    const dialog = document.querySelector('[role="dialog"], [aria-modal="true"]');
    if (dialog) {
      const btn = Array.from(dialog.querySelectorAll('button, [role="button"]')).find(b => visible(b) && /^(?:关闭|Close|Dismiss)$/i.test(((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '')).trim()));
      if (btn) { dispatchClick(btn); return true; }
    }
    (dialog || document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true }));
    return true;
  }

  function installDomUsageObserver() {
    if (window.__museppDomObs || !document.body) return;
    let timer = null;
    const check = () => {
      try {
        const dialog = document.querySelector('[role="dialog"], [aria-modal="true"]');
        if (!dialog || !visible(dialog)) return;
        const txt = extractUsageCardText(dialog);
        if (txt && txt !== window.__museppLastDomUsage) {
          window.__museppLastDomUsage = txt;
          notifyUsage('dom', txt);
        }
      } catch {}
    };
    const obs = new MutationObserver(() => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(check, 600);
    });
    obs.observe(document.body, { childList: true, subtree: true, characterData: true });
    window.__museppDomObs = obs;
  }

  installNetUsageHook();
  installDomUsageObserver();

  window.__musepp = {
    v: 8,
    captureBaseline(sel) { window.__museppBaseline = new Set(extractBlocks(findInput(sel.input))); return window.__museppBaseline.size; },
    clearBaseline() { window.__museppBaseline = null; },
    focusAndClear(sel) {
      const el = findInput(sel.input);
      if (!el) return { ok: false, error: '未找到输入框，请打开网页确认已登录或拾取输入框' };
      el.scrollIntoView({ block: 'center' }); el.focus();
      if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, '');
        el.dispatchEvent(new Event('input', { bubbles: true }));
      } else { document.execCommand('selectAll', false); document.execCommand('delete', false); }
      return { ok: true };
    },
    setInputText(sel, text) {
      const el = findInput(sel.input);
      if (!el) return { ok: false, error: '未找到输入框' };
      el.focus();
      if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, text);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      } else {
        document.execCommand('insertText', false, text);
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      }
      return { ok: true };
    },
    clickSendOrEnter(sel) {
      const input = findInput(sel.input);
      const scope = input ? (input.closest('form') || input.parentElement?.parentElement || document) : document;
      let btn = sel.sendButton ? qsa(sel.sendButton).filter(visible).pop() : null;
      if (!btn) {
        for (const root of [scope, document]) {
          for (const c of SEND_CANDIDATES) { btn = qsa(c, root).filter(visible).pop(); if (btn) break; }
          if (btn) break;
        }
      }
      if (btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true') { btn.click(); return true; }
      if (input) {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
        input.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
        return true;
      }
      return false;
    },
    snapshot(sel, sentText) {
      const input = findInput(sel.input);
      let lastText = '', count = 0, source = 'none';
      if (sel.assistantMessage) {
        const list = findMessages(sel.assistantMessage); count = list.length;
        lastText = list.length ? (cleanReplyText(list[list.length - 1]) || textOf(list[list.length - 1])) : ''; source = 'selector';
      } else {
        if (sentText) { const a = extractAfterAnchor(sentText, input); if (a) { lastText = a; count = 1; source = 'anchor'; } }
        if (!lastText) {
          const list = findMessages('');
          if (list.length) { count = list.length; lastText = cleanReplyText(list[list.length - 1]) || textOf(list[list.length - 1]); source = 'heuristic'; }
        }
        if (!lastText && sentText && window.__museppBaseline) {
          const anchors = buildAnchors(sentText);
          const fresh = extractBlocks(input).filter(t => !window.__museppBaseline.has(t) && !isSameAnchor(t, anchors));
          const real = fresh.filter(t => !isThinkingText(t));
          if (fresh.length) { lastText = (real.length ? real : fresh).join('\n').trim(); count = 1; source = 'diff'; }
        }
      }
      const thinking = isThinkingText(lastText);
      return { count, lastText, generating: isGenerating(sel.generating) || thinking, thinking, source };
    },
    pullLatest(sel, anchorText) {
      const input = findInput(sel.input);
      if (sel.assistantMessage) {
        const list = findMessages(sel.assistantMessage);
        if (list.length) { const t = cleanReplyText(list[list.length - 1]) || textOf(list[list.length - 1]); if (t && !isThinkingText(t)) return { text: t, source: 'selector' }; }
      }
      if (anchorText) { const a = extractAfterAnchor(anchorText, input); if (a && !isThinkingText(a)) return { text: a, source: 'anchor' }; }
      const list = findMessages('');
      if (list.length) { const t = cleanReplyText(list[list.length - 1]) || textOf(list[list.length - 1]); if (t && !isThinkingText(t)) return { text: t, source: 'heuristic' }; }
      const blocks = extractBlocks(input).filter(t => !isThinkingText(t));
      return { text: blocks.length ? blocks[blocks.length - 1] : '', source: blocks.length ? 'column' : 'none' };
    },
    usage(sel) {
      if (sel.usage) return qsa(sel.usage).map(textOf).filter(Boolean).join(' · ').slice(0, 240);
      const card = extractUsageCardText(document);
      if (card) return card;
      const list = [];
      for (const el of qsa('span, div, p, a, button, small, label, section')) {
        if (!visible(el) || el.children.length > 12) continue;
        if (el.closest('article') && !el.closest('[role="dialog"]')) continue;
        const t = textOf(el);
        if (t.length >= 4 && t.length <= 280 && USAGE_RE.test(t)) list.push(t);
      }
      return list.sort((a, b) => a.length - b.length)[0] || '';
    },
    usageNet() { return window.__museppNetUsage || scanSsrUsage() || ''; },
    hasSettingsDialog() {
      const d = document.querySelector('[role="dialog"], [aria-modal="true"]');
      return !!(d && visible(d));
    },
    openSettingsMenu() {
      const dock = document.querySelector('[data-testid="hatch-dock-more"]')
        || qsa('button, [role="button"]').find(el => visible(el) && /^(?:设置|Settings)$/i.test((el.getAttribute('aria-label') || el.getAttribute('title') || '').trim()));
      if (!dock) return 'none';
      dispatchClick(dock);
      return document.querySelector('[role="dialog"], [aria-modal="true"]') ? 'dialog' : 'menu';
    },
    clickSettingsMenuItem() {
      if (document.querySelector('[role="dialog"], [aria-modal="true"]')) return 'true';
      const item = qsa('[role="menuitem"]').find(el => visible(el) && /^(?:设置|Settings)/i.test(textOf(el)));
      if (!item) return 'false';
      dispatchClick(item);
      return 'true';
    },
    closeSettings() { return closeSettingsDialog(); },
    avatar(sel) {
      const isNonBlank = (ctx, size) => {
        try {
          const data = ctx.getImageData(0, 0, size, size).data;
          let nonEmpty = 0, bright = 0;
          for (let i = 0; i < data.length; i += 16) {
            if (data[i + 3] > 16) { nonEmpty++; bright += data[i] + data[i + 1] + data[i + 2]; }
          }
          return nonEmpty > 8 && bright > 0;
        } catch { return true; }
      };
      const drawCover = (media, w, h, outSize = 128) => {
        const c = document.createElement('canvas'); c.width = outSize; c.height = outSize;
        const ctx = c.getContext('2d');
        const side = Math.min(w, h);
        ctx.drawImage(media, Math.max(0, (w - side) / 2), Math.max(0, (h - side) / 2), side, side, 0, 0, outSize, outSize);
        if (!isNonBlank(ctx, outSize)) return '';
        const url = c.toDataURL('image/png');
        return url && url.length > 300 ? url : '';
      };
      const read = el => {
        if (!el) return null;
        if (el.tagName === 'IMG') {
          if (!el.complete || !el.naturalWidth || !el.naturalHeight) return null;
          const s = el.currentSrc || el.src || '';
          if (/^data:image\//i.test(s)) return { dataUrl: s };
          if (/^blob:/i.test(s)) {
            try { const d = drawCover(el, el.naturalWidth, el.naturalHeight, 128); if (d) return { dataUrl: d }; } catch {}
            return null;
          }
          return /^https?:\/\//i.test(s) ? { url: s } : null;
        }
        if (el.tagName === 'CANVAS') {
          if (!el.width || !el.height) return null;
          try { const d = drawCover(el, el.width, el.height, 128); if (d) return { dataUrl: d }; } catch {}
          return null;
        }
        if (el.tagName === 'VIDEO') {
          if (el.readyState >= 2 && el.videoWidth > 0 && el.videoHeight > 0) {
            try { const d = drawCover(el, el.videoWidth, el.videoHeight, 128); if (d) return { dataUrl: d }; } catch {}
          }
          return el.poster && /^https?:\/\//i.test(el.poster) ? { url: el.poster } : null;
        }
        const bg = getComputedStyle(el).backgroundImage || '';
        const m = bg.match(/url\(["']?(.*?)["']?\)/);
        if (m && m[1]) {
          if (/^data:image\//i.test(m[1])) return { dataUrl: m[1] };
          if (/^https?:\/\//i.test(m[1])) return { url: m[1] };
        }
        const inners = qsa('video, img, canvas', el);
        inners.sort((a, b) => {
          const sc = x => x.tagName === 'VIDEO' ? (x.readyState >= 2 && x.videoWidth > 0 ? 10 + x.readyState : 0)
            : (x.tagName === 'IMG' ? (x.complete && x.naturalWidth > 0 ? 9 : 0) : (x.width > 0 ? 5 : 0));
          return sc(b) - sc(a);
        });
        for (const inner of inners) { const res = read(inner); if (res) return res; }
        return null;
      };
      if (sel.avatar) return read(qsa(sel.avatar).filter(visible)[0] || qsa(sel.avatar)[0]);
      // 1) 优先匹配 muse.ai 官方角色虚拟形象容器
      for (const box of qsa('[role="img"][aria-label*="Muse虚拟形象"], [role="img"][aria-label*="虚拟形象"], [role="img"][aria-label*="Muse avatar" i], [role="img"][aria-label*="avatar" i]')) {
        if (!visible(box)) continue;
        const res = read(box);
        if (res) return res;
      }
      // 2) 通用启发式评分（不使用域名 muse.ai 加分，排除文件卡片/导航/弹窗/关联应用列表图标）
      const cands = [];
      for (const el of qsa('video, img, canvas')) {
        if (!visible(el)) continue;
        if (el.closest('[data-testid*="file-card"], [data-testid*="attachment"], [data-testid*="nav-"], [role="dialog"], [role="list"]')) continue;
        const r = el.getBoundingClientRect();
        if (r.bottom < 0 || r.top > window.innerHeight || r.right < 0) continue;
        const minDim = Math.min(r.width, r.height), maxDim = Math.max(r.width, r.height);
        if (minDim < 32 || maxDim > 320) continue;
        const ratio = r.width / r.height;
        if (ratio < 0.75 || ratio > 1.35) continue;
        const rawSrc = el.currentSrc || el.src || '';
        let srcPath = '';
        if (rawSrc && /^https?:/i.test(rawSrc)) {
          try { srcPath = new URL(rawSrc).pathname.toLowerCase(); } catch { srcPath = ''; }
        }
        const ancAria = (el.closest('[aria-label]')?.getAttribute('aria-label') || '').toLowerCase();
        const meta = [el.alt || '', el.title || '', el.className || '', el.id || '', el.getAttribute('data-testid') || '', el.getAttribute('aria-label') || '', ancAria, srcPath].join(' ').toLowerCase();
        if (/(?:favicon|wordmark|sprite|banner|emoji|sticker|meta-logo|facebook-logo|markdown\.|gmail|calendar|日历|关联)/i.test(meta)) continue;
        const brRaw = getComputedStyle(el).borderRadius || '';
        const br = parseFloat(brRaw) || 0;
        const isRound = br >= minDim * 0.35 || (/%/.test(brRaw) && br >= 35);
        let score = 0;
        if (/(?:虚拟形象|avatar|persona|agent|profile|bot|头像)/i.test(meta)) score += 10;
        if (isRound) score += 5;
        if (el.tagName === 'VIDEO' && el.readyState >= 2 && el.videoWidth > 0) score += 6;
        if (el.tagName === 'IMG' && /^blob:/i.test(rawSrc) && el.complete && el.naturalWidth >= 120) score += 6;
        if (r.top < 160 && r.width >= 36 && r.width <= 200) score += 4;
        if (el.tagName === 'IMG' && /^data:image\/svg/i.test(rawSrc)) score -= 6;
        if (el.closest('[role="button"]') && isRound && r.top < 120 && r.width >= 32 && r.width <= 96) score += 4;
        if (score >= 7) { const res = read(el); if (res) cands.push({ score, res }); }
      }
      cands.sort((a, b) => b.score - a.score);
      return cands[0] ? cands[0].res : null;
    }
  };
})();
        """.trimIndent()

        private fun pickerScript(mode: String): String = """
(() => {
  if (window.__museppPicker) window.__museppPicker.stop();
  const MODE = ${JSONObject.quote(mode)};
  const tip = document.createElement('div');
  tip.style.cssText = 'position:fixed;z-index:2147483647;top:12px;left:50%;transform:translateX(-50%);background:#0f172a;color:#fff;padding:8px 14px;border-radius:999px;font:13px sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.3)';
  tip.textContent = '点击目标元素（' + MODE + '）完成拾取';
  document.body.append(tip);
  const okClass = c => c && c.length < 40 && !/^(css|sc|jsx|emotion)-|[0-9a-f]{6,}|:|\[|\//i.test(c);
  function build(el) {
    if (MODE !== 'assistantMessage' && MODE !== 'usage' && MODE !== 'avatar' && el.id && !/\d{3,}/.test(el.id)) return '#' + CSS.escape(el.id);
    const parts = [];
    let cur = el;
    for (let i = 0; cur && cur !== document.body && i < 4; i++) {
      let p = cur.tagName.toLowerCase();
      const cls = Array.from(cur.classList).filter(okClass).slice(0, 2);
      if (cls.length) p += cls.map(c => '.' + CSS.escape(c)).join('');
      parts.unshift(p);
      const sel = parts.join(' > ');
      let n; try { n = document.querySelectorAll(sel); } catch { n = []; }
      if (Array.from(n).includes(el) && (MODE === 'assistantMessage' ? i >= 1 || cls.length > 0 : n.length === 1)) return sel;
      cur = cur.parentElement;
    }
    return parts.join(' > ');
  }
  const click = e => {
    e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
    const sel = build(e.target);
    let count = 0; try { count = document.querySelectorAll(sel).length; } catch {}
    const payload = JSON.stringify({ mode: MODE, selector: sel, count });
    if (window.MuseppPickerBridge) window.MuseppPickerBridge.onPicked(payload);
    else console.log('__MUSEPP_PICK__' + payload);
    stop();
  };
  function stop() { document.removeEventListener('click', click, true); tip.remove(); window.__museppPicker = null; }
  document.addEventListener('click', click, true);
  window.__museppPicker = { stop };
})();
        """.trimIndent()
    }
}
