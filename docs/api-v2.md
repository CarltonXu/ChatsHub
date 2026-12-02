# ChatsHub V2：来源发现与只读查询

默认本机 `127.0.0.1:6132`；地址与端口可在「设置 → API 与权限 → 网络监听」调整。仅提供 V2 和公开的 `/health`。监听网卡后，其他能访问该网卡的设备也可以直连 V2。V2 始终要求 Bearer Token 和相应的数据源授权。不负责连接账号、开启共享、发送、通用附件下载或调度；导出正文直接返回给调用方，不替调用方写文件。旧 API 路径返回 404。

### 内网直连（无需转发）

1. 在「网络监听」选择这台 Mac 的可信内网地址并保存。也可使用 `0.0.0.0`，但它会监听所有 IPv4 网卡，**不是调用地址**。升级会保留原监听设置：此前已监听网卡或 `0.0.0.0` 的用户，升级后 V2 也会按该设置对外可达。当前没有应用层 IP 白名单；不要暴露给公网或不可信网络。
2. 在远程 Agent 上设置 `CHATSHUB_API_BASE_URL=http://<Mac的内网地址>:<端口>`，按需配置 `CHATSHUB_API_TOKEN`。先从该设备调用 `/health`，再携带 Token 调用 `/api/v2/status`。直连是 HTTP，仅在可信且链路已加密的内网中使用。IPv6 地址需用方括号包住。
3. 主服务响应中的 `baseUrl` 是给本机工具的地址（通常是回环地址），远程 Agent 应继续使用用户明确配置的地址，不自动切换。

### 可选：私有 HTTPS 代理

1. 在「ChatsHub Reader → 连接信息 → 服务详情」展开「私有 HTTPS 代理」。配置你管理的私有 HTTPS 反向代理（例如 Tailscale Serve，不使用公网 Funnel），代理目标为 `http://127.0.0.1:16132`。限制可访问的内网设备，不要代理主服务端口。
2. 填写代理的 HTTPS 访问地址，点「保存并启用」。独立入口默认关闭，只绑定 Mac 回环，只提供 `/health` 和 `/api/v2/*`。V2 仍使用当前 Token 和已有的数据源共享权限。退出 ChatsHub 会停止入口。
3. 在「私有 HTTPS 代理」点「复制测试命令」，从 Agent 所在设备执行以验证 TLS、服务和鉴权。应用显示「本机代理入口已就绪」不代表其他内网设备都可达。
4. 已安装 Reader 的 Agent 更换代理地址时，只需「复制连接配置」更新 `CHATSHUB_API_BASE_URL`。Skill 正文和哈希不随监听地址改变。不要在代理地址变化时自动探测或复用到其他未经确认的接口。

## 接口一览

| GET 路径（除健康检查外加 `/api/v2`） | 返回 |
| --- | --- |
| `/health`（根路径、公开） | HTTP 连通性、应用版本、`baseUrl` 和 Reader manifest。`readerReady` 表示至少一个共享来源已就绪；主入口历史字段 `ready` 仍表示 WhatsApp 状态；公开响应不包含账号信息或详细运行错误。 |
| `/status` | `service`、`apiVersion`、`version`、`skill`、`readySources` 和 `sources`；通过鉴权后不读取聊天。 |
| `/capabilities` | 当前接口目录，包括方法、路径与 JSON 示例。 |
| `/sources` | `id`、`provider`、`mode`、`ready`、`capabilities`。`identity=account` 为当前安装中按来源模式和账号稳定的 ID；否则仅连接期有效。 |
| `/time` | `time`、`unix`、`timezone`。 |
| `/skill/:name` | 当前 Reader 的版本、本机 `baseUrl`、按该地址生成的 `markdown` 和 UTF-8 `contentHash`（SHA-256）；未知名称 404。 |
| `/conversations/recent` | 最近活跃会话；跨来源合并后排序分页，不接受关键词。 |
| `/contacts` | 查找本机可见联系人和群。支持 `q`、`type=all\|user\|group`。 |
| `/groups` | 只查群，可传关键词 `q`；与 `/contacts?type=group` 共用实现。 |
| `/conversations/resolve` | 将 `q` 解析为唯一可读取会话，或返回歧义及候选。 |

## 会话目录

四个入口均可传 `sourceId`；省略时跨所有已授权来源。列表支持 `limit`（1–200，默认 50）、`offset`（从 0 开始）和响应的 `nextOffset`。最近活跃会话按最后消息时间降序，无可确认时间的会话不纳入。联系人和群聊按名称、可用昵称、备注、原始 ID 或微信精确 MD5 匹配，再分页。结果不合并同名会话；每条携带 `sourceId`、`id`、平台及 `identity`。

`coverage.catalog=local_visible_conversations`：目录不是完整通讯录，不承诺找到从未聊过的好友。`coverage.sources` 描述各来源的读取结果；`coverage.state=partial` 时不可把空结果解释为不存在。指定的来源未共享返回 404，未就绪返回 503。

`/conversations/resolve` 的 `q` 必填。匹配优先级为**原始 ID / 微信 MD5 精确匹配 → 名称、可用昵称或备注精确匹配 → 模糊匹配**。只接受最高优先级的唯一结果，返回 `sourceId`、`conversationId` 和 `conversation`；同级多人返回 `409 conversation_ambiguous`（最多 20 个 `candidates`，`total` 为全部同级候选数）；覆盖不完整无法确定唯一结果时返回 `503 conversation_lookup_incomplete`，可指定来源重试；完整范围未匹配返回 404。

微信 `identity.nativeId` 为原始用户名（如 `wxid_…`、`…@chatroom`、`filehelper`），`identity.md5` 为该字符串的 UTF-8 MD5 十六进制。微信请求的 `conversationId` 接受原始 `id` 或 MD5；哈希仅在请求所选、已授权的 `sourceId` 内解析，不是鉴权凭据。WhatsApp 使用原始会话 ID，不构造微信式哈希。

**迁移：** 旧 `/api/v2/recent_chat` 已移除，不保留别名。看最近活跃用 `/api/v2/conversations/recent`；旧请求带 `q` 则改为 `/api/v2/contacts`，其中 `kind=group` 对应 `/api/v2/groups`，`kind=direct` 对应 `/api/v2/contacts?type=user`。原有来源级列表、解析和旧 GET 消息/搜索路由仍不恢复；读消息及搜正文继续用 `POST /query/messages`、`POST /query/search`。

## 结构化请求与导出

以下均为 `POST`，加前缀 `/api/v2`，发送 `Content-Type: application/json` 和 Bearer Token。先从 `/sources` 取当前可用的来源 ID，再用 `/contacts`、`/groups` 或 `/conversations/resolve` 获取对应会话 ID。

| 路径 | JSON 参数与响应 |
| --- | --- |
| `/query/messages` | 必填 `sourceId`、`conversationId`。可选 `limit` (1–200，默认 50)、`offset`、`q`、`direction` (`all` / `incoming` / `outgoing`)、`messageTypes` (`text` / `image` / `video` / `audio` / `document` / `other`)、`timeRange` (`from` 含、`until` 不含，Unix 秒)。返回 `messages`、`coverage`、`nextOffset`。 |
| `/query/message-context` | 额外必填 `messageId`，`before` / `after` 各 0–25，默认 3。默认扫描当前 200 条，支持指定分页位置；找不到目标返回 404。 |
| `/query/conversation-overview` | 和 `/query/messages` 相同筛选项。返回发言人、类型和时间统计，不调用模型。 |
| `/exports/conversation` | 同查询参数，另有 `format` (`json` / `markdown` / `html` / `csv`) 与 `maxPages` (1–5，默认 1)。响应是下载文件正文。 |
| `/exports/group` | 同上，服务端校验目标是群聊。 |

导出最多 5 页或 1000 条扫描记录；一次最多返回 4 MiB，超限缩小 `limit` 或范围。微信和 WhatsApp Desktop 支持消息分页；WhatsApp Web 支持在当前浏览器最多 5,000 条近期记录的窗口内分页，达到上限且仍可能有更早消息时返回 `partial`。微信直读和 WhatsApp Desktop 的时间范围由数据库执行；其他来源作用于可读窗口。`X-ChatsHub-Next-Offset`、`X-ChatsHub-Pages`、`X-ChatsHub-Scanned`、`X-ChatsHub-Returned` 和 `X-ChatsHub-Scope` 描述成功导出的范围；`422 empty_export` 也可能有 `nextOffset`，表示该批没命中，不代表没有历史。API 导出不含二进制附件。需要 ZIP 和附件请用 ChatsHub 当前会话的导出面板。

```sh
curl --fail-with-body -D export-headers.txt -o conversation.html \
  -H "Authorization: Bearer $CHATSHUB_API_TOKEN" \
  -H 'Content-Type: application/json' \
  --data '{"sourceId":"SOURCE_ID","conversationId":"GROUP_ID","format":"html","limit":100,"maxPages":2,"timeRange":{}}' \
  http://127.0.0.1:6132/api/v2/exports/group
```

在应用的 **API → 接口目录 → 测试** 可挑选就绪来源、查看并编辑请求示例、复制 cURL；只有点「发送请求」才执行选定操作。请求调试器最多展示 80 KiB 原始响应；HTML 只作为文本显示。示例不会包含真实 Token。结构化查询与导出并发达到上限返回 `429 query_busy`，待现有请求完成后再试。

## 扩展边界

API 响应包含 `X-ChatsHub-Request-Id`。可在应用「日志 → API 审计」按此 ID 定位，或从内置调试器直接跳转。调用方可选用 `X-ChatsHub-Client: codex`、`claude-code`、`openclaw`、`cli`、`script` 作为自报标识；它不是身份验证，不改变权限。审计以连接对端为 IP，不采信代理转发头。默认隐藏成功的健康检查，可按需显示。

审计单独保存在应用资料的 `logs/api-audit.jsonl`，最多保留 30 天、12,000 条或 8 MiB（先达到者为准）。只记录请求参数和结果的白名单摘要，不保存搜索原文、聊天正文、附件、真实 Token 或完整请求头。运行日志的「清空显示」不影响审计。

注册新来源时提供 `provider`、`mode`、`ready()` 及 `readerConversations` / `messages`。可按适配器增设 `readerSearch`、用于校验群聊导出的 `conversationInfo` 和分页标志；`supports(method)` 可动态关闭能力（比如 WhatsApp Web 没有可用缓存）。V2 响应使用字段白名单，不向调用方暴露本机附件路径、头像、密钥或账号目录。稳定来源 ID 可用于同一安装中长期关联；不跨设备、账号或模式复用。引用 URL 和游标仍仅本连接有效。

微信加入注册表前需在应用中明确授权，断开或撤销后请求失败；已在途的查询在返回前重新校验。WhatsApp 沿用现有连接和授权规则，Web 的跨会话搜索只读本机缓存，Desktop 搜索当前数据库。底层仍复用现有 HTTP 监听生命周期，WhatsApp 重启期间 API 会短暂不可达，微信本机连接不会因此断开。

## 只读证据接口

| 接口 | 参数、能力与限制 |
| --- | --- |
| `POST /api/v2/query/search` | `sourceId`、`q`，可选 `conversationId`、`timeRange`、`limit`（1–100）和 `mode`（`auto` 默认、`deep` 跳过索引）。用 `{ "cursor": nextCursor }` 续读。支持微信本机直读和 WhatsApp Desktop；WhatsApp Web 有缓存时搜索缓存，无缓存时使用当前浏览器的关键词搜索；两者都不承诺全历史覆盖。当前是字面检索，不是语义模型检索。 |
| `GET /api/v2/media/:mediaRef` | 原样请求消息的 `media.url`，支持微信、WhatsApp Desktop 的本机图片，以及 WhatsApp Web 已授权连接可取得的图片，至多 8 MiB，仅有 PNG/JPEG/GIF/WebP/AVIF。短期引用不含本机路径，不支持任意文件下载；请求仍需 Token。 |
| `POST /api/v2/query/voice-transcribe` | `messageRefs`（1–20）及可选 `force`；微信和 WhatsApp 语音复用 macOS 离线识别；WhatsApp Ogg/Opus 需要本机 FFmpeg。返回 `transcribed` / `pending` / `failed`。每次最多启动两项，等待约 8 秒，仍在运行的单项会在本机继续，其余 `pending` 项由调用方续传；不批量后台排队、不把音频送给模型厂商。成功记录是当前连接的本机内存缓存。 |
| `GET /api/v2/sources/:sourceId/conversations/:conversationId/members` | 群成员快照，含 `observedAt`、`nextOffset`、`scope`。支持微信直读、具有明确群关系的 WhatsApp Desktop 成员表、以及已连接 WhatsApp Web 的群元数据。非历史名单；只返回成员 ID 与名称。 |
| `POST /api/v2/query/report` | 与 `/query/messages` 同样的范围，另有 `maxPages`（1–5）及 `format`（`html` / `markdown`）。返回证据底稿，不做 AI 总结或 PNG 渲染；`X-ChatsHub-Coverage` 和 `X-ChatsHub-Next-Offset` 指出是否还有数据。 |

WhatsApp 和微信共用会话目录、标识解析、消息查询与群成员入口。WhatsApp Desktop 群成员来自明确关联到该群的记录，有活跃标记时排除非活跃成员；缺少支持的表结构不宣告 `groupMembers`，名单暂不可用时返回 `503 group_snapshot_unavailable`，不拿历史发言人冒充成员。WhatsApp Web 群成员来自已连接浏览器的群元数据，和聊天缓存是两回事。Web 查会话优先读当前连接，回退到本机缓存时标为 `partial`；历史正文可使用缓存或 Web 搜索；上下文先查本机缓存，未找到时检查最近 500 条浏览器可读消息。Web 的图片和语音按消息引用获取，请求媒体时可能从 WhatsApp 下载；识别仍仅在本机执行，不将语音交给云模型。

`GET /sources` 给出 `imageRead`、`voiceTranscription`、`groupMembers`、`nativeTimeRange`、`pagedSearch` 和 `messageContext`，不能只按提供方名称猜能力。没有截图、语音或全量覆盖时应如实说明。搜索有 `nextCursor` 时，用 `{"cursor":"返回的值"}` 继续；调试器可点击「继续搜索」。单批次可能没有命中，但不会因累计扫描超过 1,500 条而停止；未知覆盖与 Web 缓存用 `partial`，不应断言“没有记录”。并发 `429` 提供 `Retry-After`；`404 reference_expired` 要重读消息或查询；`503 voice_model_not_ready` 要检查本机离线识别可用性；`503 voice_decoder_unavailable` 表示该语音格式缺少本机解码器（例如 WhatsApp Ogg/Opus 未安装 FFmpeg）。API 不下载视频或通用文件附件，不发送、不调度。

### 索引查询与原来源核对

`POST /api/v2/query/search` 默认优先使用用户已启用、且覆盖所选已授权来源的本机索引；没有可用索引时仍走原来源搜索。`coverage.engine=index` 表示结果来自索引快照；`coverage.queryBackend` 区分全文索引 `fts5_trigram` 和较慢的本机 SQLite 匹配 `sqlite_scan`；`coverage.engine=source` 表示直接查询来源。索引不包含外部 Agent 可读权限标记以外的会话来源，**离线归档不通过 Reader 开放**。索引中的结果可能滞后于源端删除或新增，原文可用性以重新定位为准。`coverage.indexedCatalogComplete` 仅描述已知的索引进度，不等于实时全库完整性；索引耗尽仍返回 `partial`。查无结果或需要核对原来源时，可用相同查询参数加 `"mode":"deep"` 新开搜索。不要在游标请求中附加其他参数，也不要认为深查一定能覆盖 WhatsApp 手机完整历史。

## API 审计

所有到达 ChatsHub HTTP 服务的请求都留审计摘要，包括未匹配路径、旧路径、鉴权拒绝和提前关闭；连接在 HTTP 服务之外失败时没有记录。「显示成功的健康检查」只影响列表，不影响留存。未匹配路径可按接口「未匹配接口」筛选。出于隐私考虑，详情保留安全的路径模板或版本前缀及路径指纹，不保存未知路径或它的查询串原文。

默认只记录请求与响应摘要。在「日志 → API 审计」打开「留存请求与响应正文」后，**新发起且通过鉴权的 V2 请求**可记录查询参数、请求体和响应体。每项上限 128 KiB，超过上限不会把不完整的 JSON 写入记录。保留期限和总容量沿用本机审计日志；开启正文会更快占用保留容量。旧记录无法补录，关闭后既有正文随审计记录过期。

正文可能包含已授权的聊天内容，请按需开启。不会记录 Authorization 等请求头，部分凭据字段和当前 Token 会被遮盖。来源 IP 取自实际连接，私有 HTTPS 代理入口只看到代理对端，不依赖客户端可伪造的转发头。第三方 Agent 名称为客户端自报，不等于身份验证。
