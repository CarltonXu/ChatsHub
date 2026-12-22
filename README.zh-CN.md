<div align="center">

# ChatsHub

**面向微信桌面端与 WhatsApp 的本地优先、只读统一会话与 AI 生产力工作台**

[English](README.md) · [简体中文](README.zh-CN.md)

[![Version](https://img.shields.io/badge/version-2.10.1-blue.svg)](https://github.com/CarltonXu/ChatsHub/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Windows-lightgrey.svg)](#安装与启动)
[![Node](https://img.shields.io/badge/node-%3E%3D18.0.0-brightgreen.svg)](package.json)
[![Electron](https://img.shields.io/badge/electron-34-47848F.svg)](package.json)
[![MCP Ready](https://img.shields.io/badge/MCP-%2Fapi%2Fv2%2Fmcp-purple.svg)](docs/api-v2.md)

</div>

---

## 为什么选择 ChatsHub？

日常工作中的待办事项、技术排查结论、会议日程与客户需求，往往分散在数十个高频刷屏的微信与 WhatsApp 会话中。传统方案要么把原始聊天记录全量上传云端，要么只提供僵化的关键词匹配脚本。

**ChatsHub** 作为一个**本地只读桌面工作台**安静地运行在你的电脑上：

- **对原生客户端零侵入**：以严格只读方式读取本地微信桌面版与 WhatsApp 桌面版数据库，不注入聊天窗口，也不越权代发个人微信消息。
- **把对话噪音沉淀为可执行工作台**：按水位线增量扫描授权会话，自动提炼待办、日程、跟进事项与每日简报，每张卡片都可回溯原始聊天时间线与上下文证据。
- **真正全流程可用的智能 AI 微信机器人与 Telegram 机器人**：通过 Tool-Use ReAct 智能体与持久化 SQLite 多轮上下文记忆，直接在手机端完成跨会话检索、分析汇总与待办增改闭环。
- **面向 Agent 的开放协议**：内置 **HTTP API v2** 与 **Model Context Protocol (MCP)** 服务，在严格 Token 与会话授权边界内连接外部 AI 工具。

---

## 核心能力

### 1. 多数据源本地只读统一工作台
- **微信桌面端（macOS & Windows）**：内置只读 WCDB 读取引擎（`wechat-reader`）与 SQLCipher 解密支持，提供会话/消息浏览、WXGF 与图片预览、Silk 语音转 WAV 播放与离线语音转写，以及公众号（Official Accounts）、服务号（Service Accounts）、服务通知与折叠群聊（Minimized Groups）专项解析。
- **WhatsApp 桌面端（macOS）**：直接只读解析本机 `ChatStorage.sqlite` 与 `ContactsV2.sqlite`，准确还原群成员昵称，支持大图拖拽平移、无滚动条自由缩放及等比例预览窗口。
- **WhatsApp Web（可选扩展通道）**：基于 `whatsapp-web.js` 的辅助接入模式，方便未启用桌面端存储的场景。

### 2. 主动 AI 工作台与关联时间线溯源
- **语义研判与水位线增量扫描**：跨已授权会话增量发现待确认待办、提醒与日程，避免重复扫描历史记录。
- **可验证的时间线演化**：每条工作台卡片展示按时间线排列的关联证据与消息头像，自动归并后续澄清问答或跨群闭环印证，并锁定已完结卡片。
- **总结、导出与自动归档**：支持任务列表分页与筛选、隐私脱敏开关控制、`Markdown / CSV / JSON` 导出，以及按计划自动执行的会话归档。

### 3. 智能机器人通道（Tool-Use ReAct AI Agent）
- **微信机器人（`ilink` 扫码登录）& Telegram 机器人**：独立通道运行，凭据经系统安全存储（`Electron safeStorage`）加密，不借用个人微信客户端会话。
- **多步自主推理与工具调用引擎（`src/assistant/bot-agent.js`）**：支持最多 6 轮自主推理与并行工具批量调用，覆盖 11 个受权限边界校验的工具：
  - *跨会话检索与取证*：`list_conversations`、`search_messages`、`read_messages`、`get_message_context`
  - *工作台全流程操作*：`list_todos`、`get_todo_detail`、`create_todo_or_schedule`、`update_todo_status`
  - *订阅监控与简报*：`list_subscriptions`、`manage_subscription`、`generate_daily_brief`
- **持久化多轮会话记忆**：通过 SQLite `bot_dialogue` 表跨重启保留近期对话上下文与工作焦点（最长 24 小时），支持通过「新开话题 / 清空上下文」随时重置。
- **移动端长交互优化**：支持拉取并解密语音媒体流自动转写指令、复杂查询超时前主动发送中间进度提示，以及超过 1700 字长回复按段落语义自动分段投递。
- **主动推送能力**：支持关键词/联系人实时订阅命中告警，以及早报、晚报、每日简报定时推送。

### 4. 统一全文检索与本地空间清理
- **FTS5 跨源全文检索（`src/search/`）**：跨微信与 WhatsApp 授权历史秒级检索上下文。
- **空间占用分析与清理**：可视化分析聊天缓存、附件与数据库体积，支持安全清理释放磁盘空间。

### 5. 多模型路由、主备容灾与 AI Telemetry 监控
- **自由接入本地与云端模型**：支持本机 **Ollama**、OpenAI/Anthropic 兼容 HTTPS 接口以及本机 **Agent CLI**。
- **主备自动切换与可观测性**：主模型超时或异常时自动降级到备用模型，并在 **AI Telemetry** 监控台直观呈现调用量、延迟分布、24 小时时段负载热点、容灾切换率与 Token 消耗。

### 6. 本地 HTTP API v2 与内置 MCP Server
- **HTTP API v2（默认 `http://127.0.0.1:6132/api/v2/*`）**：严格 Bearer Token 鉴权与逐数据源授权，覆盖 `/sources`、`/conversations/recent`、`/contacts`、`/groups`、`/conversations/resolve`、`POST /query/messages`、`POST /query/search`，并支持可信内网直连与私有 HTTPS 反向代理入口。
- **原生 MCP 协议接口（`POST /api/v2/mcp`）**：内置 `list_sources`、`search_messages`、`list_conversations`、`get_messages`、`get_message_context`、`get_todos`、`get_radar_briefing`、`list_assistant_proposals` 等 MCP 工具，直接接入 Claude、Cursor、Codex 等外部 Agent。

---

## 系统架构

```mermaid
flowchart LR
  subgraph Sources["本地只读数据源"]
    WC["微信桌面端<br/>(WCDB + SQLCipher)"]
    WA["WhatsApp 桌面端<br/>(ChatStorage.sqlite)"]
    WAW["WhatsApp Web<br/>(可选扩展桥接)"]
  end

  subgraph Core["ChatsHub 本地核心引擎 (Electron Main)"]
    ADP["只读数据源适配器"]
    FTS["SQLite + FTS5 检索与归档"]
    PE["主动研判引擎<br/>(工作台与定时简报)"]
    BA["Bot ReAct 智能体<br/>(11 个受控工具 + SQLite 记忆)"]
    API["HTTP API v2 & MCP Server<br/>(:6132 /api/v2/*)"]
  end

  subgraph Clients["交互界面与外部接入"]
    UI["桌面端工作台界面"]
    BOT["微信机器人 & Telegram 机器人"]
    EXT["外部 AI Agent<br/>(Claude / Cursor / Codex)"]
  end

  WC --> ADP
  WA --> ADP
  WAW --> ADP
  ADP --> FTS
  ADP --> PE
  ADP --> BA
  ADP --> API
  FTS --> UI
  PE --> UI
  PE --> BOT
  BA --> BOT
  API --> EXT
```

---

## 安装与启动

### 方式一：下载桌面端安装包（推荐）

前往 [GitHub Releases](https://github.com/CarltonXu/ChatsHub/releases) 下载对应平台安装包：

- **macOS（Apple Silicon `arm64` / Intel `x64`）**：`.dmg` 或 `.zip`
- **Windows（`x64`）**：NSIS 安装包（`.exe`）

> [!NOTE]
> **macOS 权限说明**：读取本机桌面端聊天数据库需要为 ChatsHub 开启 **完全磁盘访问权限**（*系统设置 → 隐私与安全性 → 完全磁盘访问权限*）。微信数据库密钥可通过应用内「数据源 → 微信桌面端」的引导流程自动检测与配置。

### 方式二：从源码运行与构建

**环境要求**：Node.js `>= 18.0.0`、npm，macOS 打包另需系统自带的 `clang` 编译工具链。

```bash
# 1. 克隆仓库
git clone https://github.com/CarltonXu/ChatsHub.git
cd ChatsHub

# 2. 安装依赖
npm install

# 3. 启动 Electron 开发版本
npm start
```

**构建分发安装包**：

```bash
npm run dist          # 构建当前宿主机平台包（macOS arm64 / Windows x64）
npm run dist:mac      # 构建 macOS arm64 (.dmg + .zip)
npm run dist:mac:x64  # 构建 macOS Intel x64 (.dmg + .zip)
npm run dist:win      # 构建 Windows x64 (NSIS)
```

---

## 快速上手指南

1. **接入数据源**：在「数据源」页面启用微信桌面端、WhatsApp 桌面端或 WhatsApp Web，等待状态就绪。
2. **配置 AI 模型**：在「AI 能力」中接入本机 **Ollama**、HTTPS 兼容模型或本机 **Agent CLI**，并建议配置备用容灾模型。
3. **开启智能微信机器人**：
   - 进入「接入中心 → 微信机器人」，点击「连接微信」并用手机微信扫码确认。
   - 用同一微信账号向机器人发送任意一条首消息以建立投递上下文。
   - 即可直接用自然语言与机器人多轮协作，例如：
     - *「帮我查一下刚才有没有 Redis 告警，和工作台待办核对一下，缺的建一条待办并把服务器续费移入跟进中。」*
     - *「汇总今天所有群消息，只看还没处理的待办事项。」*
     - *「新开话题」*（立即清空持久化的 SQLite 对话记忆，切换新任务）。
4. **接入外部 Agent（API v2 / MCP）**：
   - 在「设置 → API 与权限」复制访问 Token（默认监听 `http://127.0.0.1:6132`）。
   - 将兼容 MCP 的客户端指向 `POST http://127.0.0.1:6132/api/v2/mcp` 并携带 `Authorization: Bearer <token>`，或按 [docs/api-v2.md](docs/api-v2.md) 配置 `CHATSHUB_API_BASE_URL` 与 `CHATSHUB_API_TOKEN`。

---

## 安全与隐私模型

- **本地优先与严格只读**：消息索引、待办卡片、AI Telemetry 统计及机器人对话记忆均保存在本地 SQLite；聊天源仅允许只读查询。
- **凭据系统级加密**：机器人 Token 与接口凭据通过系统安全存储（`Electron safeStorage`）加密落盘，不会暴露给渲染层页面。
- **细粒度授权边界**：API 与机器人均可独立设置允许访问的数据源与会话白名单/黑名单；关闭工作台写入权限（`workbenchWrite`）后，工具层会直接拒绝创建或修改待办。
- **漏洞反馈**：如发现安全隐患，请参阅 [SECURITY.md](SECURITY.md) 按负责任披露流程提交。

---

## 专题文档索引

| 主题 | 文档 |
| :--- | :--- |
| HTTP API v2 与远程/私有 HTTPS 代理指南 | [docs/api-v2.md](docs/api-v2.md) |
| 微信机器人通道说明与风控验收 | [docs/wechat-bot.md](docs/wechat-bot.md) |
| AI Telemetry 统计与主备容灾 | [docs/ai-telemetry.md](docs/ai-telemetry.md) |
| 摘要模型规划与路由方案 | [docs/summary-models-plan.md](docs/summary-models-plan.md) |
| 主动扫描完整性与水位线机制 | [docs/assistant-scan-integrity.md](docs/assistant-scan-integrity.md) |
| 会话证据与可溯源时间线 | [docs/conversation-evidence.md](docs/conversation-evidence.md) |
| 会话归档与自动归档说明 | [docs/conversation-archive.md](docs/conversation-archive.md) · [docs/automatic-archive.md](docs/automatic-archive.md) |
| 多源集成与工作区发布规划 | [docs/multi-source-integration-plan.md](docs/multi-source-integration-plan.md) · [docs/workspace-release-plan.md](docs/workspace-release-plan.md) |

---

## 开发测试与目录结构

```bash
npm test       # 运行全量自动化测试套件（node --test test/*-test.js）
npm run smoke  # 运行应用冒烟测试
```

```text
ChatsHub/
├── main.js               # Electron 主进程、IPC 通信、服务生命周期管理
├── preload.js            # 上下文隔离预加载桥接层
├── renderer/             # 桌面端工作台界面与交互组件
├── src/
│   ├── api/              # HTTP API v2、MCP Server (/api/v2/mcp) 与 Reader 网关
│   ├── assistant/        # 主动研判引擎、SQLite 存储、Bot ReAct Agent、微信/TG 机器人
│   ├── search/           # FTS5 跨源统一索引与检索核心
│   ├── summary/          # 模型路由、主备容灾、Telemetry 与对话摘要
│   ├── wechat/           # 微信桌面端只读适配层与 Silk 语音解码管线
│   └── whatsapp/         # WhatsApp 桌面端只读解析与 Web 扩展适配层
├── native/               # 原生辅助模块（C / Apple Speech / Windows 桥接）
├── skill/                # Reader Skill 清单与外部 Agent 接入模板
├── scripts/              # 多平台构建、微信运行时准备与签名脚本
├── docs/                 # 架构规范与各子系统专题文档
└── test/                 # Node.js 自动化单元与集成测试套件
```

---

## 参与贡献与注意事项

- 欢迎提交 Issue 与 Pull Request，参与前请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。
- 第三方开源组件授权信息见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- **风险提示**：可选的 `whatsapp-web.js` 模式基于非官方 Web 客户端实现，存在账号风控与协议变更风险，请优先使用本地只读桌面端数据源，并在合规及获得必要授权的前提下处理和导出聊天数据。

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
