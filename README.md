# Muse++ 群聊

把多个 **Muse 账号**（各自的网页会话）串联到一个群聊里，由 **总指挥** 统一拆解任务、@ 指派给各 Muse，成员之间还可以互相 @ 接力。

```
老大发消息 ──► 总指挥（OpenAI 兼容 API）拆解任务
                 ├─ @大视频师 任务A ──► 大视频师账号网页 ──► 回复回群
                 ├─ @剪辑师   任务B ──► 剪辑师账号网页   ──► 回复中 @文案师 ──► 文案师接力
                 └─ 多人交付后自动汇总
```

## 快速开始

```powershell
npm install
npm start
```

### 打包 Windows 安装包

```powershell
npm run dist
```

构建完成后会在 `dist/` 目录生成：
- `Muse++-Setup-0.1.0.exe`（NSIS 安装向导，支持自选安装目录与桌面快捷方式）
- `Muse++-Portable-0.1.0.exe`（免安装便携版）

推送 `v*` 标签到 GitHub 时，`.github/workflows/release.yml` 会自动运行自检、打包并创建 Release。

### Android 独立版（APK）

工程位于 `android/` 目录，基于 **AndroidX WebKit `MULTI_PROFILE`** 为每个 Muse 账号提供独立的 Cookie 与登录态隔离，支持群聊、`@` 派活、接力、群文件、知识库、头像/额度自动同步及 OpenAI 兼容总指挥 API。

推送 `v*` 标签到 GitHub 时，`.github/workflows/release.yml` 会同时构建并发布：
- `Muse++-Setup-0.1.0.exe`（Windows NSIS 安装向导）
- `Muse++-Portable-0.1.0.exe`（Windows 免安装便携版）
- `Muse++-Android-0.1.0.apk`（Android 独立安装包，Android 9.0+）

## 协议

[MIT](LICENSE)

1. **添加 Muse 账号**：左上角“+ → 添加 Muse 账号”，填名称（群里 @ 用的名字）、角色职责、网页地址。保存后会弹出该账号**独立的浏览器窗口**（独立 Cookie/登录态），在里面登录对应账号。每个账号重复一次。
2. **校准网页识别**：在账号“设置”里点“发送测试消息”。若失败，用“拾取”按钮到 Muse 窗口里分别点一下 **输入框**、**发送按钮**、**任意一条 AI 回复**，保存后再测。同一个网站拾取一次后，可以把选择器复制到“设置 → 默认选择器”，所有账号共用。
3. **配置总指挥**：默认使用 **本地 Gemini 终端 + MCP 接入**（`127.0.0.1:17654` + `src/mcp/server.js`，零外部依赖，避免 Google 拦截内嵌网页登录）。同时支持切换回 **本地助手桥接** 或 **OpenAI 兼容 API**。
   - **MCP 已提供的 7 个工具**：`muse_get_workspace`、`muse_get_group_context`、`muse_commander_dispatch`（支持按名指派、`broadcast: true`、附带本地图片路径、异步派发）、`muse_ask_member`、`muse_pull_member_reply`、`muse_add_knowledge`、`muse_add_group_file`。
   - **配置位置**：`~/.gemini/settings.json` 的 `mcpServers["muse-plus-plus"]`（在「设置 → 总指挥」也可一键复制）。
4. **新建群聊**，勾选成员，开始聊天。

## 群聊里的用法

| 写法 | 效果 |
| --- | --- |
| 直接发消息 | 总指挥理解后拆解，并 @ 指派给合适的成员 |
| `@剪辑师 ……` | 跳过总指挥，直接发给该成员 |
| `@所有人 ……` | 广播给全部成员（并行） |
| 成员回复中写 `@文案师 ……` | 自动转发给文案师接力（有最大接力次数保护） |
| 成员回复中写 `@总指挥` | 总指挥重新决策、继续指派 |

- **群文件**：拖入文件即可；文本类文件（txt/md/srt/csv…）会自动作为检索资料。
- **知识库**：放项目背景、风格规范等，发消息时按相关度自动附带给总指挥和 Muse。
- **额度与头像显示**：自动通过网络响应监听与 DOM 识别同步，也可在账号设置中手动拾取或上传头像。
- **停止**：调度进行中可点“停止”，后续接力不再发出。

## 目录结构

```
assets/                   应用图标（icon.svg / icon.png / icon.ico）
src/main/main.js          主进程与 IPC
src/main/geminiCommander.js Gemini 网页版总指挥驱动（支持生图）
src/main/localApi.js      本机控制 HTTP API（127.0.0.1:17654）
src/mcp/server.js         零依赖 stdio MCP Server
src/main/museManager.js   多账号 Muse 网页驱动（独立 partition、通用回复抓取、元素拾取）
src/main/museProfile.js   Muse 头像与额度解析
src/main/orchestrator.js  群聊编排：@ 解析、总指挥调度、接力
src/main/commander.js     总指挥路由（Gemini 网页版 / 本地桥接 / OpenAI 兼容 API）
src/main/knowledge.js     知识库/群文件检索
src/main/store.js         本地 JSON 存储（%APPDATA%/muse-plus-plus/muse-data.json）
src/renderer/             界面（企业简洁风浅色 UI）
scripts/check.js          无需 Electron 的自检（npm run check）
```

## 说明与限制

- 回复完成的判定：出现新回复，且文本在“回复稳定判定”时长内不再变化、页面上没有“停止生成”标志。回复很慢的站点可把该值调大。
- 每个 Muse 账号的消息自动排队，同一账号不会并发发送；不同账号并行。
- 每次给 Muse 发送的内容会附带群名、身份、最近群消息、相关知识库片段和任务，因此 Muse 网页里会看到较长的提示文本，这是正常的。
- 请遵守 Muse 平台的服务条款，合理控制调用频率。
