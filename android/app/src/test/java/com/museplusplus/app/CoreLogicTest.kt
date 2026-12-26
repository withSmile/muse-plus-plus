package com.museplusplus.app

import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.file.Files

class CoreLogicTest {
    @Test
    fun testMuseProfileParsing() {
        assertEquals("9.7 亿个词元", MuseProfile.formatTokenCount(970_000_000.0))
        assertEquals("5 万个词元", MuseProfile.formatTokenCount(50_000.0))

        val extra = MuseProfile.parseUsageText("额外 2% · 余 9.7 亿个词元")
        assertNotNull(extra)
        assertEquals(2.0, extra!!.getDouble("percent"), 0.01)
        assertTrue(extra.getBoolean("extra"))
        assertTrue(extra.getString("text").contains("9.7 亿个词元"))

        val used = MuseProfile.parseUsageText("已用 0% · +... 12月30日")
        assertNotNull(used)
        assertEquals(0.0, used!!.getDouble("percent"), 0.01)
        assertEquals("12月30日", used.getString("resetText"))

        val en = MuseProfile.parseUsageText("12% used · 440M tokens left · Resets Dec 30")
        assertNotNull(en)
        assertEquals(12.0, en!!.getDouble("percent"), 0.01)
        assertEquals("12月30日", en.getString("resetText"))
        assertTrue(en.getString("text").contains("4.4 亿个词元"))
    }

    @Test
    fun testStoreCleanupPendingOnReload() {
        val dir = Files.createTempDirectory("musepp-android-test").toFile()
        try {
            val s1 = Store(dir)
            val m = s1.addMuse(JSONObject().put("name", "Astro"))
            val g = s1.addGroup("家族群", JSONArray().put(m.getString("id")))
            val stuck = s1.addMessage(
                g.getString("id"),
                JSONObject()
                    .put("senderType", "muse")
                    .put("senderId", m.getString("id"))
                    .put("senderName", "Astro")
                    .put("text", "")
                    .put("status", "pending")
            )
            val s2 = Store(dir)
            val msgs = s2.getMessages(g.getString("id"))
            val found = (0 until msgs.length()).map { msgs.getJSONObject(it) }.first { it.getString("id") == stuck.getString("id") }
            assertEquals("error", found.getString("status"))
            assertTrue(found.getString("text").contains("拉取最新回复"))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun testKnowledgeAndOrchestratorMentions() = runBlocking {
        val dir = Files.createTempDirectory("musepp-orch-test").toFile()
        try {
            val store = Store(dir)
            val a = store.addMuse(JSONObject().put("name", "大视频师").put("role", "拍摄"))
            val b = store.addMuse(JSONObject().put("name", "剪辑师").put("role", "剪辑"))
            val c = store.addMuse(JSONObject().put("name", "视频师").put("role", "后缀测试"))
            val g = store.addGroup("测试群", JSONArray().put(a.getString("id")).put(b.getString("id")).put(c.getString("id")))
            store.addKnowledge(g.getString("id"), "风格规范", "迈巴赫视频统一使用暖色调，节奏舒缓。")

            assertTrue(Knowledge.retrieve(store, g.getString("id"), "色调").contains("暖色调"))

            val asked = mutableListOf<String>()
            val orch = Orchestrator(
                store = store,
                askMuse = { id, prompt, _ ->
                    val name = store.getMuse(id)!!.getString("name")
                    asked.add(name)
                    if (name == "大视频师" && prompt.substringAfterLast("的消息 ——").contains("开拍")) {
                        "素材拍好了。\n@剪辑师 请剪成 30 秒" to false
                    } else {
                        "$name：收到" to false
                    }
                },
                emit = { _, _ -> }
            )

            // 最长名字优先匹配
            val men = orch.parseMentions(g, "@大视频师 你好 @所有人")
            assertEquals(listOf(a.getString("id")), men.museIds)
            assertTrue(men.all)
            assertFalse(men.commander)

            // @ 指派 + 接力
            orch.handleUserMessage(g.getString("id"), "@大视频师 开拍迈巴赫")
            assertEquals(listOf("大视频师", "剪辑师"), asked)

            // 无 API Key 默认广播兜底
            asked.clear()
            orch.handleUserMessage(g.getString("id"), "大家晚安")
            assertEquals(3, asked.size)
        } finally {
            dir.deleteRecursively()
        }
    }
}
