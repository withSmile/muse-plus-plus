package com.museplusplus.app

import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.InputStream
import java.util.UUID

/**
 * 本地 JSON 持久化存储，结构与桌面版 muse-data.json 保持一致
 */
class Store(private val dir: File) {
    private val file = File(dir, "muse-data.json")
    val filesDir = File(dir, "group-files").apply { mkdirs() }
    val pendingLsDir = File(dir, "pending-ls").apply { mkdirs() }
    val data: JSONObject

    fun pendingLocalStorageFile(museId: String): File = File(pendingLsDir, "$museId.json")

    init {
        dir.mkdirs()
        data = load()
    }

    companion object {
        val TEXT_EXT = setOf(
            "txt", "md", "markdown", "json", "csv", "tsv", "yaml", "yml", "xml",
            "html", "htm", "js", "ts", "py", "srt", "vtt", "log", "ini", "toml"
        )

        fun uid(prefix: String = ""): String =
            prefix + UUID.randomUUID().toString().replace("-", "").take(12)

        fun isTextFile(name: String): Boolean {
            val ext = name.substringAfterLast('.', "").lowercase()
            return ext in TEXT_EXT
        }

        fun defaultSelectors(): JSONObject = JSONObject().apply {
            put("input", "")
            put("sendButton", "")
            put("assistantMessage", "")
            put("generating", "")
            put("usage", "")
            put("avatar", "")
        }

        fun defaultData(): JSONObject = JSONObject().apply {
            put("version", 1)
            put("settings", JSONObject().apply {
                put("userName", "老大")
                put("commander", JSONObject().apply {
                    put("name", "总指挥 Bot")
                    put("tag", "Dot")
                    put("baseURL", "https://api.openai.com/v1")
                    put("apiKey", "")
                    put("model", "gpt-4o-mini")
                    put("temperature", 0.4)
                    put("autoSummary", true)
                    put("extraPrompt", "")
                })
                put("defaultMuseUrl", "https://muse.ai/")
                put("defaultSelectors", defaultSelectors())
                put("replyTimeoutSec", 300)
                put("stableMs", 3500)
                put("maxRelayHops", 6)
                put("contextMessages", 20)
            })
            put("muses", JSONArray())
            put("groups", JSONArray())
            put("messages", JSONObject())
            put("knowledge", JSONObject())
            put("files", JSONObject())
        }
    }

    private fun mergeDefaults(raw: JSONObject): JSONObject {
        val def = defaultData()
        val rawSettings = raw.optJSONObject("settings") ?: JSONObject()
        val defSettings = def.getJSONObject("settings")
        val mergedSettings = JSONObject(defSettings.toString())
        rawSettings.keys().forEach { k ->
            if (k != "commander" && k != "defaultSelectors") {
                mergedSettings.put(k, rawSettings.get(k))
            }
        }
        val mergedCmd = JSONObject(defSettings.getJSONObject("commander").toString())
        rawSettings.optJSONObject("commander")?.let { rc ->
            rc.keys().forEach { k -> mergedCmd.put(k, rc.get(k)) }
        }
        mergedSettings.put("commander", mergedCmd)

        val mergedSel = defaultSelectors()
        rawSettings.optJSONObject("defaultSelectors")?.let { rs ->
            rs.keys().forEach { k -> mergedSel.put(k, rs.get(k)) }
        }
        mergedSettings.put("defaultSelectors", mergedSel)

        raw.put("settings", mergedSettings)
        if (raw.optJSONArray("muses") == null) raw.put("muses", JSONArray())
        if (raw.optJSONArray("groups") == null) raw.put("groups", JSONArray())
        if (raw.optJSONObject("messages") == null) raw.put("messages", JSONObject())
        if (raw.optJSONObject("knowledge") == null) raw.put("knowledge", JSONObject())
        if (raw.optJSONObject("files") == null) raw.put("files", JSONObject())

        // 启动时自动清理上次退出残留的 pending / streaming 消息
        val messagesObj = raw.getJSONObject("messages")
        messagesObj.keys().forEach { gid ->
            val arr = messagesObj.optJSONArray(gid) ?: return@forEach
            for (i in 0 until arr.length()) {
                val m = arr.optJSONObject(i) ?: continue
                val st = m.optString("status")
                if (st == "pending" || st == "streaming") {
                    m.put("status", "error")
                    if (m.optString("text").isEmpty()) {
                        m.put("text", "（上次等待回复时已中断，可点击“拉取最新回复”同步网页内容）")
                    }
                }
            }
        }
        return raw
    }

    private fun load(): JSONObject {
        return try {
            if (file.exists()) mergeDefaults(JSONObject(file.readText(Charsets.UTF_8)))
            else defaultData()
        } catch (_: Exception) {
            defaultData()
        }
    }

    @Synchronized
    fun flush() {
        val tmp = File(dir, "muse-data.json.tmp")
        tmp.writeText(data.toString(2), Charsets.UTF_8)
        if (!tmp.renameTo(file)) {
            file.writeText(tmp.readText(Charsets.UTF_8), Charsets.UTF_8)
            tmp.delete()
        }
    }

    @Synchronized
    fun settings(): JSONObject = data.getJSONObject("settings")

    @Synchronized
    fun saveSettings(patch: JSONObject): JSONObject {
        val s = settings()
        patch.keys().forEach { k ->
            when (k) {
                "commander" -> {
                    val dst = s.getJSONObject("commander")
                    patch.optJSONObject("commander")?.let { src ->
                        src.keys().forEach { ck -> dst.put(ck, src.get(ck)) }
                    }
                }
                "defaultSelectors" -> {
                    val dst = s.getJSONObject("defaultSelectors")
                    patch.optJSONObject("defaultSelectors")?.let { src ->
                        src.keys().forEach { sk -> dst.put(sk, src.get(sk)) }
                    }
                }
                else -> s.put(k, patch.get(k))
            }
        }
        flush()
        return JSONObject(s.toString())
    }

    // ---------- Muse ----------
    @Synchronized
    fun listMuses(): JSONArray = JSONArray(data.getJSONArray("muses").toString())

    @Synchronized
    fun getMuse(id: String): JSONObject? {
        val arr = data.getJSONArray("muses")
        for (i in 0 until arr.length()) {
            val m = arr.getJSONObject(i)
            if (m.optString("id") == id) return m
        }
        return null
    }

    @Synchronized
    fun addMuse(input: JSONObject): JSONObject {
        val id = uid("m_")
        val sel = JSONObject(settings().getJSONObject("defaultSelectors").toString())
        input.optJSONObject("selectors")?.let { rs ->
            rs.keys().forEach { k -> sel.put(k, rs.get(k)) }
        }
        val avatar = input.optString("avatar", "")
        val muse = JSONObject().apply {
            put("id", id)
            put("name", input.optString("name", "新 Muse").ifBlank { "新 Muse" })
            put("role", input.optString("role", ""))
            put("avatar", avatar)
            put("avatarSource", if (avatar.isNotEmpty()) "manual" else "")
            put("url", input.optString("url", settings().optString("defaultMuseUrl", "https://muse.ai/")))
            put("profileName", "muse_$id")
            put("selectors", sel)
            put("usageText", "")
            put("usageInfo", JSONObject.NULL)
            put("stats", JSONObject().apply {
                put("sentChars", 0)
                put("recvChars", 0)
                put("tasks", 0)
            })
            put("createdAt", System.currentTimeMillis())
        }
        data.getJSONArray("muses").put(muse)
        flush()
        return JSONObject(muse.toString())
    }

    @Synchronized
    fun updateMuse(id: String, patch: JSONObject): JSONObject? {
        val m = getMuse(id) ?: return null
        patch.keys().forEach { k ->
            if (k == "id" || k == "profileName") return@forEach
            if (k == "selectors") {
                val dst = m.optJSONObject("selectors") ?: defaultSelectors()
                patch.optJSONObject("selectors")?.let { src ->
                    src.keys().forEach { sk -> dst.put(sk, src.get(sk)) }
                }
                m.put("selectors", dst)
            } else {
                m.put(k, patch.get(k))
            }
        }
        flush()
        return JSONObject(m.toString())
    }

    @Synchronized
    fun removeMuse(id: String) {
        val arr = data.getJSONArray("muses")
        val next = JSONArray()
        for (i in 0 until arr.length()) {
            val m = arr.getJSONObject(i)
            if (m.optString("id") != id) next.put(m)
        }
        data.put("muses", next)

        val groups = data.getJSONArray("groups")
        for (i in 0 until groups.length()) {
            val g = groups.getJSONObject(i)
            val members = g.optJSONArray("memberIds") ?: continue
            val filtered = JSONArray()
            for (j in 0 until members.length()) {
                val mid = members.getString(j)
                if (mid != id) filtered.put(mid)
            }
            g.put("memberIds", filtered)
        }
        flush()
    }

    // ---------- 群聊 ----------
    @Synchronized
    fun listGroups(): JSONArray = JSONArray(data.getJSONArray("groups").toString())

    @Synchronized
    fun getGroup(id: String): JSONObject? {
        val arr = data.getJSONArray("groups")
        for (i in 0 until arr.length()) {
            val g = arr.getJSONObject(i)
            if (g.optString("id") == id) return g
        }
        return null
    }

    @Synchronized
    fun addGroup(name: String, memberIds: JSONArray): JSONObject {
        val id = uid("g_")
        val g = JSONObject().apply {
            put("id", id)
            put("name", name.ifBlank { "新群聊" })
            put("memberIds", memberIds)
            put("pinned", false)
            put("mode", "commander")
            put("createdAt", System.currentTimeMillis())
        }
        data.getJSONArray("groups").put(g)
        data.getJSONObject("messages").put(id, JSONArray())
        data.getJSONObject("knowledge").put(id, JSONArray())
        data.getJSONObject("files").put(id, JSONArray())
        File(filesDir, id).mkdirs()
        flush()
        return JSONObject(g.toString())
    }

    @Synchronized
    fun updateGroup(id: String, patch: JSONObject): JSONObject? {
        val g = getGroup(id) ?: return null
        patch.keys().forEach { k ->
            if (k != "id") g.put(k, patch.get(k))
        }
        flush()
        return JSONObject(g.toString())
    }

    @Synchronized
    fun removeGroup(id: String) {
        val arr = data.getJSONArray("groups")
        val next = JSONArray()
        for (i in 0 until arr.length()) {
            val g = arr.getJSONObject(i)
            if (g.optString("id") != id) next.put(g)
        }
        data.put("groups", next)
        data.getJSONObject("messages").remove(id)
        data.getJSONObject("knowledge").remove(id)
        data.getJSONObject("files").remove(id)
        File(filesDir, id).deleteRecursively()
        flush()
    }

    // ---------- 消息 ----------
    @Synchronized
    fun getMessages(groupId: String): JSONArray {
        val obj = data.getJSONObject("messages")
        if (obj.optJSONArray(groupId) == null) obj.put(groupId, JSONArray())
        return JSONArray(obj.getJSONArray(groupId).toString())
    }

    @Synchronized
    fun lastMessages(): JSONObject {
        val out = JSONObject()
        val groups = data.getJSONArray("groups")
        val msgsObj = data.getJSONObject("messages")
        for (i in 0 until groups.length()) {
            val gid = groups.getJSONObject(i).optString("id")
            val arr = msgsObj.optJSONArray(gid)
            if (arr != null && arr.length() > 0) out.put(gid, arr.getJSONObject(arr.length() - 1))
            else out.put(gid, JSONObject.NULL)
        }
        return out
    }

    @Synchronized
    fun addMessage(groupId: String, msg: JSONObject): JSONObject {
        val m = JSONObject().apply {
            put("id", uid("msg_"))
            put("groupId", groupId)
            put("ts", System.currentTimeMillis())
            put("status", "done")
            put("mentions", JSONArray())
        }
        msg.keys().forEach { k -> m.put(k, msg.get(k)) }
        val msgsObj = data.getJSONObject("messages")
        val arr = msgsObj.optJSONArray(groupId) ?: JSONArray().also { msgsObj.put(groupId, it) }
        arr.put(m)
        flush()
        return JSONObject(m.toString())
    }

    @Synchronized
    fun updateMessage(groupId: String, id: String, patch: JSONObject): JSONObject? {
        val arr = data.getJSONObject("messages").optJSONArray(groupId) ?: return null
        for (i in 0 until arr.length()) {
            val m = arr.getJSONObject(i)
            if (m.optString("id") == id) {
                patch.keys().forEach { k -> m.put(k, patch.get(k)) }
                flush()
                return JSONObject(m.toString())
            }
        }
        return null
    }

    @Synchronized
    fun clearMessages(groupId: String) {
        data.getJSONObject("messages").put(groupId, JSONArray())
        flush()
    }

    // ---------- 知识库 ----------
    @Synchronized
    fun listKnowledge(groupId: String): JSONArray {
        val obj = data.getJSONObject("knowledge")
        if (obj.optJSONArray(groupId) == null) obj.put(groupId, JSONArray())
        return JSONArray(obj.getJSONArray(groupId).toString())
    }

    @Synchronized
    fun addKnowledge(groupId: String, title: String, content: String): JSONObject {
        val item = JSONObject().apply {
            put("id", uid("k_"))
            put("title", title.ifBlank { "未命名资料" })
            put("content", content)
            put("createdAt", System.currentTimeMillis())
        }
        val obj = data.getJSONObject("knowledge")
        val arr = obj.optJSONArray(groupId) ?: JSONArray().also { obj.put(groupId, it) }
        arr.put(item)
        flush()
        return JSONObject(item.toString())
    }

    @Synchronized
    fun updateKnowledge(groupId: String, id: String, title: String, content: String): JSONObject? {
        val arr = data.getJSONObject("knowledge").optJSONArray(groupId) ?: return null
        for (i in 0 until arr.length()) {
            val k = arr.getJSONObject(i)
            if (k.optString("id") == id) {
                k.put("title", title.ifBlank { "未命名资料" })
                k.put("content", content)
                flush()
                return JSONObject(k.toString())
            }
        }
        return null
    }

    @Synchronized
    fun removeKnowledge(groupId: String, id: String) {
        val obj = data.getJSONObject("knowledge")
        val arr = obj.optJSONArray(groupId) ?: return
        val next = JSONArray()
        for (i in 0 until arr.length()) {
            val k = arr.getJSONObject(i)
            if (k.optString("id") != id) next.put(k)
        }
        obj.put(groupId, next)
        flush()
    }

    // ---------- 群文件 ----------
    @Synchronized
    fun listFiles(groupId: String): JSONArray {
        val obj = data.getJSONObject("files")
        val arr = obj.optJSONArray(groupId) ?: JSONArray().also { obj.put(groupId, it) }
        val out = JSONArray()
        for (i in 0 until arr.length()) {
            val f = JSONObject(arr.getJSONObject(i).toString())
            f.put("text", isTextFile(f.optString("name")))
            out.put(f)
        }
        return out
    }

    @Synchronized
    fun addFileFromStream(groupId: String, name: String, stream: InputStream): JSONObject {
        val dir = File(filesDir, groupId).apply { mkdirs() }
        val id = uid("f_")
        val safeName = name.replace(Regex("[\\\\/:*?\"<>|]"), "_").ifBlank { "file" }
        val dest = File(dir, "${id}_$safeName")
        dest.outputStream().use { out -> stream.copyTo(out) }
        val f = JSONObject().apply {
            put("id", id)
            put("name", safeName)
            put("path", dest.absolutePath)
            put("size", dest.length())
            put("addedAt", System.currentTimeMillis())
        }
        val obj = data.getJSONObject("files")
        val arr = obj.optJSONArray(groupId) ?: JSONArray().also { obj.put(groupId, it) }
        arr.put(f)
        flush()
        return JSONObject(f.toString()).apply { put("text", isTextFile(safeName)) }
    }

    @Synchronized
    fun removeFile(groupId: String, id: String) {
        val obj = data.getJSONObject("files")
        val arr = obj.optJSONArray(groupId) ?: return
        val next = JSONArray()
        for (i in 0 until arr.length()) {
            val f = arr.getJSONObject(i)
            if (f.optString("id") == id) {
                try { File(f.optString("path")).delete() } catch (_: Exception) {}
            } else {
                next.put(f)
            }
        }
        obj.put(groupId, next)
        flush()
    }

    // ---------- 桌面端迁移包导入 ----------
    @Synchronized
    fun importMigrationPack(pack: JSONObject): JSONObject {
        MigrationPack.validate(pack)

        // 合并设置
        pack.optJSONObject("settings")?.let { srcSettings ->
            saveSettings(srcSettings)
        }

        // 重建 muses（保留精确 id 并强制绑定 profileName = "muse_$id"）
        val srcMuses = pack.optJSONArray("muses") ?: JSONArray()
        val nextMuses = JSONArray()
        for (i in 0 until srcMuses.length()) {
            val raw = srcMuses.optJSONObject(i) ?: continue
            val id = raw.optString("id").trim().ifEmpty { uid("m_") }
            val sel = defaultSelectors()
            raw.optJSONObject("selectors")?.let { rs ->
                rs.keys().forEach { k -> sel.put(k, rs.get(k)) }
            }
            val rawStats = raw.optJSONObject("stats")
            val m = JSONObject().apply {
                put("id", id)
                put("name", raw.optString("name", "Muse").ifBlank { "Muse" })
                put("role", raw.optString("role", ""))
                put("avatar", raw.optString("avatar", ""))
                put("avatarSource", raw.optString("avatarSource", ""))
                put("remoteName", raw.optString("remoteName", ""))
                put("url", raw.optString("url", settings().optString("defaultMuseUrl", "https://muse.ai/")))
                put("profileName", "muse_$id")
                put("selectors", sel)
                put("usageText", raw.optString("usageText", ""))
                put("usageInfo", raw.opt("usageInfo") ?: JSONObject.NULL)
                put("stats", JSONObject().apply {
                    put("sentChars", rawStats?.optLong("sentChars", 0L) ?: 0L)
                    put("recvChars", rawStats?.optLong("recvChars", 0L) ?: 0L)
                    put("tasks", rawStats?.optLong("tasks", 0L) ?: 0L)
                })
                put("createdAt", raw.optLong("createdAt", System.currentTimeMillis()))
            }
            nextMuses.put(m)
        }
        data.put("muses", nextMuses)

        // 替换 groups
        val srcGroups = pack.optJSONArray("groups") ?: JSONArray()
        val nextGroups = JSONArray()
        for (i in 0 until srcGroups.length()) {
            val raw = srcGroups.optJSONObject(i) ?: continue
            val gid = raw.optString("id").trim().ifEmpty { uid("g_") }
            val g = JSONObject().apply {
                put("id", gid)
                put("name", raw.optString("name", "群聊").ifBlank { "群聊" })
                put("memberIds", raw.optJSONArray("memberIds") ?: JSONArray())
                put("pinned", raw.optBoolean("pinned", false))
                put("mode", raw.optString("mode", "commander"))
                put("peerLinks", raw.optJSONArray("peerLinks") ?: JSONArray())
                put("createdAt", raw.optLong("createdAt", System.currentTimeMillis()))
            }
            nextGroups.put(g)
        }
        data.put("groups", nextGroups)

        // 合并 knowledge
        pack.optJSONObject("knowledge")?.let { srcKb ->
            val kbObj = JSONObject()
            srcKb.keys().forEach { gid ->
                val arr = srcKb.optJSONArray(gid)
                if (arr != null) kbObj.put(gid, JSONArray(arr.toString()))
            }
            data.put("knowledge", kbObj)
        }

        // 可选 messages（并清理残留 pending/streaming）
        pack.optJSONObject("messages")?.let { srcMsgs ->
            val msgsObj = JSONObject()
            srcMsgs.keys().forEach { gid ->
                val arr = srcMsgs.optJSONArray(gid) ?: return@forEach
                val copied = JSONArray(arr.toString())
                for (i in 0 until copied.length()) {
                    val m = copied.optJSONObject(i) ?: continue
                    val st = m.optString("status")
                    if (st == "pending" || st == "streaming") {
                        m.put("status", "error")
                        if (m.optString("text").isEmpty()) {
                            m.put("text", "（上次等待回复时已中断，可点击“拉取最新回复”同步网页内容）")
                        }
                    }
                }
                msgsObj.put(gid, copied)
            }
            data.put("messages", msgsObj)
        }

        // 清理旧的待注入 localStorage 文件
        try {
            pendingLsDir.listFiles()?.forEach { it.delete() }
        } catch (_: Exception) {}

        flush()
        return JSONObject().apply {
            put("museCount", nextMuses.length())
            put("groupCount", nextGroups.length())
        }
    }
}
