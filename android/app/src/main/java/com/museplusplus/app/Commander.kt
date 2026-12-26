package com.museplusplus.app

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/**
 * 总指挥 API 驱动（OpenAI 兼容 Chat Completions 接口）
 */
object Commander {
    data class Assignment(val member: String, val task: String)
    data class PlanResult(val reply: String, val assignments: List<Assignment>)

    fun isConfigured(cfg: JSONObject?): Boolean {
        if (cfg == null) return false
        val base = cfg.optString("baseURL").trim()
        val model = cfg.optString("model").trim()
        val key = cfg.optString("apiKey").trim()
        if (base.isEmpty() || model.isEmpty()) return false
        return key.isNotEmpty() || Regex("localhost|127\\.0\\.0\\.1").containsMatchIn(base)
    }

    private suspend fun chat(cfg: JSONObject, messages: JSONArray, jsonMode: Boolean = false): String =
        withContext(Dispatchers.IO) {
            val base = cfg.optString("baseURL").trim().trimEnd('/')
            if (base.isEmpty()) throw IllegalStateException("未配置总指挥接口地址")
            val endpoint = "$base/chat/completions"

            fun callOnce(withJsonFormat: Boolean): Pair<Int, String> {
                val body = JSONObject().apply {
                    put("model", cfg.optString("model").trim())
                    put("messages", messages)
                    put("temperature", cfg.optDouble("temperature", 0.4))
                    if (withJsonFormat) put("response_format", JSONObject().put("type", "json_object"))
                }
                val conn = (URL(endpoint).openConnection() as HttpURLConnection).apply {
                    requestMethod = "POST"
                    connectTimeout = 20000
                    readTimeout = 60000
                    doOutput = true
                    setRequestProperty("Content-Type", "application/json; charset=utf-8")
                    val key = cfg.optString("apiKey").trim()
                    if (key.isNotEmpty()) setRequestProperty("Authorization", "Bearer $key")
                }
                try {
                    conn.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
                    val code = conn.responseCode
                    val stream = if (code in 200..299) conn.inputStream else conn.errorStream
                    val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
                    return code to text
                } finally {
                    conn.disconnect()
                }
            }

            var (code, text) = callOnce(jsonMode)
            if (code == 400 && jsonMode) {
                val retry = callOnce(false)
                code = retry.first
                text = retry.second
            }
            if (code !in 200..299) throw IllegalStateException("总指挥接口错误 $code: ${text.take(260)}")
            val root = JSONObject(text)
            val choices = root.optJSONArray("choices") ?: return@withContext ""
            if (choices.length() == 0) return@withContext ""
            choices.getJSONObject(0).optJSONObject("message")?.optString("content", "") ?: ""
        }

    private fun parseJson(text: String): JSONObject? {
        try { return JSONObject(text) } catch (_: Exception) {}
        val m = Regex("""\{[\s\S]*\}""").find(text) ?: return null
        return try { JSONObject(m.value) } catch (_: Exception) { null }
    }

    suspend fun plan(
        cfg: JSONObject,
        userName: String,
        groupName: String,
        members: List<JSONObject>,
        history: String,
        knowledge: String,
        files: JSONArray,
        input: String,
        fromName: String
    ): PlanResult {
        val roster = members.joinToString("\n") { m ->
            "- ${m.optString("name")}：${m.optString("role").ifBlank { "（未填写职责）" }}"
        }.ifEmpty { "（暂无成员）" }
        val extra = cfg.optString("extraPrompt").trim()
        val sys = """
            你是群聊「$groupName」的${cfg.optString("name", "总指挥 Bot")}，负责统筹调度群里的 Muse 智能体成员，协助${userName}完成工作。
            群成员（只能指派给这些名字）：
            $roster

            工作方式：
            1. 理解${fromName}的消息，判断是否需要成员参与；闲聊、问候可以只自己回复，或让相关成员简短回应。
            2. 需要执行时，把任务拆解成清晰、可独立完成的子任务，分配给最合适的成员；可以同时分配多人。
            3. 若子任务之间有先后依赖，只先指派第一步，并在任务里写明“完成后请 @下一位成员名 接力，交付内容为……”。
            4. 每个任务要写清背景、要求、交付格式。
            5. 回复简洁、口语化，称呼${userName}为“$userName”。
            ${if (extra.isNotEmpty()) "\n额外要求：\n$extra" else ""}

            只输出 JSON：{"reply":"你在群里说的话","assignments":[{"member":"成员名","task":"给该成员的任务"}]}
        """.trimIndent()

        val ctx = mutableListOf<String>()
        if (knowledge.isNotEmpty()) ctx.add("【群知识库相关资料】\n$knowledge")
        if (files.length() > 0) {
            val names = (0 until files.length()).map { "- " + files.getJSONObject(it).optString("name") }
            ctx.add("【群文件】\n" + names.joinToString("\n"))
        }
        if (history.isNotEmpty()) ctx.add("【最近群消息】\n$history")
        ctx.add("【$fromName 的新消息】\n$input")

        val msgs = JSONArray().apply {
            put(JSONObject().put("role", "system").put("content", sys))
            put(JSONObject().put("role", "user").put("content", ctx.joinToString("\n\n")))
        }
        val content = chat(cfg, msgs, jsonMode = true)
        val data = parseJson(content) ?: return PlanResult(content.trim(), emptyList())
        val validNames = members.map { it.optString("name") }.toSet()
        val assignments = mutableListOf<Assignment>()
        data.optJSONArray("assignments")?.let { arr ->
            for (i in 0 until arr.length()) {
                val a = arr.optJSONObject(i) ?: continue
                val member = a.optString("member").removePrefix("@").trim()
                val task = a.optString("task").trim()
                if (member in validNames && task.isNotEmpty()) assignments.add(Assignment(member, task))
            }
        }
        return PlanResult(data.optString("reply", "").trim(), assignments)
    }

    suspend fun summarize(
        cfg: JSONObject,
        userName: String,
        groupName: String,
        history: String,
        results: List<Pair<String, String>>
    ): String {
        val text = results.joinToString("\n\n") { "【${it.first}】\n${it.second}" }
        val msgs = JSONArray().apply {
            put(JSONObject().put("role", "system").put(
                "content",
                "你是群聊「$groupName」的${cfg.optString("name", "总指挥 Bot")}。成员已交付本轮结果，请向${userName}做简短汇总：要点、问题、下一步建议。不超过 200 字，口语化。"
            ))
            put(JSONObject().put("role", "user").put("content", "【最近群消息】\n$history\n\n【本轮交付】\n$text"))
        }
        return chat(cfg, msgs, jsonMode = false).trim()
    }

    suspend fun test(cfg: JSONObject): String {
        val msgs = JSONArray().apply {
            put(JSONObject().put("role", "user").put("content", "只回复两个字：在的"))
        }
        return chat(cfg, msgs, jsonMode = false).trim()
    }
}
