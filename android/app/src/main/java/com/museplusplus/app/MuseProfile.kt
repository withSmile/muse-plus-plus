package com.museplusplus.app

import org.json.JSONObject
import java.util.Locale
import kotlin.math.abs
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.roundToLong

/**
 * 中英文额度 / 词元解析器，与桌面版 museProfile.js 对齐
 */
object MuseProfile {
    private val MONTH_MAP = mapOf(
        "jan" to 1, "january" to 1, "feb" to 2, "february" to 2, "mar" to 3, "march" to 3,
        "apr" to 4, "april" to 4, "may" to 5, "jun" to 6, "june" to 6, "jul" to 7, "july" to 7,
        "aug" to 8, "august" to 8, "sep" to 9, "sept" to 9, "september" to 9,
        "oct" to 10, "october" to 10, "nov" to 11, "november" to 11, "dec" to 12, "december" to 12
    )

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

    fun formatResetDate(raw: String): String {
        val s = raw.trim()
        if (s.isEmpty()) return ""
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
        Regex("""(\d{4})-(\d{2})-(\d{2})""").find(s)?.let {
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

    fun parseUsageText(rawText: String): JSONObject? {
        val raw = rawText.replace(Regex("\\s+"), " ").trim()
        if (raw.isEmpty()) return null

        var extra = Regex("""(?:额外|extra|additional|bonus|overage)""", RegexOption.IGNORE_CASE).containsMatchIn(raw)
        val resetText = formatResetDate(raw)
        var percent: Double? = null

        val zhExtra = Regex("""额外\s*(\d{1,3}(?:\.\d+)?)\s*%""").find(raw)
        val enExtra = Regex("""(?:extra|additional|bonus)\s*(\d{1,3}(?:\.\d+)?)\s*%|(\d{1,3}(?:\.\d+)?)\s*%\s*(?:extra|additional|bonus)""", RegexOption.IGNORE_CASE).find(raw)
        val zhUsed = Regex("""(?:已用|使用|消耗)\s*(\d{1,3}(?:\.\d+)?)\s*%""").find(raw)
        val enUsed = Regex("""(\d{1,3}(?:\.\d+)?)\s*%\s*(?:used|consumed|spent)""", RegexOption.IGNORE_CASE).find(raw)
        val zhRemPct = Regex("""(?:剩余|余)\s*(\d{1,3}(?:\.\d+)?)\s*%""").find(raw)
        val enLeft = Regex("""(\d{1,3}(?:\.\d+)?)\s*%\s*(?:left|remaining)""", RegexOption.IGNORE_CASE).find(raw)
        val anyPct = Regex("""(\d{1,3}(?:\.\d+)?)\s*%""").find(raw)

        when {
            zhExtra != null -> { percent = min(100.0, zhExtra.groupValues[1].toDouble()); extra = true }
            enExtra != null -> { percent = min(100.0, (enExtra.groupValues[1].ifEmpty { enExtra.groupValues[2] }).toDouble()); extra = true }
            zhUsed != null -> percent = min(100.0, zhUsed.groupValues[1].toDouble())
            enUsed != null -> percent = min(100.0, enUsed.groupValues[1].toDouble())
            zhRemPct != null -> percent = (100.0 - zhRemPct.groupValues[1].toDouble()).coerceIn(0.0, 100.0)
            enLeft != null -> percent = (100.0 - enLeft.groupValues[1].toDouble()).coerceIn(0.0, 100.0)
            anyPct != null -> percent = min(100.0, anyPct.groupValues[1].toDouble())
        }

        var remText = ""
        Regex("""(?:剩余|余)\s*([\d.,]+)\s*(亿|万)?\s*(?:个)?(?:词元|tokens?)""", RegexOption.IGNORE_CASE).find(raw)?.let { m ->
            parseScaled(m.groupValues[1], m.groupValues[2])?.let { remText = "余 ${formatTokenCount(it)}" }
        }
        if (remText.isEmpty()) {
            Regex("""([\d.,]+)\s*(billion|million|thousand|[bmk])?\s*(?:muse\s+)?tokens?\s*(?:left|remaining)""", RegexOption.IGNORE_CASE).find(raw)?.let { m ->
                parseScaled(m.groupValues[1], m.groupValues[2])?.let { remText = "余 ${formatTokenCount(it)}" }
            }
        }

        Regex("""([\d.,]+)\s*(b|m|k|亿|万)?\s*/\s*([\d.,]+)\s*(b|m|k|亿|万)?\s*(?:muse\s+)?(?:tokens?|词元)""", RegexOption.IGNORE_CASE).find(raw)?.let { m ->
            val used = parseScaled(m.groupValues[1], m.groupValues[2])
            val total = parseScaled(m.groupValues[3], m.groupValues[4])
            if (used != null && total != null && total > 0) {
                if (percent == null) percent = min(100.0, (used / total * 100.0).roundToInt().toDouble())
                if (remText.isEmpty() && total >= used) remText = "余 ${formatTokenCount(total - used)}"
            }
        }

        val text = if (percent != null || remText.isNotEmpty()) {
            val parts = mutableListOf<String>()
            if (percent != null) {
                val pStr = if (abs(percent - percent.roundToInt()) < 0.05) percent.roundToInt().toString()
                else String.format(Locale.US, "%.1f", percent)
                parts.add("${if (extra) "额外" else "已用"} $pStr%")
            }
            if (remText.isNotEmpty()) parts.add(remText)
            if (resetText.isNotEmpty()) parts.add(resetText)
            parts.joinToString(" · ")
        } else {
            raw.take(80)
        }

        return JSONObject().apply {
            put("text", text)
            if (percent != null) put("percent", percent) else put("percent", JSONObject.NULL)
            put("extra", extra)
            put("resetText", resetText)
            put("raw", raw.take(160))
            put("updatedAt", System.currentTimeMillis())
        }
    }
}
