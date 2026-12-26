package com.museplusplus.app

import java.io.File
import kotlin.math.sqrt

/**
 * 知识库与文本群文件切块检索（中文二元组 + 英文单词）
 */
object Knowledge {
    private data class Doc(val title: String, val content: String)
    private data class Scored(val title: String, val text: String, val score: Double)

    private fun chunk(text: String, size: Int = 600): List<String> {
        val paras = text.split(Regex("\\n{2,}"))
        val out = mutableListOf<String>()
        var buf = ""
        for (p in paras) {
            if (buf.isNotEmpty() && (buf.length + 2 + p.length) > size) {
                out.add(buf)
                buf = ""
            }
            if (p.length > size) {
                var i = 0
                while (i < p.length) {
                    out.add(p.substring(i, minOf(i + size, p.length)))
                    i += size
                }
            } else {
                buf = if (buf.isEmpty()) p else "$buf\n\n$p"
            }
        }
        if (buf.isNotEmpty()) out.add(buf)
        return out
    }

    private fun features(text: String): Set<String> {
        val s = text.lowercase()
        val set = mutableSetOf<String>()
        Regex("[a-z0-9_]{2,}").findAll(s).forEach { set.add(it.value) }
        val han = s.replace(Regex("[^\\u4e00-\\u9fff]"), "")
        for (i in 0 until han.length - 1) set.add(han.substring(i, i + 2))
        return set
    }

    fun retrieve(store: Store, groupId: String, query: String, maxChars: Int = 2500): String {
        val docs = mutableListOf<Doc>()
        val kbs = store.listKnowledge(groupId)
        for (i in 0 until kbs.length()) {
            val k = kbs.getJSONObject(i)
            docs.add(Doc(k.optString("title"), k.optString("content")))
        }
        val files = store.listFiles(groupId)
        for (i in 0 until files.length()) {
            val f = files.getJSONObject(i)
            val name = f.optString("name")
            if (Store.isTextFile(name) && f.optLong("size") < 2L * 1024 * 1024) {
                try {
                    val content = File(f.optString("path")).readText(Charsets.UTF_8)
                    docs.add(Doc("文件:$name", content))
                } catch (_: Exception) {}
            }
        }
        if (docs.isEmpty()) return ""

        val q = features(query)
        val scored = mutableListOf<Scored>()
        for (d in docs) {
            for (c in chunk(d.content)) {
                val f = features(c)
                var hit = 0
                for (t in q) if (t in f) hit++
                scored.add(Scored(d.title, c, hit / sqrt((f.size + 1).toDouble())))
            }
        }
        scored.sortByDescending { it.score }

        val total = docs.sumOf { it.content.length }
        val picked = if (total <= maxChars) scored else scored.filter { it.score > 0.0 }
        val sb = StringBuilder()
        for (s in picked) {
            val piece = "《${s.title}》\n${s.text.trim()}\n\n"
            if (sb.length + piece.length > maxChars) break
            sb.append(piece)
        }
        return sb.toString().trim()
    }
}
