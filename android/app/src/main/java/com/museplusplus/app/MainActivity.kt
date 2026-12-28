package com.museplusplus.app

import android.annotation.SuppressLint
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.provider.OpenableColumns
import android.util.Base64
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.Timer
import java.util.TimerTask

class MainActivity : AppCompatActivity() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private lateinit var store: Store
    private lateinit var uiWebView: WebView
    private lateinit var bgMuseContainer: FrameLayout
    private lateinit var fgOverlay: LinearLayout
    private lateinit var fgTitleView: TextView
    private lateinit var fgWebContainer: FrameLayout
    private lateinit var museManager: MuseWebManager
    private lateinit var orchestrator: Orchestrator
    private var syncTimer: Timer? = null

    private var pendingAvatarCallbackId: String? = null
    private var pendingFileCallbackId: String? = null
    private var pendingFileGroupId: String? = null
    private var pendingKbCallbackId: String? = null
    private var pendingKbGroupId: String? = null
    private var pendingMigrationCallbackId: String? = null

    private val pickMigrationLauncher = registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        val cbId = pendingMigrationCallbackId ?: return@registerForActivityResult
        pendingMigrationCallbackId = null
        if (uri == null) {
            return@registerForActivityResult resolveBridge(cbId, JSONObject().put("ok", false).put("canceled", true), null)
        }
        scope.launch(Dispatchers.IO) {
            try {
                val bytes = contentResolver.openInputStream(uri)?.use { it.readBytes() } ?: ByteArray(0)
                if (bytes.isEmpty()) throw IllegalArgumentException("迁移包文件为空")
                if (bytes.size > 30 * 1024 * 1024) throw IllegalArgumentException("迁移包文件超过 30MB 上限")
                val pack = JSONObject(String(bytes, Charsets.UTF_8))
                MigrationPack.validate(pack)
                museManager.destroyAll()
                val imported = store.importMigrationPack(pack)
                val (cookieCount, lsAccountCount) = museManager.importSessions(pack.optJSONObject("sessions") ?: JSONObject())
                val res = JSONObject().apply {
                    put("ok", true)
                    put("museCount", imported.optInt("museCount", 0))
                    put("groupCount", imported.optInt("groupCount", 0))
                    put("cookieCount", cookieCount)
                    put("lsAccountCount", lsAccountCount)
                    put("multiProfile", museManager.multiProfileSupported)
                }
                resolveBridge(cbId, res, null)
            } catch (e: Exception) {
                resolveBridge(cbId, null, e.message ?: "导入迁移包失败")
            }
        }
    }

    private val pickAvatarLauncher = registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        val cbId = pendingAvatarCallbackId ?: return@registerForActivityResult
        pendingAvatarCallbackId = null
        if (uri == null) return@registerForActivityResult resolveBridge(cbId, "", null)
        scope.launch(Dispatchers.IO) {
            try {
                val bytes = contentResolver.openInputStream(uri)?.use { it.readBytes() } ?: ByteArray(0)
                if (bytes.size > 1024 * 1024) throw IllegalArgumentException("头像图片请小于 1MB")
                val mime = contentResolver.getType(uri) ?: "image/png"
                val dataUrl = "data:$mime;base64,${Base64.encodeToString(bytes, Base64.NO_WRAP)}"
                resolveBridge(cbId, dataUrl, null)
            } catch (e: Exception) {
                resolveBridge(cbId, null, e.message ?: "读取头像失败")
            }
        }
    }

    private val pickGroupFilesLauncher = registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        val cbId = pendingFileCallbackId ?: return@registerForActivityResult
        val gid = pendingFileGroupId ?: return@registerForActivityResult
        pendingFileCallbackId = null
        pendingFileGroupId = null
        if (uris.isEmpty()) return@registerForActivityResult resolveBridge(cbId, JSONArray(), null)
        scope.launch(Dispatchers.IO) {
            try {
                val added = JSONArray()
                for (uri in uris) {
                    val name = queryDisplayName(uri) ?: "file"
                    contentResolver.openInputStream(uri)?.use { stream ->
                        added.put(store.addFileFromStream(gid, name, stream))
                    }
                }
                resolveBridge(cbId, added, null)
            } catch (e: Exception) {
                resolveBridge(cbId, null, e.message ?: "添加文件失败")
            }
        }
    }

    private val pickKbFilesLauncher = registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        val cbId = pendingKbCallbackId ?: return@registerForActivityResult
        val gid = pendingKbGroupId ?: return@registerForActivityResult
        pendingKbCallbackId = null
        pendingKbGroupId = null
        if (uris.isEmpty()) return@registerForActivityResult resolveBridge(cbId, JSONArray(), null)
        scope.launch(Dispatchers.IO) {
            try {
                val added = JSONArray()
                for (uri in uris) {
                    val name = queryDisplayName(uri) ?: "未命名资料"
                    val content = contentResolver.openInputStream(uri)?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
                    added.put(store.addKnowledge(gid, name, content))
                }
                resolveBridge(cbId, added, null)
            } catch (e: Exception) {
                resolveBridge(cbId, null, e.message ?: "导入资料失败")
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        store = Store(File(filesDir, "musepp"))

        val root = FrameLayout(this).apply {
            setBackgroundColor(Color.parseColor("#f8fafc"))
        }

        // 后台隐藏但全尺寸的 Muse WebView 容器（确保 getBoundingClientRect 正常）
        bgMuseContainer = FrameLayout(this).apply {
            alpha = 0f
            isClickable = false
            isFocusable = false
        }
        root.addView(bgMuseContainer, FrameLayout.LayoutParams(-1, -1))

        // 主聊天 UI WebView
        uiWebView = WebView(this).apply {
            setBackgroundColor(Color.parseColor("#f8fafc"))
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                allowFileAccess = true
                allowContentAccess = true
            }
            webViewClient = WebViewClient()
            webChromeClient = WebChromeClient()
            addJavascriptInterface(JsBridge(), "AndroidBridge")
        }
        root.addView(uiWebView, FrameLayout.LayoutParams(-1, -1))

        // 前台 Muse 网页操作浮层（顶部栏 + 全屏网页）
        fgOverlay = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#ffffff"))
            visibility = View.GONE
        }
        val bar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(Color.parseColor("#ffffff"))
            setPadding(dp(8), dp(6), dp(8), dp(6))
        }
        val backBtn = makeBarBtn("← 返回") { museManager.hideForeground() }
        fgTitleView = TextView(this).apply {
            text = "Muse 网页"
            setTextColor(Color.parseColor("#0f172a"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
            paint.isFakeBoldText = true
            setPadding(dp(8), 0, dp(8), 0)
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        val syncBtn = makeBarBtn("同步") {
            museManager.foregroundId()?.let { id ->
                scope.launch {
                    val r = museManager.syncProfile(id, forceAvatar = false, allowUiProbe = true)
                    val msg = if (r.optBoolean("ok")) {
                        val av = if (r.optBoolean("hasAvatar")) "头像就绪" else "未识别头像"
                        val u = r.optString("usageText").ifEmpty { "未识别额度" }
                        "$av · $u"
                    } else r.optString("error", "同步失败")
                    emitEvent("toast", JSONObject().put("text", msg).put("type", if (r.optBoolean("ok")) "ok" else "error"))
                }
            }
        }
        val reloadBtn = makeBarBtn("刷新") {
            museManager.foregroundId()?.let { museManager.reload(it) }
        }
        bar.addView(backBtn)
        bar.addView(fgTitleView)
        bar.addView(syncBtn)
        bar.addView(reloadBtn)

        val divider = View(this).apply {
            setBackgroundColor(Color.parseColor("#e5e7eb"))
            layoutParams = LinearLayout.LayoutParams(-1, 2)
        }
        fgWebContainer = FrameLayout(this).apply {
            layoutParams = LinearLayout.LayoutParams(-1, 0, 1f)
        }
        fgOverlay.addView(bar, LinearLayout.LayoutParams(-1, dp(52)))
        fgOverlay.addView(divider)
        fgOverlay.addView(fgWebContainer)
        root.addView(fgOverlay, FrameLayout.LayoutParams(-1, -1))

        setContentView(root)

        museManager = MuseWebManager(
            context = this,
            bgContainer = bgMuseContainer,
            fgContainer = fgWebContainer,
            store = store,
            emit = { ch, payload -> emitEvent(ch, payload) },
            onForegroundChanged = { museId, title ->
                if (museId != null) {
                    fgTitleView.text = title ?: "Muse 网页"
                    fgOverlay.visibility = View.VISIBLE
                } else {
                    fgOverlay.visibility = View.GONE
                }
            }
        )

        orchestrator = Orchestrator(
            store = store,
            askMuse = { mid, prompt, onProgress -> museManager.ask(mid, prompt, onProgress) },
            emit = { ch, payload -> emitEvent(ch, payload) }
        )

        uiWebView.loadUrl("file:///android_asset/ui/index.html")

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (fgOverlay.visibility == View.VISIBLE) {
                    museManager.hideForeground()
                    return
                }
                uiWebView.evaluateJavascript("window.__onBack && window.__onBack()") { res ->
                    if (res != "true") {
                        isEnabled = false
                        onBackPressedDispatcher.onBackPressed()
                        isEnabled = true
                    }
                }
            }
        })

        // 每 60 秒后台自动同步已加载账号的头像与额度
        syncTimer = Timer().apply {
            schedule(object : TimerTask() {
                override fun run() {
                    val arr = store.listMuses()
                    for (i in 0 until arr.length()) {
                        val id = arr.getJSONObject(i).optString("id")
                        if (museManager.isLoaded(id)) {
                            scope.launch { museManager.syncProfile(id, false) }
                        }
                    }
                }
            }, 60_000L, 60_000L)
        }
    }

    private fun makeBarBtn(label: String, onClick: () -> Unit): Button =
        Button(this).apply {
            text = label
            isAllCaps = false
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            setTextColor(Color.parseColor("#1e40af"))
            setBackgroundColor(Color.TRANSPARENT)
            setPadding(dp(10), 0, dp(10), 0)
            minWidth = 0
            minimumWidth = 0
            setOnClickListener { onClick() }
        }

    private fun dp(v: Int): Int = (v * resources.displayMetrics.density).toInt()

    private fun queryDisplayName(uri: Uri): String? {
        return try {
            contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
                if (c.moveToFirst()) c.getString(0) else null
            }
        } catch (_: Exception) {
            null
        }
    }

    private fun emitEvent(channel: String, payload: JSONObject) {
        val js = "window.__bridgeEvent && window.__bridgeEvent(${JSONObject.quote(channel)}, $payload)"
        runOnUiThread { uiWebView.evaluateJavascript(js, null) }
    }

    private fun resolveBridge(id: String, result: Any?, error: String?) {
        val resJson = when (result) {
            null -> "null"
            is JSONObject, is JSONArray, is Boolean, is Number -> result.toString()
            else -> JSONObject.quote(result.toString())
        }
        val errJson = if (error != null) JSONObject.quote(error) else "null"
        val js = "window.__bridgeResolve && window.__bridgeResolve(${JSONObject.quote(id)}, $resJson, $errJson)"
        runOnUiThread { uiWebView.evaluateJavascript(js, null) }
    }

    inner class JsBridge {
        @JavascriptInterface
        fun invoke(id: String, channel: String, argsJson: String) {
            val args = try { JSONArray(argsJson) } catch (_: Exception) { JSONArray() }
            scope.launch {
                try {
                    when (channel) {
                        "state:get" -> {
                            val muses = store.listMuses()
                            for (i in 0 until muses.length()) {
                                val m = muses.getJSONObject(i)
                                val mid = m.optString("id")
                                m.put("busy", museManager.isBusy(mid))
                                m.put("loaded", museManager.isLoaded(mid))
                            }
                            val res = JSONObject().apply {
                                put("settings", store.settings())
                                put("muses", muses)
                                put("groups", store.listGroups())
                                put("lastMessages", store.lastMessages())
                                put("multiProfile", museManager.multiProfileSupported)
                            }
                            resolveBridge(id, res, null)
                        }
                        "settings:save" -> resolveBridge(id, store.saveSettings(args.optJSONObject(0) ?: JSONObject()), null)
                        "commander:test" -> {
                            val merged = JSONObject(store.settings().getJSONObject("commander").toString())
                            args.optJSONObject(0)?.let { p -> p.keys().forEach { k -> merged.put(k, p.get(k)) } }
                            resolveBridge(id, Commander.test(merged), null)
                        }
                        "muse:add" -> resolveBridge(id, store.addMuse(args.optJSONObject(0) ?: JSONObject()), null)
                        "muse:update" -> resolveBridge(id, store.updateMuse(args.optString(0), args.optJSONObject(1) ?: JSONObject()), null)
                        "muse:remove" -> {
                            val mid = args.optString(0)
                            museManager.destroy(mid)
                            store.removeMuse(mid)
                            resolveBridge(id, true, null)
                        }
                        "muse:open" -> { museManager.show(args.optString(0)); resolveBridge(id, true, null) }
                        "muse:reload" -> { museManager.reload(args.optString(0), args.optString(1).ifEmpty { null }); resolveBridge(id, true, null) }
                        "muse:logout" -> { museManager.logout(args.optString(0)); resolveBridge(id, true, null) }
                        "muse:pick" -> { museManager.startPicker(args.optString(0), args.optString(1)); resolveBridge(id, true, null) }
                        "muse:test" -> resolveBridge(id, museManager.testSelectors(args.optString(0)), null)
                        "muse:sync" -> {
                            val mid = args.optString(0)
                            val force = args.optJSONObject(1)?.optBoolean("forceAvatar", false) ?: false
                            museManager.ensureWebView(mid)
                            resolveBridge(id, museManager.syncProfile(mid, force, allowUiProbe = true), null)
                        }
                        "muse:ask" -> {
                            val (text, _) = museManager.ask(args.optString(0), args.optString(1)) {}
                            resolveBridge(id, text, null)
                        }
                        "muse:warmup" -> {
                            val ids = args.optJSONArray(0) ?: JSONArray()
                            for (i in 0 until ids.length()) {
                                try { museManager.ensureWebView(ids.getString(i)) } catch (_: Exception) {}
                            }
                            resolveBridge(id, true, null)
                        }
                        "muse:avatar" -> {
                            pendingAvatarCallbackId = id
                            pickAvatarLauncher.launch(arrayOf("image/*"))
                        }
                        "group:add" -> {
                            val inp = args.optJSONObject(0) ?: JSONObject()
                            resolveBridge(id, store.addGroup(inp.optString("name"), inp.optJSONArray("memberIds") ?: JSONArray()), null)
                        }
                        "group:update" -> resolveBridge(id, store.updateGroup(args.optString(0), args.optJSONObject(1) ?: JSONObject()), null)
                        "group:remove" -> { store.removeGroup(args.optString(0)); resolveBridge(id, true, null) }
                        "group:messages" -> resolveBridge(id, store.getMessages(args.optString(0)), null)
                        "group:clear" -> { store.clearMessages(args.optString(0)); resolveBridge(id, true, null) }
                        "group:send" -> {
                            val gid = args.optString(0)
                            val text = args.optString(1)
                            scope.launch(Dispatchers.IO) {
                                try { orchestrator.handleUserMessage(gid, text) }
                                catch (e: Exception) {
                                    emitEvent("toast", JSONObject().put("type", "error").put("text", e.message ?: "发送失败"))
                                }
                            }
                            resolveBridge(id, true, null)
                        }
                        "group:stop" -> { orchestrator.stop(args.optString(0)); resolveBridge(id, true, null) }
                        "group:pull-reply" -> {
                            val gid = args.optString(0)
                            val mid = args.optString(1)
                            val list = store.getMessages(gid)
                            var idx = -1
                            for (i in 0 until list.length()) if (list.getJSONObject(i).optString("id") == mid) idx = i
                            if (idx < 0) throw IllegalArgumentException("消息不存在")
                            val target = list.getJSONObject(idx)
                            var anchor = ""
                            for (i in idx - 1 downTo 0) {
                                val prev = list.getJSONObject(i)
                                if (prev.optString("senderType") in setOf("user", "commander") && prev.optString("text").isNotEmpty()) {
                                    anchor = prev.optString("text"); break
                                }
                            }
                            val pulled = museManager.pullLatestReply(target.optString("senderId"), anchor)
                            val pText = pulled.optString("text")
                            if (pText.isEmpty()) throw IllegalStateException("网页中暂未检测到可同步的回复")
                            val updated = store.updateMessage(gid, mid, JSONObject().put("status", "done").put("text", pText))
                            if (updated != null) emitEvent("message:update", updated)
                            resolveBridge(id, updated, null)
                        }
                        "kb:list" -> resolveBridge(id, store.listKnowledge(args.optString(0)), null)
                        "kb:add" -> {
                            val item = args.optJSONObject(1) ?: JSONObject()
                            resolveBridge(id, store.addKnowledge(args.optString(0), item.optString("title"), item.optString("content")), null)
                        }
                        "kb:update" -> {
                            val item = args.optJSONObject(2) ?: JSONObject()
                            resolveBridge(id, store.updateKnowledge(args.optString(0), args.optString(1), item.optString("title"), item.optString("content")), null)
                        }
                        "kb:remove" -> { store.removeKnowledge(args.optString(0), args.optString(1)); resolveBridge(id, true, null) }
                        "kb:import" -> {
                            pendingKbCallbackId = id
                            pendingKbGroupId = args.optString(0)
                            pickKbFilesLauncher.launch(arrayOf("text/*", "application/json", "*/*"))
                        }
                        "file:list" -> resolveBridge(id, store.listFiles(args.optString(0)), null)
                        "file:add" -> {
                            pendingFileCallbackId = id
                            pendingFileGroupId = args.optString(0)
                            pickGroupFilesLauncher.launch(arrayOf("*/*"))
                        }
                        "file:remove" -> { store.removeFile(args.optString(0), args.optString(1)); resolveBridge(id, true, null) }
                        "migration:import" -> {
                            pendingMigrationCallbackId = id
                            pickMigrationLauncher.launch(arrayOf("application/json", "text/*", "*/*"))
                        }
                        "clipboard:copy" -> {
                            val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                            cm.setPrimaryClip(ClipData.newPlainText("Muse++", args.optString(0)))
                            resolveBridge(id, true, null)
                        }
                        else -> resolveBridge(id, null, "未知接口: $channel")
                    }
                } catch (e: Exception) {
                    resolveBridge(id, null, e.message ?: "操作失败")
                }
            }
        }
    }

    override fun onDestroy() {
        syncTimer?.cancel()
        museManager.destroyAll()
        scope.cancel()
        super.onDestroy()
    }
}
