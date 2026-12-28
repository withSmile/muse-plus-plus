package com.museplusplus.app

import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/**
 * 桌面端迁移包校验与 Cookie 注入头部构造工具（纯 JVM，便于单元测试）
 */
object MigrationPack {
    const val FORMAT = "musepp-migration-v1"

    data class CookieEntry(val url: String, val header: String)

    fun validate(pack: JSONObject) {
        val format = pack.optString("format")
        if (format != FORMAT) {
            throw IllegalArgumentException("不支持的迁移包格式（应为 $FORMAT）")
        }
        if (pack.optJSONArray("muses") == null) {
            throw IllegalArgumentException("迁移包缺少 muses 账号清单")
        }
    }

    /**
     * 将 Electron cookies.get() 规范化后的 Cookie 对象转为 Android CookieManager.setCookie 参数
     * 特别处理 __Host- / __Secure- 前缀与 hostOnly 规则，防止 WebView 静默丢弃 Cookie
     */
    fun buildCookieEntry(cookie: JSONObject): CookieEntry? {
        val name = cookie.optString("name").trim()
        val domain = cookie.optString("domain").trim()
        if (name.isEmpty() || domain.isEmpty()) return null

        val value = cookie.optString("value", "")
        val rawPath = cookie.optString("path", "/").trim().ifEmpty { "/" }
        val secure = cookie.optBoolean("secure", false)
        val httpOnly = cookie.optBoolean("httpOnly", false)
        val hostOnly = cookie.optBoolean("hostOnly", false)
        val sameSite = cookie.optString("sameSite", "unspecified").trim().lowercase(Locale.US)
        val expSec = cookie.optDouble("expirationDate", 0.0)

        val cleanHost = domain.trimStart('.')
        if (cleanHost.isEmpty()) return null

        val isHostPrefix = name.startsWith("__Host-")
        val isSecurePrefix = name.startsWith("__Secure-")
        val effectiveSecure = secure || isHostPrefix || isSecurePrefix
        val scheme = if (effectiveSecure) "https" else "http"
        val effectivePath = if (isHostPrefix) "/" else rawPath
        val targetUrl = "$scheme://$cleanHost/"

        val parts = mutableListOf<String>()
        parts.add("$name=$value")

        // __Host- 和 hostOnly Cookie 严禁附带 Domain=，否则 Chromium/WebView 会直接拒绝写入
        if (!isHostPrefix && !hostOnly && domain.startsWith(".")) {
            parts.add("Domain=$domain")
        }
        parts.add("Path=$effectivePath")

        if (expSec > 0.0 && !expSec.isNaN() && !expSec.isInfinite()) {
            val expMs = (expSec * 1000.0).toLong()
            val fmt = SimpleDateFormat("EEE, dd MMM yyyy HH:mm:ss 'GMT'", Locale.US).apply {
                timeZone = TimeZone.getTimeZone("GMT")
            }
            parts.add("Expires=${fmt.format(Date(expMs))}")
            val maxAge = (expMs - System.currentTimeMillis()) / 1000L
            if (maxAge > 0L) {
                parts.add("Max-Age=$maxAge")
            }
        }

        if (effectiveSecure) parts.add("Secure")
        if (httpOnly) parts.add("HttpOnly")

        when (sameSite) {
            "no_restriction", "none" -> if (effectiveSecure) parts.add("SameSite=None")
            "lax" -> parts.add("SameSite=Lax")
            "strict" -> parts.add("SameSite=Strict")
        }

        return CookieEntry(targetUrl, parts.joinToString("; "))
    }
}
