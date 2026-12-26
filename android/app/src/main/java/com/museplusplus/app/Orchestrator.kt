package com.museplusplus.app

import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap

/**
 * 群聊编排器：支持 @提及、广播、总指挥拆解与自动汇总、成员间 @ 接力
 */
class Orchestrator(
    private val store: Store,
    private val askMuse: suspend (museId: String, prompt: String, onProgress: (String) -> Unit) -> Pair<String, Boolean>,
    private val emit: (channel: String, payload: JSONObject) -> Unit
) {
    data class MentionResult(val all: Boolean, val commander: Boolean, val museIds: List<String>)

    private val rounds = ConcurrentHashMap<String, Int>()
    private val allWords = listOf("所有人", "全体", "all")
    private val cmdAliases = listOf("总指挥")

    private fun cmdCfg(): JSONObject = store.settings().getJSONObject("commander")

    private fun membersOf(group: JSONObject): List<JSONObject> {
        val arr = group.optJSONArray("memberIds") ?: return emptyList()
        val out = mutableListOf<JSONObject>()
        for (i in 0 until arr.length()) {
            store.getMuse(arr.getString(i))?.let { out.add(it) }
        }
        return out
    }

    private fun post(groupId: String, msg: JSONObject): JSONObject {
        val saved = store.addMessage(groupId, msg)
        emit("message:new", saved)
        return saved
    }

    private fun update(groupId: String, id: String, patch: JSONObject): JSONObject? {
        val saved = store.updateMessage(groupId, id, patch)
        if (saved != null) emit("message:update", saved)
        return saved
    }

    private fun system(groupId: String, text: String) {
        post(groupId, JSONObject().apply {
            put("senderType", "system")
            put("senderName", "系统")
            put("text", text)
        })
    }

    private fun roundOf(groupId: String): Int = rounds[groupId] ?: 0

    fun stop(groupId: String) {
        rounds[groupId] = roundOf(groupId) + 1
        system(groupId, "已停止本轮调度（已发出的 Muse 网页请求可能仍在生成）。")
    }

    fun parseMentions(group: JSONObject, text: String): MentionResult {
        val members = membersOf(group).sortedByDescending { it.optString("name").length }
        val cmdNames = (listOf(cmdCfg().optString("name")) + cmdAliases)
            .filter { it.isNotEmpty() }.sortedByDescending { it.length }
        var rest = text
        var all = false
        var commander = false
        val museIds = mutableListOf<String>()

        for (w in allWords) {
            if (Regex("@${Regex.escape(w)}(?![\\w\\u4e00-\\u9fff])", RegexOption.IGNORE_CASE).containsMatchIn(rest)) {
                all = true
            }
        }
        for (n in cmdNames) {
            val re = Regex("@${Regex.escape(n)}")
            if (re.containsMatchIn(rest)) {
                commander = true
                rest = re.replace(rest, " ")
            }
        }
        for (m in members) {
            val name = m.optString("name")
            if (name.isEmpty()) continue
            val re = Regex("@${Regex.escape(name)}")
            if (re.containsMatchIn(rest)) {
                museIds.add(m.optString("id"))
                rest = re.replace(rest, " ")
            }
        }
        return MentionResult(all, commander, museIds)
    }

    private fun history(groupId: String, excludeId: String, limit: Int): String {
        val list = store.getMessages(groupId)
        val filtered = mutableListOf<String>()
        for (i in 0 until list.length()) {
            val m = list.getJSONObject(i)
            val text = m.optString("text")
            if (m.optString("id") == excludeId) continue
            if (m.optString("status") == "pending") continue
            if (m.optString("senderType") == "system") continue
            if (text.isEmpty()) continue
            val clipped = if (text.length > 800) text.take(800) + "…" else text
            filtered.add("[${m.optString("senderName")}] $clipped")
        }
        return filtered.takeLast(limit).joinToString("\n")
    }

    suspend fun handleUserMessage(groupId: String, text: String) {
        val group = store.getGroup(groupId) ?: throw IllegalArgumentException("群不存在")
        val s = store.settings()
        val userName = s.optString("userName", "老大")
        val mention = parseMentions(group, text)
        val userMsg = post(groupId, JSONObject().apply {
            put("senderType", "user")
            put("senderName", userName)
            put("text", text)
            put("mentions", JSONArray(mention.museIds))
        })
        val round = roundOf(groupId)
        val members = membersOf(group)
        if (members.isEmpty()) {
            system(groupId, "群里还没有 Muse 成员，请点击右上角群设置添加成员。")
            return
        }

        try {
            val mode = group.optString("mode", "commander")
            when {
                mention.all -> coroutineScope {
                    members.map { m ->
                        async { dispatch(groupId, m.optString("id"), text, userName, 0, round, userMsg.optString("id")) }
                    }.awaitAll()
                }
                mention.museIds.isNotEmpty() && !mention.commander -> coroutineScope {
                    mention.museIds.map { id ->
                        async { dispatch(groupId, id, text, userName, 0, round, userMsg.optString("id")) }
                    }.awaitAll()
                }
                Commander.isConfigured(cmdCfg()) && mode != "broadcast" ->
                    commanderTurn(groupId, text, userName, 0, round)
                else -> {
                    if (mode != "broadcast") {
                        system(groupId, "总指挥未配置 API，已改为广播给所有成员。可在设置中填写 OpenAI 兼容接口（或直接 @成员）。")
                    }
                    coroutineScope {
                        members.map { m ->
                            async { dispatch(groupId, m.optString("id"), text, userName, 0, round, userMsg.optString("id")) }
                        }.awaitAll()
                    }
                }
            }
        } catch (e: Exception) {
            system(groupId, "调度出错：${e.message}")
        }
    }

    private suspend fun commanderTurn(groupId: String, input: String, fromName: String, hop: Int, round: Int) {
        val group = store.getGroup(groupId) ?: return
        val cfg = cmdCfg()
        val s = store.settings()
        val pending = post(groupId, JSONObject().apply {
            put("senderType", "commander")
            put("senderName", cfg.optString("name", "总指挥 Bot"))
            put("text", "")
            put("status", "pending")
        })
        val members = membersOf(group)
        val planRes = try {
            Commander.plan(
                cfg = cfg,
                userName = s.optString("userName", "老大"),
                groupName = group.optString("name"),
                members = members,
                history = history(groupId, pending.optString("id"), s.optInt("contextMessages", 20)),
                knowledge = Knowledge.retrieve(store, groupId, input),
                files = store.listFiles(groupId),
                input = input,
                fromName = fromName
            )
        } catch (e: Exception) {
            update(groupId, pending.optString("id"), JSONObject().put("status", "error").put("text", "总指挥出错：${e.message}"))
            return
        }
        if (roundOf(groupId) != round) {
            update(groupId, pending.optString("id"), JSONObject().put("status", "done").put("text", "（已停止）"))
            return
        }

        val nameToId = members.associate { it.optString("name") to it.optString("id") }
        val lines = mutableListOf<String>()
        if (planRes.reply.isNotEmpty()) lines.add(planRes.reply)
        planRes.assignments.forEach { lines.add("@${it.member} ${it.task}") }
        val mentionIds = JSONArray(planRes.assignments.mapNotNull { nameToId[it.member] })
        update(groupId, pending.optString("id"), JSONObject().apply {
            put("status", "done")
            put("text", lines.joinToString("\n\n").ifEmpty { "收到。" })
            put("mentions", mentionIds)
        })

        if (planRes.assignments.isEmpty()) return
        val results = coroutineScope {
            planRes.assignments.mapNotNull { a ->
                val targetId = nameToId[a.member] ?: return@mapNotNull null
                async { dispatch(groupId, targetId, a.task, cfg.optString("name", "总指挥 Bot"), hop + 1, round, pending.optString("id")) }
            }.awaitAll().filterNotNull()
        }

        if (cfg.optBoolean("autoSummary", true) && results.size > 1 && roundOf(groupId) == round) {
            val sum = post(groupId, JSONObject().apply {
                put("senderType", "commander")
                put("senderName", cfg.optString("name", "总指挥 Bot"))
                put("text", "")
                put("status", "pending")
            })
            try {
                val summary = Commander.summarize(
                    cfg,
                    s.optString("userName", "老大"),
                    group.optString("name"),
                    history(groupId, sum.optString("id"), 6),
                    results
                )
                update(groupId, sum.optString("id"), JSONObject().put("status", "done").put("text", summary))
            } catch (e: Exception) {
                update(groupId, sum.optString("id"), JSONObject().put("status", "error").put("text", "汇总失败：${e.message}"))
            }
        }
    }

    private suspend fun dispatch(
        groupId: String,
        museId: String,
        task: String,
        fromName: String,
        hop: Int,
        round: Int,
        replyToId: String
    ): Pair<String, String>? {
        val s = store.settings()
        val group = store.getGroup(groupId) ?: return null
        val muse = store.getMuse(museId) ?: return null
        if (roundOf(groupId) != round) return null
        val maxHops = s.optInt("maxRelayHops", 6)
        if (hop > maxHops) {
            system(groupId, "接力次数超过上限（$maxHops），已停止向「${muse.optString("name")}」继续转发。")
            return null
        }

        val msg = post(groupId, JSONObject().apply {
            put("senderType", "muse")
            put("senderId", museId)
            put("senderName", muse.optString("name"))
            put("text", "")
            put("status", "pending")
            put("replyTo", replyToId)
        })
        val prompt = buildMusePrompt(group, muse, task, fromName, msg.optString("id"))
        val (reply, timeout) = try {
            askMuse(museId, prompt) { progress ->
                update(groupId, msg.optString("id"), JSONObject().put("status", "streaming").put("text", progress))
            }
        } catch (e: Exception) {
            update(groupId, msg.optString("id"), JSONObject().put("status", "error").put("text", "「${muse.optString("name")}」出错：${e.message}"))
            return null
        }
        update(groupId, msg.optString("id"), JSONObject().put("status", if (timeout) "timeout" else "done").put("text", reply))
        if (roundOf(groupId) != round) return muse.optString("name") to reply

        val mention = parseMentions(group, reply)
        val targets = mention.museIds.filter { it != museId }
        if (targets.isNotEmpty()) {
            update(groupId, msg.optString("id"), JSONObject().put("mentions", JSONArray(targets)))
        }
        coroutineScope {
            val jobs = targets.map { tid ->
                async { dispatch(groupId, tid, reply, muse.optString("name"), hop + 1, round, msg.optString("id")) }
            }.toMutableList()
            if (mention.commander && Commander.isConfigured(cmdCfg())) {
                jobs.add(async { commanderTurn(groupId, reply, muse.optString("name"), hop + 1, round); null })
            }
            jobs.awaitAll()
        }
        return muse.optString("name") to reply
    }

    private fun buildMusePrompt(group: JSONObject, muse: JSONObject, task: String, fromName: String, excludeId: String): String {
        val s = store.settings()
        val others = membersOf(group)
            .filter { it.optString("id") != muse.optString("id") }
            .joinToString("、") { m ->
                val role = m.optString("role")
                if (role.isNotEmpty()) "${m.optString("name")}（$role）" else m.optString("name")
            }.ifEmpty { "无" }

        val parts = mutableListOf(
            "【Muse++ 群聊「${group.optString("name")}」】",
            "你是群成员「${muse.optString("name")}」。${muse.optString("role").let { if (it.isNotEmpty()) "你的职责：$it" else "" }}",
            "群里还有：$others；${cmdCfg().optString("name", "总指挥 Bot")} 负责统筹调度；${s.optString("userName", "老大")} 是用户（老大）。"
        )
        val hist = history(group.optString("id"), excludeId, minOf(12, s.optInt("contextMessages", 20)))
        if (hist.isNotEmpty()) parts.add("—— 最近群消息 ——\n$hist")
        val kb = Knowledge.retrieve(store, group.optString("id"), task, 2000)
        if (kb.isNotEmpty()) parts.add("—— 群知识库参考 ——\n$kb")
        val files = store.listFiles(group.optString("id"))
        if (files.length() > 0) {
            val names = (0 until files.length()).map { "- " + files.getJSONObject(it).optString("name") }
            parts.add("—— 群文件 ——\n" + names.joinToString("\n"))
        }
        parts.add("—— 本条消息随附上传的文件 ——\n无（当前移动端未上传图片/视频/文件附件；如果对方文字中声称发了原图或文件，说明附件未送达，请直接说明缺文件，不要先回答“已收到”）。")
        parts.add("—— 来自 $fromName 的消息 ——\n$task")
        parts.add("回复与接力约定：\n1. 直接给出你在群里的回复（不要复述以上说明）。\n2. 阶段性确认或“正在生成中”时不要 @ 其他成员；等成品产出后再另起一行写“@成员名 具体要求”；需要总指挥决策写“@总指挥”。")
        return parts.joinToString("\n\n")
    }
}
