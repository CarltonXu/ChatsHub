<div align="center">

# ChatsHub

**A local-first, read-only unified messaging & AI productivity workbench for WeChat Desktop and WhatsApp.**

[English](README.md) · [简体中文](README.zh-CN.md)

[![Version](https://img.shields.io/badge/version-2.10.2-blue.svg)](https://github.com/CarltonXu/ChatsHub/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Windows-lightgrey.svg)](#installation)
[![Node](https://img.shields.io/badge/node-%3E%3D18.0.0-brightgreen.svg)](package.json)
[![Electron](https://img.shields.io/badge/electron-34-47848F.svg)](package.json)
[![MCP Ready](https://img.shields.io/badge/MCP-%2Fapi%2Fv2%2Fmcp-purple.svg)](docs/api-v2.md)

</div>

---

## Why ChatsHub?

Important action items, technical decisions, schedules, and customer requests are buried across dozens of active WeChat and WhatsApp chats every day. Most tools either force you to forward raw chat logs into the cloud or offer brittle, keyword-only bot scripts.

**ChatsHub** sits quietly on your desktop as a **read-only local workbench**:

- **Zero modification to your chat apps**: Reads local WeChat Desktop and WhatsApp Desktop databases strictly in read-only mode without injecting into chat windows or sending messages on your behalf.
- **Turn noise into a structured workbench**: Incrementally scans conversations to extract trackable To-Dos, Schedules, Follow-Ups, and Daily Briefings — backed by clickable message timelines and original evidence.
- **Full-workflow AI WeChat Bot & Telegram Bot**: Interact with your workspace naturally from mobile WeChat or Telegram using a multi-step Tool-Use ReAct Agent with persistent SQLite conversation memory.
- **Agent-ready open protocols**: Expose granular, token-gated, permission-scoped read access to external AI tools via **HTTP API v2** and the built-in **Model Context Protocol (MCP)** server.

---

## Key Capabilities

### 1. Multi-Source Read-Only Messaging Workspace
- **WeChat Desktop (macOS & Windows)**: Native local WCDB reader (`wechat-reader`) with SQLCipher decryption, incremental session/message browsing, media/WXGF decoding, Silk-to-WAV voice playback, offline voice-to-text transcription, and special-session inspection (Official Accounts, Service Accounts, Service Notifications, Minimized Groups).
- **WhatsApp Desktop (macOS)**: Direct read-only inspection of local `ChatStorage.sqlite` and `ContactsV2.sqlite` with group member name resolution and smooth interactive media preview (pan, zoom, proportional window resize).
- **WhatsApp Web (Optional Bridge)**: Secondary connection powered by `whatsapp-web.js` for accounts not using the local desktop store.

### 2. Proactive AI Workbench & Timeline Tracking
- **Semantic Extraction & Watermarked Scanning**: Automatically discovers To-Dos, Reminders, Waiting-On items, and Calendar events across selected or all conversations without re-scanning old history.
- **Verifiable Timeline Evolution**: Every card links back to exact source messages and sender avatars, automatically merges follow-up answers or cross-chat confirmations, and freezes closed items cleanly.
- **Scheduled Summaries, Export & Auto-Archive**: Browse paginated task summaries, filter by source/time, export Workbench cards (`Markdown` / `CSV` / `JSON`), and configure automated conversation archiving.

### 3. Intelligent Bot Channels (Tool-Use AI Agent)
- **WeChat Bot (`ilink` QR login) & Telegram Bot**: Independent bot channels with OS-keychain (`safeStorage`) encrypted tokens and zero intrusion into personal chat clients.
- **Multi-Step Tool-Use Agent (`src/assistant/bot-agent.js`)**: Executes up to 6 autonomous reasoning & batched tool rounds across 11 permission-guarded tools:
  - *Cross-chat Intelligence*: `list_conversations`, `search_messages`, `read_messages`, `get_message_context`
  - *Workbench Execution*: `list_todos`, `get_todo_detail`, `create_todo_or_schedule`, `update_todo_status`
  - *Subscriptions & Briefings*: `list_subscriptions`, `manage_subscription`, `generate_daily_brief`
- **Persistent Multi-Turn Memory**: Stores conversation turns in SQLite (`bot_dialogue`) across app restarts with explicit reset support (`新开话题` / `清空上下文`).
- **Mobile-Friendly Delivery**: Downloads and transcribes encrypted CDN voice messages, sends async interim progress notices on long multi-step runs, and splits >1,700-character responses cleanly on paragraph boundaries.
- **Proactive Alerts**: Real-time keyword/contact subscription alerts and scheduled morning/evening/daily briefings.

### 4. Unified Full-Text Search & Local Storage Cleanup
- **FTS5 Cross-Source Search (`src/search/`)**: Sub-second full-text search across authorized WeChat and WhatsApp histories.
- **Storage Space Analyzer**: Inspect database/media/cache footprints on disk and safely reclaim storage space.

### 5. Flexible Model Routing, Failover & Telemetry
- **Bring Any Model**: Supports local **Ollama**, OpenAI-compatible & Anthropic HTTPS endpoints, and local **Agent CLI** runners.
- **Automatic Primary → Backup Failover**: Seamless fallback when primary inference times out or fails, tracked on the **AI Telemetry** dashboard (call volume, latency distribution, 24-hour load heatmap, token & cost metrics).

### 6. Open Local API v2 & MCP Server
- **HTTP API v2 (`http://127.0.0.1:6132/api/v2/*`)**: Bearer-token authenticated, per-source authorization scoped, supporting `/sources`, `/conversations/recent`, `/contacts`, `/groups`, `/conversations/resolve`, `POST /query/messages`, `POST /query/search`, plus optional trusted LAN binding or private HTTPS reverse proxy.
- **Built-in MCP Endpoint (`POST /api/v2/mcp`)**: Out-of-the-box Model Context Protocol tools (`list_sources`, `search_messages`, `list_conversations`, `get_messages`, `get_message_context`, `get_todos`, `get_radar_briefing`, `list_assistant_proposals`) for external AI agents.

---

## Architecture

```mermaid
flowchart LR
  subgraph Sources["Local Data Sources (Read-Only)"]
    WC["WeChat Desktop<br/>(WCDB + SQLCipher)"]
    WA["WhatsApp Desktop<br/>(ChatStorage.sqlite)"]
    WAW["WhatsApp Web<br/>(Optional Bridge)"]
  end

  subgraph Core["ChatsHub Desktop Core (Electron Main)"]
    ADP["Read-Only Source Adapters"]
    FTS["SQLite + FTS5 Search & Archive"]
    PE["Proactive Engine<br/>(Workbench & Briefings)"]
    BA["Bot ReAct Agent<br/>(11 Guarded Tools + SQLite Memory)"]
    API["HTTP API v2 & MCP Server<br/>(:6132 /api/v2/*)"]
  end

  subgraph Clients["Interfaces & Consumers"]
    UI["Desktop Workbench UI"]
    BOT["WeChat Bot & Telegram Bot"]
    EXT["External AI Agents<br/>(Claude / Cursor / Codex)"]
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

## Installation

### Option A: Prebuilt Desktop Releases (Recommended)

Download the installer for your platform from [GitHub Releases](https://github.com/CarltonXu/ChatsHub/releases):

- **macOS (Apple Silicon `arm64` / Intel `x64`)**: `.dmg` or `.zip`
- **Windows (`x64`)**: NSIS installer (`.exe`)

> [!NOTE]
> **macOS Permissions**: Reading local desktop databases requires **Full Disk Access** (granted to ChatsHub in *System Settings → Privacy & Security → Full Disk Access*). WeChat Desktop database decryption follows the in-app key detection workflow inside **Sources → WeChat Desktop**.

### Option B: Run or Build from Source

**Prerequisites**: Node.js `>= 18.0.0`, npm, and platform build tools (`clang` on macOS for native helpers).

```bash
# 1. Clone the repository
git clone https://github.com/CarltonXu/ChatsHub.git
cd ChatsHub

# 2. Install dependencies
npm install

# 3. Launch the Electron app in development mode
npm start
```

**Package distributables**:

```bash
npm run dist          # Build for the current host platform (macOS arm64 / Windows x64)
npm run dist:mac      # Build macOS arm64 (.dmg + .zip)
npm run dist:mac:x64  # Build macOS Intel x64 (.dmg + .zip)
npm run dist:win      # Build Windows x64 (NSIS)
```

---

## Quick Configuration Guide

1. **Connect Data Sources**: Open **Sources / Connections**, choose WeChat Desktop, WhatsApp Desktop, or WhatsApp Web, and verify status turns ready.
2. **Configure AI Models**: Open **AI Settings**, add a local **Ollama** model, an HTTPS provider (OpenAI / Anthropic compatible), or a local **Agent CLI**, and optionally assign a backup fallback model.
3. **Enable the WeChat Bot Agent**:
   - Navigate to **Integrations → WeChat Bot**, click **Connect WeChat**, and scan the QR code on your phone.
   - Send one initial message from your phone to establish delivery context.
   - Ask natural multi-step questions directly from WeChat, for example:
     - *"Check if there were any Redis alerts in chats just now, compare with my todos, create any missing ones, and move server renewal into progressing."*
     - *"Summarize today's messages across all groups and filter only items with open todos."*
     - *"Send `新开话题` to reset persistent conversation memory."*
4. **Connect External Agents via API v2 / MCP**:
   - Copy the generated token from **API & Permissions** (default endpoint `http://127.0.0.1:6132`).
   - Point any MCP-compatible client to `POST http://127.0.0.1:6132/api/v2/mcp` with header `Authorization: Bearer <token>`, or export `CHATSHUB_API_BASE_URL` and `CHATSHUB_API_TOKEN`. See [docs/api-v2.md](docs/api-v2.md) for full details.

---

## Security & Privacy Model

- **Local-First & Read-Only**: Chat indices, proactive todos, telemetry, and bot dialogue memory stay on your machine inside local SQLite storage.
- **Credential Protection**: Bot tokens and API credentials are encrypted using OS-backed secure storage (`Electron safeStorage`) and are never exposed to renderer views.
- **Permission Boundaries**: External API consumers and AI bots can only query explicitly authorized sources and conversation scopes (`all` with exclusions, or explicit `selected` allowlists). Disabling write permissions strictly blocks workbench mutations at the tool layer.
- **Reporting Vulnerabilities**: Please review [SECURITY.md](SECURITY.md) before disclosing security issues.

---

## Documentation Index

| Topic | Document |
| :--- | :--- |
| HTTP API v2 & Remote/Proxy Setup | [docs/api-v2.md](docs/api-v2.md) |
| WeChat Bot Channel Architecture & Controls | [docs/wechat-bot.md](docs/wechat-bot.md) |
| AI Telemetry & Model Failover | [docs/ai-telemetry.md](docs/ai-telemetry.md) |
| Summary Models & Routing Plan | [docs/summary-models-plan.md](docs/summary-models-plan.md) |
| Assistant Scan Integrity & Watermarks | [docs/assistant-scan-integrity.md](docs/assistant-scan-integrity.md) |
| Conversation Evidence & Traceability | [docs/conversation-evidence.md](docs/conversation-evidence.md) |
| Conversation Archive & Auto-Archive | [docs/conversation-archive.md](docs/conversation-archive.md) · [docs/automatic-archive.md](docs/automatic-archive.md) |
| Multi-Source Integration & Workspace Release | [docs/multi-source-integration-plan.md](docs/multi-source-integration-plan.md) · [docs/workspace-release-plan.md](docs/workspace-release-plan.md) |

---

## Development & Project Structure

```bash
npm test       # Run the Node.js automated test suite (node --test test/*-test.js)
npm run smoke  # Run the application smoke test
```

```text
ChatsHub/
├── main.js               # Electron main process, IPC, window & service lifecycle
├── preload.js            # Context-isolated preload bridge
├── renderer/             # Desktop UI views & components
├── src/
│   ├── api/              # HTTP API v2, MCP server (/api/v2/mcp), reader gateway
│   ├── assistant/        # Proactive engine, SQLite store, Bot ReAct agent, WeChat & Telegram bots
│   ├── search/           # Unified FTS5 search indexer & query engine
│   ├── summary/          # Model routing, failover, telemetry & conversation summaries
│   ├── wechat/           # Read-only WeChat Desktop adapter & Silk voice pipeline
│   └── whatsapp/         # Read-only WhatsApp Desktop & Web adapters
├── native/               # Native helpers (C / Apple Speech / Windows bridge)
├── skill/                # Reader skill manifest & agent integration template
├── scripts/              # Build, runtime preparation, signing scripts
├── docs/                 # Architecture & protocol specifications
└── test/                 # Automated unit & integration tests
```

---

## Contributing & Notices

- Contributions are welcome! Please read [CONTRIBUTING.md](CONTRIBUTING.md) first.
- Third-party component licenses are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
- **Important Caution**: The optional `whatsapp-web.js` adapter relies on an unofficial WhatsApp Web client implementation and is subject to platform terms and session restrictions. Always prioritize local read-only desktop sources where available, and ensure proper authorization before processing or exporting chat data.

## License

Licensed under the [MIT License](LICENSE).
