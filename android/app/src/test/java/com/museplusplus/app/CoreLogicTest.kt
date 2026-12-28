package com.museplusplus.app

import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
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

        // 真实 muse.ai 两层弹窗文案（含 \u00a0 不间断空格）
        val twoFull = MuseProfile.parseUsageText("使用情况 免费版 周限额重置时间：12月28日 已使用 100% 额外的使用额度 从不过期 已使用 0%（剩余 309\u00a0亿个词元） 升级")
        assertNotNull(twoFull)
        assertTrue(twoFull!!.getBoolean("extra"))
        assertEquals(0.0, twoFull.getDouble("percent"), 0.01)
        assertEquals("12月28日", twoFull.getString("resetText"))
        assertEquals("额外 0% · 余 309 亿个词元", twoFull.getString("text"))

        val twoPartial = MuseProfile.parseUsageText("使用情况 免费版 周限额重置时间：12月30日 已使用 12% 额外的使用额度 从不过期 已使用 0%（剩余 309\u00a0亿个词元）")
        assertNotNull(twoPartial)
        assertFalse(twoPartial!!.getBoolean("extra"))
        assertEquals(12.0, twoPartial.getDouble("percent"), 0.01)
        assertEquals("12月30日", twoPartial.getString("resetText"))
        assertEquals("已用 12% · 余 309 亿个词元 · 12月30日", twoPartial.getString("text"))

        // 多行 NDJSON + 数字型 Unix 时间戳重置日期 + 两层 JSON 合并
        val ndjson = "for (;;);\n{\"ok\":true}\n{\"data\":{\"weeklyQuota\":{\"usedPercent\":100,\"resetTime\":1798444800},\"extraUsage\":{\"usedPercent\":0,\"remainingTokens\":30900000000}}}"
        val ndInfo = MuseProfile.extractFromNetworkText(ndjson).first
        assertNotNull(ndInfo)
        assertTrue(ndInfo!!.getBoolean("extra"))
        assertEquals(0.0, ndInfo.getDouble("percent"), 0.01)
        assertEquals("12月28日", ndInfo.getString("resetText"))
        assertEquals("额外 0% · 余 309 亿个词元", ndInfo.getString("text"))

        // 回归：超范围/超长数字百分比与非额度比率不得产出错误百分比
        val badNetOnly = MuseProfile.extractFromNetworkJson(
            JSONObject("""{"data":{"quota":{"usage_percent":1798304449221,"aspect_ratio":16,"used_ratio":999999}}}""")
        ).first
        assertNull(badNetOnly)

        val badNetPartial = MuseProfile.extractFromNetworkJson(
            JSONObject("""{"data":{"quota":{"used_percent":1000000,"remaining_tokens":30900000000}}}""")
        ).first
        assertNotNull(badNetPartial)
        assertTrue(badNetPartial!!.isNull("percent"))
        assertFalse(badNetPartial.getString("text").contains("%"))
        assertTrue(badNetPartial.getString("text").contains("余 309 亿个词元"))

        assertFalse(MuseProfile.isValidUsageInfo(MuseProfile.parseUsageText("已使用 123456789%")))
        assertFalse(MuseProfile.isValidUsageInfo(MuseProfile.parseUsageText("通用 Meta 账户 密码、安全、个人详情 使用情况 语言 外观 模式 主题颜色")))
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

    @Test
    fun testMigrationPackCookieHeadersAndStoreImport() {
        val hostCk = MigrationPack.buildCookieEntry(
            JSONObject()
                .put("name", "__Host-auth")
                .put("value", "v1")
                .put("domain", ".muse.ai")
                .put("path", "/sub")
                .put("secure", false)
                .put("httpOnly", true)
                .put("hostOnly", false)
                .put("sameSite", "no_restriction")
                .put("expirationDate", 1900000000.0)
        )
        assertNotNull(hostCk)
        assertEquals("https://muse.ai/", hostCk!!.url)
        assertFalse(hostCk.header.contains("Domain="))
        assertTrue(hostCk.header.contains("Path=/"))
        assertTrue(hostCk.header.contains("Secure"))
        assertTrue(hostCk.header.contains("HttpOnly"))
        assertTrue(hostCk.header.contains("SameSite=None"))

        val hostOnlyCk = MigrationPack.buildCookieEntry(
            JSONObject()
                .put("name", "sid")
                .put("value", "abc")
                .put("domain", ".muse.ai")
                .put("path", "/")
                .put("secure", false)
                .put("hostOnly", true)
                .put("sameSite", "no_restriction")
        )
        assertNotNull(hostOnlyCk)
        assertFalse(hostOnlyCk!!.header.contains("Domain="))
        assertFalse(hostOnlyCk.header.contains("SameSite=None"))

        val domainCk = MigrationPack.buildCookieEntry(
            JSONObject()
                .put("name", "c_user")
                .put("value", "123")
                .put("domain", ".muse.ai")
                .put("path", "/")
                .put("secure", true)
                .put("hostOnly", false)
                .put("sameSite", "lax")
        )
        assertNotNull(domainCk)
        assertTrue(domainCk!!.header.contains("Domain=.muse.ai"))
        assertTrue(domainCk.header.contains("SameSite=Lax"))

        val dir = Files.createTempDirectory("musepp-mig-test").toFile()
        try {
            val store = Store(dir)
            val pack = JSONObject()
                .put("format", MigrationPack.FORMAT)
                .put("settings", JSONObject().put("userName", "测试老大"))
                .put(
                    "muses",
                    JSONArray().put(
                        JSONObject().put("id", "m_custom1").put("name", "Astro").put("url", "https://muse.ai/")
                    )
                )
                .put(
                    "groups",
                    JSONArray().put(
                        JSONObject().put("id", "g_custom1").put("name", "核心群")
                            .put("memberIds", JSONArray().put("m_custom1"))
                    )
                )
                .put(
                    "knowledge",
                    JSONObject().put(
                        "g_custom1",
                        JSONArray().put(JSONObject().put("id", "k_1").put("title", "规范").put("content", "保持一致"))
                    )
                )

            val summary = store.importMigrationPack(pack)
            assertEquals(1, summary.getInt("museCount"))
            assertEquals(1, summary.getInt("groupCount"))
            assertEquals("测试老大", store.settings().getString("userName"))
            val m = store.getMuse("m_custom1")
            assertNotNull(m)
            assertEquals("muse_m_custom1", m!!.getString("profileName"))
            assertEquals(1, store.listKnowledge("g_custom1").length())
        } finally {
            dir.deleteRecursively()
        }
    }
}
