package com.museplusplus.app

import org.json.JSONArray
import org.json.JSONObject
import java.util.Calendar
import java.util.Locale
import java.util.TimeZone
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.roundToLong

/**
 * 中英文额度 / 词元解析器（支持两层周限额+额外额度、NDJSON/GraphQL/REST JSON），与桌面版 museProfile.js 对齐
 */
object MuseProfile {
    private val MONTH_MAP = mapOf(
        "jan" to 1, "january" to 1, "feb" to 2, "february" to 2, "mar" to 3, "march" to 3,
        "apr" to 4, "april" to 4, "may" to 5, "jun" to 6, "june" to 6, "jul" to 7, "july" to 7,
        "aug" to 8, "august" to 8, "sep" to 9, "sept" to 9, "september" to 9,
        "oct" to 10, "october" to 10, "nov" to 11, "november" to 11, "dec" to 12, "december" to 12
    )

    private val QUOTA_CTX_RE = Regex(
        """(?:token|quota|usage|allowance|credit|billing|plan|tier|subscription|meter|limit|overage|extra_usage|weekly|entitlement|consumption|utilization)""",
        RegexOption.IGNORE_CASE
    )
    private val QUOTA_METRIC_RE = Regex(
        """(?:used|consumed|spent|remaining|left|available|balance|limit|total|allowance|additional|extra|bonus|percent|pct|ratio|reset|renew|expire|period_end|cycle_end|utilization)""",
        RegexOption.IGNORE_CASE
    )
    private val RESET_KEY_RE = Regex(
        """(?:reset|renew|expire|period_end|cycle_end|reset_at|reset_time|reset_date)""",
        RegexOption.IGNORE_CASE
    )
    private val NON_QUOTA_RATIO_RE = Regex(
        """(?:aspect|pixel|width|height|size|frame|video|image|audio|compress|sample|zoom|scale|device|screen|bitrate|fps|id|time|timestamp|ms|sec|epoch|count|index|version)""",
        RegexOption.IGNORE_CASE
    )

    private fun isValidPercent(n: Double?): Boolean =
        n != null && n.isFinite() && n in 0.0..100.0

    private fun normSpace(s: String): String =
        s.replace(Regex("[\u00a0\u200b\u200c\u200d]+"), " ")
            .replace(Regex("\\s+"), " ")
            .trim()

    private fun fmtPct(n: Double): String {
        if (!isValidPercent(n)) return ""
        return if (abs(n - n.roundToInt()) < 0.05) n.roundToInt().toString()
        else String.format(Locale.US, "%.1f", n).removeSuffix(".0")
    }

    fun isValidUsageInfo(info: JSONObject?): Boolean {
        if (info == null) return false
        val text = normSpace(info.optString("text", ""))
        if (text.isEmpty()) return false
        val hasPct = !info.isNull("percent") && info.opt("percent") != JSONObject.NULL
        val pctVal = if (hasPct) info.optDouble("percent", Double.NaN) else null
        if (hasPct && !isValidPercent(pctVal)) return false
        for (m in Regex("""(\d+(?:\.\d+)?)\s*%""").findAll(text)) {
            val rawNum = m.groupValues[1]
            val intPart = rawNum.substringBefore('.')
            val v = rawNum.toDoubleOrNull()
            if (intPart.length > 3 || v == null || !v.isFinite() || v < 0.0 || v > 100.0) return false
        }
        return (hasPct && isValidPercent(pctVal)) ||
            info.optString("resetText").isNotEmpty() ||
            Regex("""(?:\d{1,3}(?:\.\d+)?\s*%|词元|tokens?)""", RegexOption.IGNORE_CASE).containsMatchIn(text)
    }

    fun formatTokenCount(n: Double): String {
        if (!n.isFinite() || n < 0) return ""
        return when {
            n >= 1e8 -> {
                val v = n / 1e8
                val s = if (abs(v - v.roundToLong()) < 0.05) v.roundToLong().toString()
                else String.format(Locale.US, "%.1f", v).removeSuffix(".0")
                "$s 亿个词元"
            }
            n >= 1e4 -> {
                val v = n / 1e4
                val s = if (abs(v - v.roundToLong()) < 0.05) v.roundToLong().toString()
                else String.format(Locale.US, "%.1f", v).removeSuffix(".0")
                "$s 万个词元"
            }
            else -> "${n.roundToLong()} 个词元"
        }
    }

    fun formatResetDate(value: Any?): String {
        if (value == null || value === JSONObject.NULL) return ""
        if (value is Number) {
            val dVal = value.toDouble()
            if (!dVal.isFinite()) return ""
            val ms = if (dVal < 1e12) (dVal * 1000.0).toLong() else dVal.toLong()
            val cal = Calendar.getInstance(TimeZone.getTimeZone("UTC")).apply { timeInMillis = ms }
            val year = cal.get(Calendar.YEAR)
            return if (year in 2024..2100) "${cal.get(Calendar.MONTH) + 1}月${cal.get(Calendar.DAY_OF_MONTH)}日" else ""
        }
        val s = normSpace(value.toString())
        if (s.isEmpty()) return ""
        if (Regex("""^\d{9,13}$""").matches(s)) {
            return formatResetDate(s.toLongOrNull())
        }
        Regex("""(\d{1,2})\s*月\s*(\d{1,2})\s*日""").find(s)?.let {
            return "${it.groupValues[1].toInt()}月${it.groupValues[2].toInt()}日"
        }
        Regex(
            """\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})\b""",
            RegexOption.IGNORE_CASE
        ).find(s)?.let {
            val m = MONTH_MAP[it.groupValues[1].lowercase(Locale.US)]
            if (m != null) return "${m}月${it.groupValues[2].toInt()}日"
        }
        Regex("""\b(\d{4})-(\d{2})-(\d{2})(?:[T\s]|$)""").find(s)?.let {
            return "${it.groupValues[2].toInt()}月${it.groupValues[3].toInt()}日"
        }
        return ""
    }

    private fun parseScaled(numStr: String, unitStr: String): Double? {
        val n = numStr.replace(",", "").toDoubleOrNull() ?: return null
        return when (unitStr.trim().lowercase(Locale.US)) {
            "亿" -> n * 1e8
            "万" -> n * 1e4
            "b", "billion" -> n * 1e9
            "m", "million" -> n * 1e6
            "k", "thousand" -> n * 1e3
            else -> n
        }
    }

    private fun extractPercentFromText(s: String): Pair<Double?, Boolean> {
        fun validPct(raw: String): Double? {
            if (raw.isEmpty()) return null
            val v = raw.toDoubleOrNull() ?: return null
            return if (v.isFinite() && v in 0.0..100.0) v else null
        }
        val zhExtra = Regex("""额外(?:的?(?:使用)?额度)?\s*(\d{1,3}(?:\.\d+)?)\s*%""").find(s)
        val zhUsed = Regex("""(?:已使用|已用|使用|消耗)\s*(\d{1,3}(?:\.\d+)?)\s*%""").find(s)
        val zhRemPct = Regex("""(?:剩余|余)\s*(\d{1,3}(?:\.\d+)?)\s*%""").find(s)
        val enExtra = Regex(
            """(?:extra|additional|bonus)\s*(?:usage\s*)?(\d{1,3}(?:\.\d+)?)\s*%|(?:^|[^\d.])(\d{1,3}(?:\.\d+)?)\s*%\s*(?:extra|additional|bonus)""",
            RegexOption.IGNORE_CASE
        ).find(s)
        val enUsed = Regex("""(?:^|[^\d.])(\d{1,3}(?:\.\d+)?)\s*%\s*(?:used|consumed|spent)""", RegexOption.IGNORE_CASE).find(s)
        val enLeft = Regex("""(?:^|[^\d.])(\d{1,3}(?:\.\d+)?)\s*%\s*(?:left|remaining)""", RegexOption.IGNORE_CASE).find(s)
        val anyPct = Regex("""(?:^|[^\d.])(\d{1,3}(?:\.\d+)?)\s*%""").find(s)

        zhExtra?.let { validPct(it.groupValues[1])?.let { v -> return v to true } }
        enExtra?.let { validPct(it.groupValues[1].ifEmpty { it.groupValues[2] })?.let { v -> return v to true } }
        zhUsed?.let { validPct(it.groupValues[1])?.let { v -> return v to false } }
        enUsed?.let { validPct(it.groupValues[1])?.let { v -> return v to false } }
        zhRemPct?.let { validPct(it.groupValues[1])?.let { v -> return (((100.0 - v) * 10.0).roundToInt() / 10.0) to false } }
        enLeft?.let { validPct(it.groupValues[1])?.let { v -> return (((100.0 - v) * 10.0).roundToInt() / 10.0) to false } }
        anyPct?.let { validPct(it.groupValues[1])?.let { v -> return v to false } }
        return null to false
    }

    private fun extractRemainingTokensText(s: String): String {
        Regex("""(?:剩余|余)\s*([\d.,]+)\s*(亿|万)?\s*(?:个)?(?:muse\s+)?(?:词元|tokens?)""", RegexOption.IGNORE_CASE).find(s)?.let { m ->
            parseScaled(m.groupValues[1], m.groupValues[2])?.let { return "余 ${formatTokenCount(it)}" }
        }
        Regex("""([\d.,]+)\s*(billion|million|thousand|[bmk])?\s*(?:muse\s+)?tokens?\s*(?:left|remaining)""", RegexOption.IGNORE_CASE).find(s)?.let { m ->
            parseScaled(m.groupValues[1], m.groupValues[2])?.let { return "余 ${formatTokenCount(it)}" }
        }
        return ""
    }

    private fun extractResetFromText(s: String): String {
        Regex("""(?:周限额重置时间|重置时间|重置日期|刷新时间)\s*[:：]?\s*(\d{1,2}\s*月\s*\d{1,2}\s*日|\d{4}-\d{2}-\d{2})""").find(s)?.let {
            return formatResetDate(it.groupValues[1])
        }
        Regex("""(?:weekly\s+limit\s+resets?|resets?\s+(?:on\s+)?)\s*([a-z]+\s+\d{1,2}|\d{4}-\d{2}-\d{2})""", RegexOption.IGNORE_CASE).find(s)?.let {
            return formatResetDate(it.groupValues[1])
        }
        return formatResetDate(s)
    }

    fun parseUsageText(rawText: String): JSONObject? {
        val raw = normSpace(rawText)
        if (raw.isEmpty()) return null

        // 两层分段识别：周限额区 + 额外的使用额度区
        val splitMatch = Regex("""(?:额外的使用额度|额外使用额度|额外额度|extra\s+usage|additional\s+usage)""", RegexOption.IGNORE_CASE).find(raw)
        if (splitMatch != null) {
            val weeklyPart = raw.substring(0, splitMatch.range.first).trim()
            val extraPart = raw.substring(splitMatch.range.first).trim()
            val (wPct, _) = if (weeklyPart.isNotEmpty()) extractPercentFromText(weeklyPart) else (null to false)
            val (ePct, _) = extractPercentFromText(extraPart)
            val weeklyReset = extractResetFromText(weeklyPart).ifEmpty { extractResetFromText(raw) }
            val extraRemText = extractRemainingTokensText(extraPart).ifEmpty { extractRemainingTokensText(weeklyPart) }

            if (wPct != null && wPct >= 100.0 && (ePct != null || extraRemText.isNotEmpty())) {
                val showPct = ePct ?: 0.0
                val parts = mutableListOf("额外 ${fmtPct(showPct)}%")
                if (extraRemText.isNotEmpty()) parts.add(extraRemText)
                return JSONObject().apply {
                    put("text", parts.joinToString(" · "))
                    put("percent", showPct)
                    put("extra", true)
                    put("resetText", weeklyReset)
                    put("weeklyPercent", wPct)
                    if (ePct != null) put("extraPercent", ePct)
                    put("raw", raw.take(240))
                    put("updatedAt", System.currentTimeMillis())
                }
            }
            if (wPct != null) {
                val parts = mutableListOf("已用 ${fmtPct(wPct)}%")
                if (extraRemText.isNotEmpty()) parts.add(extraRemText)
                if (weeklyReset.isNotEmpty()) parts.add(weeklyReset)
                return JSONObject().apply {
                    put("text", parts.joinToString(" · "))
                    put("percent", wPct)
                    put("extra", false)
                    put("resetText", weeklyReset)
                    put("weeklyPercent", wPct)
                    if (ePct != null) put("extraPercent", ePct)
                    put("raw", raw.take(240))
                    put("updatedAt", System.currentTimeMillis())
                }
            }
            if (ePct != null || extraRemText.isNotEmpty()) {
                val parts = mutableListOf<String>()
                if (ePct != null) parts.add("额外 ${fmtPct(ePct)}%")
                if (extraRemText.isNotEmpty()) parts.add(extraRemText)
                if (weeklyReset.isNotEmpty()) parts.add(weeklyReset)
                return JSONObject().apply {
                    put("text", parts.joinToString(" · "))
                    if (ePct != null) put("percent", ePct) else put("percent", JSONObject.NULL)
                    put("extra", true)
                    put("resetText", weeklyReset)
                    put("raw", raw.take(240))
                    put("updatedAt", System.currentTimeMillis())
                }
            }
        }

        val isExtra = Regex("""(?:额外|extra|additional|bonus|overage)""", RegexOption.IGNORE_CASE).containsMatchIn(raw)
        val resetText = extractResetFromText(raw)
        val (pctFound, pctExtra) = extractPercentFromText(raw)
        var percent: Double? = pctFound
        val extra = pctExtra || isExtra
        var remText = extractRemainingTokensText(raw)

        Regex("""([\d.,]+)\s*(b|m|k|亿|万)?\s*/\s*([\d.,]+)\s*(b|m|k|亿|万)?\s*(?:muse\s+)?(?:tokens?|词元)""", RegexOption.IGNORE_CASE).find(raw)?.let { m ->
            val used = parseScaled(m.groupValues[1], m.groupValues[2])
            val total = parseScaled(m.groupValues[3], m.groupValues[4])
            if (used != null && total != null && total > 0) {
                if (percent == null) percent = min(100.0, (used / total * 100.0).roundToInt().toDouble())
                if (remText.isEmpty() && total >= used) remText = "余 ${formatTokenCount(total - used)}"
            }
        }

        val pct = percent
        val text = if (pct != null || remText.isNotEmpty()) {
            val parts = mutableListOf<String>()
            if (pct != null) parts.add("${if (extra) "额外" else "已用"} ${fmtPct(pct)}%")
            if (remText.isNotEmpty()) parts.add(remText)
            if (resetText.isNotEmpty()) parts.add(resetText)
            parts.joinToString(" · ")
        } else {
            raw.take(80)
        }

        return JSONObject().apply {
            put("text", text)
            if (pct != null) put("percent", pct) else put("percent", JSONObject.NULL)
            put("extra", extra)
            put("resetText", resetText)
            put("raw", raw.take(240))
            put("updatedAt", System.currentTimeMillis())
        }
    }

    private fun numVal(v: Any?): Double? = when (v) {
        is Number -> v.toDouble().takeIf { it.isFinite() }
        is String -> if (Regex("""^\d+(?:\.\d+)?$""").matches(v.trim())) v.trim().toDoubleOrNull() else null
        else -> null
    }

    private fun isLikelyAvatarUrl(url: String): Boolean {
        val s = url.trim()
        if (!s.startsWith("https://", ignoreCase = true)) return false
        return !Regex("""(?:favicon|logo|brand|wordmark|sprite|banner|placeholder|\.svg(?:$|\?))""", RegexOption.IGNORE_CASE).containsMatchIn(s)
    }

    fun scoreUsageInfo(info: JSONObject?): Int {
        if (info == null) return 0
        val t = info.optString("text", "")
        if (t.isEmpty()) return 0
        var s = 0
        if (!info.isNull("percent")) s += 4
        if (t.contains("余 ")) s += 3
        if (info.optString("resetText").isNotEmpty()) s += 2
        if (info.optBoolean("extra")) s += 1
        return s
    }

    private data class UsageCandidate(
        val kind: String,
        val percent: Double?,
        val remaining: Double?,
        val resetText: String,
        val raw: String,
        val info: JSONObject
    )

    private fun mergeCandidates(cands: List<UsageCandidate>): JSONObject? {
        if (cands.isEmpty()) return null
        var weekly: UsageCandidate? = null
        var extraCand: UsageCandidate? = null
        var best: UsageCandidate? = null

        for (c in cands) {
            if (best == null || scoreUsageInfo(c.info) > scoreUsageInfo(best.info)) best = c
            if (c.kind == "extra") {
                if (extraCand == null || scoreUsageInfo(c.info) > scoreUsageInfo(extraCand.info)) extraCand = c
            } else if (c.kind == "weekly") {
                if (weekly == null || scoreUsageInfo(c.info) > scoreUsageInfo(weekly.info)) weekly = c
            }
        }

        val w = weekly
        val ex = extraCand
        if (w != null && ex != null) {
            val wPct = w.percent
            val ePct = ex.percent
            val eRem = ex.remaining?.let { "余 ${formatTokenCount(it)}" } ?: ""
            val reset = w.resetText.ifEmpty { ex.resetText }
            if (wPct != null && wPct >= 100.0) {
                val showPct = ePct ?: 0.0
                val parts = mutableListOf("额外 ${fmtPct(showPct)}%")
                if (eRem.isNotEmpty()) parts.add(eRem)
                return JSONObject().apply {
                    put("text", parts.joinToString(" · "))
                    put("percent", showPct)
                    put("extra", true)
                    put("resetText", reset)
                    put("weeklyPercent", wPct)
                    if (ePct != null) put("extraPercent", ePct)
                    put("raw", "weekly=${w.raw} | extra=${ex.raw}".take(240))
                    put("updatedAt", System.currentTimeMillis())
                }
            }
            if (wPct != null) {
                val parts = mutableListOf("已用 ${fmtPct(wPct)}%")
                if (eRem.isNotEmpty()) parts.add(eRem)
                else if (w.remaining != null) parts.add("余 ${formatTokenCount(w.remaining)}")
                if (reset.isNotEmpty()) parts.add(reset)
                return JSONObject().apply {
                    put("text", parts.joinToString(" · "))
                    put("percent", wPct)
                    put("extra", false)
                    put("resetText", reset)
                    put("weeklyPercent", wPct)
                    if (ePct != null) put("extraPercent", ePct)
                    put("raw", "weekly=${w.raw} | extra=${ex.raw}".take(240))
                    put("updatedAt", System.currentTimeMillis())
                }
            }
        }
        return best?.info
    }

    /** 从 GraphQL / REST / tRPC JSON 对象提取额度与头像（支持两层额度合并与数字型时间戳重置时间） */
    fun extractFromNetworkJson(root: Any?): Pair<JSONObject?, String> {
        var avatarUrl = ""
        val cands = mutableListOf<UsageCandidate>()
        if (root !is JSONObject && root !is JSONArray) return null to ""

        val queue = ArrayDeque<Triple<Any, Int, String>>()
        queue.add(Triple(root, 0, ""))
        var visited = 0

        while (queue.isNotEmpty() && visited < 6000) {
            val (node, depth, parentKey) = queue.removeFirst()
            visited++
            when (node) {
                is JSONObject -> {
                    val keys = mutableListOf<String>()
                    val it = node.keys()
                    while (it.hasNext()) keys.add(it.next())

                    if (avatarUrl.isEmpty()) {
                        for (k in keys) {
                            val v = node.opt(k)
                            val lk = "$parentKey.$k".lowercase(Locale.US)
                            if (v is String && isLikelyAvatarUrl(v) &&
                                Regex("""(?:avatar|persona.*img|agent.*(?:avatar|img|pic|icon|image)|profile_pic)""").containsMatchIn(lk)
                            ) {
                                avatarUrl = v.trim()
                                break
                            }
                            if (v is JSONObject) {
                                val uri = v.optString("uri", "")
                                if (uri.isNotEmpty() && isLikelyAvatarUrl(uri) &&
                                    Regex("""(?:avatar|persona.*img|agent.*(?:avatar|img|pic|icon|image)|profile_pic)""").containsMatchIn(lk)
                                ) {
                                    avatarUrl = uri.trim()
                                    break
                                }
                            }
                        }
                    }

                    val joined = keys.joinToString(" ").lowercase(Locale.US)
                    val hasCtx = QUOTA_CTX_RE.containsMatchIn(joined) || QUOTA_CTX_RE.containsMatchIn(parentKey)
                    val hasMetric = QUOTA_METRIC_RE.containsMatchIn(joined)
                    if (hasCtx && hasMetric) {
                        var used: Double? = null
                        var remaining: Double? = null
                        var total: Double? = null
                        var extraTokens: Double? = null
                        var percent: Double? = null
                        var resetText = ""
                        var extra = Regex("""(?:extra|additional|bonus|overage)""", RegexOption.IGNORE_CASE).containsMatchIn(parentKey)
                        val isWeekly = Regex("""(?:weekly|week|plan|subscription|tier|base)""", RegexOption.IGNORE_CASE).containsMatchIn("$parentKey $joined")

                        for (k in keys) {
                            val lk = k.lowercase(Locale.US)
                            val v = node.opt(k)
                            // 优先处理重置/到期时间字段，避免数字型 Unix 时间戳被 numVal 吞掉
                            if (RESET_KEY_RE.containsMatchIn(lk)) {
                                val d = formatResetDate(v)
                                if (d.isNotEmpty()) resetText = d
                                continue
                            }
                            val n = numVal(v)
                            if (n != null) {
                                when {
                                    Regex("""(?:additional|extra|bonus|overage).*?(?:token|quota|remaining|balance|amount)?""").containsMatchIn(lk) &&
                                        !Regex("""percent|pct|ratio""").containsMatchIn(lk) -> {
                                        extraTokens = n
                                        if (n > 0) extra = true
                                    }
                                    Regex("""used|consumed|spent""").containsMatchIn(lk) && !Regex("""percent|pct|ratio""").containsMatchIn(lk) -> used = n
                                    Regex("""remaining|left|available|balance""").containsMatchIn(lk) && !Regex("""percent|pct|ratio""").containsMatchIn(lk) -> remaining = n
                                    Regex("""limit|total|allowance|cap|max""").containsMatchIn(lk) && !Regex("""percent|pct|ratio""").containsMatchIn(lk) -> total = n
                                    Regex("""percent|pct|ratio|utilization""").containsMatchIn(lk) -> {
                                        if (!NON_QUOTA_RATIO_RE.containsMatchIn(lk)) {
                                            when {
                                                lk.contains("ratio") -> if (n in 0.0..1.0) {
                                                    if (Regex("""additional|extra|bonus|overage""").containsMatchIn(lk)) extra = true
                                                    percent = (n * 1000.0).roundToInt() / 10.0
                                                }
                                                lk.contains("utilization") -> when {
                                                    n in 0.0..1.0 -> {
                                                        if (Regex("""additional|extra|bonus|overage""").containsMatchIn(lk)) extra = true
                                                        percent = (n * 1000.0).roundToInt() / 10.0
                                                    }
                                                    n > 1.0 && n <= 100.0 -> {
                                                        if (Regex("""additional|extra|bonus|overage""").containsMatchIn(lk)) extra = true
                                                        percent = (n * 10.0).roundToInt() / 10.0
                                                    }
                                                }
                                                n in 0.0..100.0 -> {
                                                    if (Regex("""additional|extra|bonus|overage""").containsMatchIn(lk)) extra = true
                                                    percent = (n * 10.0).roundToInt() / 10.0
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }

                        val tVal = total
                        val uVal = used
                        val rVal = remaining
                        if (percent == null && tVal != null && tVal > 0 && uVal != null && uVal >= 0 && uVal <= tVal * 1.05) {
                            percent = (uVal / tVal * 100.0).coerceIn(0.0, 100.0).roundToInt().toDouble()
                        } else if (percent == null && tVal != null && tVal > 0 && rVal != null && rVal >= 0 && rVal <= tVal * 1.05) {
                            percent = (100.0 - rVal / tVal * 100.0).coerceIn(0.0, 100.0).roundToInt().toDouble()
                        }
                        if (!isValidPercent(percent)) percent = null

                        val pct = percent
                        val showRem = rVal ?: (if (tVal != null && uVal != null && tVal >= uVal) tVal - uVal else extraTokens)
                        if (pct != null || showRem != null) {
                            val parts = mutableListOf<String>()
                            if (pct != null) parts.add("${if (extra) "额外" else "已用"} ${fmtPct(pct)}%")
                            if (showRem != null) parts.add("余 ${formatTokenCount(showRem)}")
                            if (resetText.isNotEmpty()) parts.add(resetText)
                            if (parts.isNotEmpty()) {
                                val rawSnap = node.toString().take(160)
                                val info = JSONObject().apply {
                                    put("text", parts.joinToString(" · "))
                                    if (pct != null) put("percent", pct) else put("percent", JSONObject.NULL)
                                    put("extra", extra)
                                    put("resetText", resetText)
                                    put("raw", rawSnap)
                                    put("updatedAt", System.currentTimeMillis())
                                }
                                val kind = when {
                                    Regex("""(?:extra|additional|bonus|overage)""", RegexOption.IGNORE_CASE).containsMatchIn(parentKey) -> "extra"
                                    isWeekly -> "weekly"
                                    extra && extraTokens == null -> "extra"
                                    else -> "single"
                                }
                                cands.add(UsageCandidate(kind, pct, showRem, resetText, rawSnap, info))
                            }
                        }
                    }

                    if (depth < 14) {
                        for (k in keys) {
                            val v = node.opt(k)
                            if (v is JSONObject || v is JSONArray) queue.add(Triple(v, depth + 1, k))
                        }
                    }
                }
                is JSONArray -> {
                    if (depth < 14) {
                        for (i in 0 until min(node.length(), 100)) {
                            val v = node.opt(i)
                            if (v is JSONObject || v is JSONArray) queue.add(Triple(v, depth + 1, parentKey))
                        }
                    }
                }
            }
        }
        return mergeCandidates(cands) to avatarUrl
    }

    /** 解析网络原始文本：兼容 for (;;); 前缀、单段 JSON、多行 NDJSON */
    fun extractFromNetworkText(rawText: String): Pair<JSONObject?, String> {
        var s = rawText.trim()
        if (s.isEmpty()) return null to ""
        if (s.startsWith("for (;;);")) s = s.removePrefix("for (;;);").trim()

        fun parseOne(chunk: String): Pair<JSONObject?, String>? {
            return try {
                val obj = if (chunk.startsWith("[")) JSONArray(chunk) else JSONObject(chunk)
                extractFromNetworkJson(obj)
            } catch (_: Exception) {
                null
            }
        }

        val lines = s.lineSequence().map { it.trim() }.filter { it.startsWith("{") || it.startsWith("[") }.toList()
        if (lines.size <= 1 && (s.startsWith("{") || s.startsWith("["))) {
            parseOne(s)?.let { return it }
        }

        var bestUsage: JSONObject? = null
        var bestAvatar = ""
        for (t in lines) {
            val found = parseOne(t) ?: continue
            if (bestAvatar.isEmpty() && found.second.isNotEmpty()) bestAvatar = found.second
            if (found.first != null && (bestUsage == null || scoreUsageInfo(found.first) > scoreUsageInfo(bestUsage))) {
                bestUsage = found.first
            }
        }
        if (bestUsage == null && bestAvatar.isEmpty() && (s.startsWith("{") || s.startsWith("["))) {
            parseOne(s)?.let { return it }
        }
        return bestUsage to bestAvatar
    }
}
