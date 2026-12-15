(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.ChatsHubTourGuide = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  const STORAGE_KEY = 'chatshub.guide.state.v1';

  function isMacPlatform() {
    if (typeof navigator === 'undefined') return true;
    return /mac/i.test(String(navigator.platform || navigator.userAgent || ''));
  }

  function buildGuideCatalog() {
    const isMac = isMacPlatform();
    return [
      {
        id: 'wechat',
        category: 'setup',
        categoryLabel: '初始化配置',
        shortTitle: '微信数据源',
        question: '如何从零配置微信数据源？',
        steps: [
          {
            title: '在数据源列表中点选「微信」',
            body: '进入「设置 → 数据源」，点击微信卡片（已配置过的账号可在上方直接点进管理）打开本机只读配置流。',
            target: '#setupWx',
            fallbackTarget: '#addedWx',
            altFallbackTarget: '#sourceCatalog',
            suppressFallbackNote: true,
            advanceOnClick: true,
            prepare: (ctx) => ctx.openSettings('sources', { resetSourceFlow: true }),
          },
          {
            title: '选择连接方式（默认推荐环境检查）',
            body: '保持「环境检查」即可自动提取数据库和图片密钥；如果手头已备好 64 位数据库密钥，可切到右侧「使用已有密钥」。',
            target: '.wx-mode-picker',
            fallbackTarget: '#wxConfig',
            prepare: (ctx) => {
              ctx.openSourceProvider('wechat');
              ctx.clickIfPresent('#wxModeAuto');
            },
          },
          {
            title: '检查本机环境与系统权限',
            body: '点击「开始检查」核对微信目录与取钥环境；若提示缺少磁盘或辅助授权，点击「打开系统授权设置」完成授权后再点「下一步」。',
            target: '#wxAutoStepEnvironment',
            fallbackTarget: '#wxConnectionSetup',
            prepare: (ctx) => {
              ctx.openSourceProvider('wechat');
              ctx.clickIfPresent('#wxModeAuto');
            },
          },
          {
            title: '触发登录并自动获取密钥',
            body: isMac
              ? '点「自动获取密钥并连接」并按提示退出微信后重登一次，程序会自动提取数据库与图片解密密钥；建议勾选「安全记住此连接」。'
              : '进入下一步后按指引先让微信停在登录页，再点「自动获取密钥并连接」并用手机扫码登录，系统会自动同时取回文字与图片密钥。',
            tip: '注意：这里无需输入微信登录密码或手机验证码，全程只读本机解密所需凭据。',
            target: '#wxAutoStepKey',
            fallbackTarget: '#wxConnectionSetup',
            prepare: (ctx) => ctx.openSourceProvider('wechat'),
          },
          {
            title: '确认「已连接」后前往会话',
            body: '校验通过后顶部状态变为「已连接」，直接点击「查看会话」即可进入聊天界面浏览文字、语音、文件与自动解密的原图。',
            target: '.wx-connection-actions',
            fallbackTarget: '#wxConfig',
            prepare: (ctx) => ctx.openSourceProvider('wechat'),
          },
          {
            title: '按需重取图片密钥或开放 API',
            body: '若个别历史图片无法打开或需切号，可展开下方「高级设置」重新提取或校验密钥；若要给 Agent 读微信，点右侧「管理权限」开启 API。',
            target: '#wxAdvanced',
            fallbackTarget: '#btnWxManageApi',
            altFallbackTarget: '#wxConfig',
            prepare: (ctx) => {
              ctx.openSourceProvider('wechat');
              ctx.setWeChatAdvancedOpen(true);
            },
            cleanup: (ctx) => ctx.setWeChatAdvancedOpen(false),
          },
        ],
      },
      {
        id: 'whatsapp',
        category: 'setup',
        categoryLabel: '初始化配置',
        shortTitle: 'WhatsApp',
        question: '如何连接 WhatsApp？',
        steps: [
          {
            title: '在数据源列表中点选「WhatsApp」',
            body: '打开「设置 → 数据源」点击 WhatsApp 入口，可与微信同时连接、数据互不干扰。',
            target: '#setupWa',
            fallbackTarget: '#addedWa',
            altFallbackTarget: '#sourceCatalog',
            suppressFallbackNote: true,
            advanceOnClick: true,
            prepare: (ctx) => ctx.openSettings('sources', { resetSourceFlow: true }),
          },
          {
            title: '选择读取方式（Web 或 Desktop）',
            body: isMac
              ? '推荐「WhatsApp Web」实时监听新消息；若只读 Mac 上已有离线库，可切到「WhatsApp Desktop」。'
              : '默认使用「WhatsApp Web」手机扫码接入，可实时同步近期会话并在后台持续更新。',
            target: '.source-picker',
            fallbackTarget: '#waSetup',
            prepare: (ctx) => ctx.openSourceProvider('whatsapp'),
          },
          {
            title: '打开独立窗口扫码登录',
            body: '确认浏览器后点顶部主按钮打开独立扫码窗口，用手机 WhatsApp 扫码确认；切入后台即可关掉浏览器窗口。',
            tip: 'ChatsHub 会使用独立网页资料隔离登录态，不会读取你的日常浏览器标签页。',
            target: '#waBrowserPanel',
            fallbackTarget: '.connection-hero',
            prepare: (ctx) => ctx.openSourceProvider('whatsapp'),
          },
          {
            title: '查看连接进度与异常诊断',
            body: '扫码后在这里查看实时同步进度；若长时间卡在加载阶段，可展开诊断复制摘要或查看日志定位。',
            target: '#waConnectionDiagnostics',
            fallbackTarget: '#syncProgressCard',
            prepare: (ctx) => ctx.openSourceProvider('whatsapp'),
          },
          {
            title: '核对会话读取与开放 API',
            body: '右侧「会话读取」显示同步完成后，即可切到左侧「会话」页浏览；需要授权外部 Agent 访问时，点下方「管理权限」。',
            target: '.source-summary',
            fallbackTarget: '#btnWaManageApi',
            prepare: (ctx) => ctx.openSourceProvider('whatsapp'),
          },
        ],
      },
      {
        id: 'models',
        category: 'setup',
        categoryLabel: '初始化配置',
        shortTitle: '大模型与容灾',
        question: '如何配置大模型与容灾备用？',
        steps: [
          {
            title: '打开「新增连接」配置面板',
            body: '进入「设置 → AI 能力」，点击右上角「新增连接」展开模型配置表单。',
            target: '#btnNewSummaryModel',
            fallbackTarget: '[data-settings-panel="models"]',
            advanceOnClick: true,
            prepare: (ctx) => ctx.openSettings('models'),
          },
          {
            title: '选择连接类型（含中转与本地 Agent）',
            body: '按你手头的资源选 OpenAI 官方、兼容 API 中转、本机 Ollama，或直接调用已登录的本机 Codex / Claude / Gemini CLI。',
            target: '#modelType',
            fallbackTarget: '#modelEditor',
            prepare: (ctx) => {
              ctx.openSettings('models');
              ctx.ensureModelEditorOpen();
            },
          },
          {
            title: '填写地址、协议与 API Key',
            body: '兼容中转支持填写 https:// 或内网 http:// 基础地址；本地 Agent CLI 和 Ollama 无需填写 API Key，可点「探测本机」检查命令。',
            tip: '兼容平台填基础地址时一般包含 /v1（如 http://127.0.0.1:3000/v1），不要附带多余查询参数。',
            target: '#modelKeyLabel',
            fallbackTarget: '#modelEditor',
            prepare: (ctx) => {
              ctx.openSettings('models');
              ctx.ensureModelEditorOpen();
            },
          },
          {
            title: '输入或一键拉取模型 ID',
            body: '填好地址和 Key 后点右侧「拉取模型」自动填充可用列表，或直接输入服务端支持的模型 ID。',
            target: '#btnModelCatalog',
            fallbackTarget: '#modelId',
            altFallbackTarget: '#modelEditor',
            prepare: (ctx) => {
              ctx.openSettings('models');
              ctx.ensureModelEditorOpen();
            },
          },
          {
            title: '点击「测试并保存」验证可用性',
            body: '务必点「测试并保存」发一次真实探活请求；只有状态变为「已通过」的连接，才会出现在主模型与容灾备选清单里。',
            target: '#btnTestSummaryModel',
            fallbackTarget: '.model-editor-actions',
            prepare: (ctx) => {
              ctx.openSettings('models');
              ctx.ensureModelEditorOpen();
            },
          },
          {
            title: '配置主力模型与容灾备用链路',
            body: '回到上方拓扑卡分别指定主力模型和备用模型（推荐不同渠道或本机模型兜底），勾选自动切备后可点「一键验证链路」双端测通。',
            target: '#aiTopologyCard',
            fallbackTarget: '#aiBackupSlot',
            prepare: (ctx) => {
              ctx.openSettings('models');
              ctx.collapseEmptyModelEditor();
            },
          },
          {
            title: '按场景分配最合适的算力',
            body: '下方可单独为「智能工作台研判」「会话深度摘要」「文件分析」选定不同模型（留空则沿用默认主模型），改完点「保存能力配置」。',
            target: '#storageAiForm',
            fallbackTarget: '#storageAIConfigTitle',
            prepare: (ctx) => {
              ctx.openSettings('models');
              ctx.collapseEmptyModelEditor();
            },
          },
        ],
      },
      {
        id: 'backup',
        category: 'setup',
        categoryLabel: '初始化配置',
        shortTitle: '自动归档计划',
        question: '如何创建定时自动归档并查看？',
        steps: [
          {
            title: '点击「新建归档计划」开启向导',
            body: '进入「设置 → 自动归档」，点「新建归档计划」打开 5 步配置向导；支持微信与 WhatsApp Desktop 增量定时备份。',
            target: '#btnNewBackup',
            fallbackTarget: '[data-settings-panel="backup"]',
            advanceOnClick: true,
            prepare: (ctx) => ctx.openSettings('backup'),
          },
          {
            title: '第 1 步：选择数据源与要备份的会话',
            body: '在向导里选好来源账号后，搜索并勾选要长期留存的群聊或联系人（单个计划最多选 500 个会话），点「下一步」。',
            tip: '已在其他归档计划里的群聊会自动灰显锁定，避免重复备份占用空间。',
            target: '#backupWizardBody',
            fallbackTarget: '#btnNewBackup',
            prepare: (ctx) => ctx.openSettings('backup'),
          },
          {
            title: '第 2 步：别漏选媒体与文档附件',
            body: '在「归档范围」先定时间跨度（如最近 30 天或全部历史），内容类型建议选「全部类型」或自定义勾选图片、视频、语音和文档。',
            target: '#backupWizardTrack',
            fallbackTarget: '#btnNewBackup',
            prepare: (ctx) => ctx.openSettings('backup'),
          },
          {
            title: '第 3–5 步：定目录、频率并启动首轮备份',
            body: '依次指定本机保存文件夹、后台增量周期（如每 1 小时）和计划名称，核对预览信息后点「保存并立即运行」。',
            target: '#backupNext',
            fallbackTarget: '#btnNewBackup',
            prepare: (ctx) => ctx.openSettings('backup'),
          },
          {
            title: '在列表一键「打开离线档案」',
            body: '建好后的计划会展示在这里，直接点「打开离线档案」即可在浏览器脱机查看；多群档案顶部支持模糊搜索快速切群。',
            target: '#backupPlans',
            fallbackTarget: '.backup-toolbar',
            prepare: (ctx) => ctx.openSettings('backup'),
          },
          {
            title: '在任务页核对写入明细与重试',
            body: '点击「查看归档任务」可跳转到「任务 → 归档」，查看每个群的文本与附件写入数量，如有缺失项可直接查看原因或重试。',
            target: '#btnBackupTasks',
            fallbackTarget: '.backup-toolbar',
            prepare: (ctx) => ctx.openSettings('backup'),
          },
        ],
      },
      {
        id: 'wechatBot',
        category: 'setup',
        categoryLabel: '初始化配置',
        shortTitle: '微信机器人',
        question: '如何接入微信机器人并用语音控管？',
        steps: [
          {
            title: '进入「接入 → 微信机器人」扫码连接',
            body: '点「扫码登录微信机器人」，用手机微信扫二维码并在手机上确认；中间进度流转至绿色对钩「就绪可用」即完成连接。',
            target: '#wechatBotConnect',
            fallbackTarget: '#wechatBotCard',
            prepare: (ctx) => ctx.openApiTab('bot'),
          },
          {
            title: '点「发送测试通知」验证双向通道',
            body: '连上后点击「发送测试通知」（未发过消息也能直接点），只要手机微信收到测试推送，说明上下行通道已完全畅通。',
            target: '#wechatBotTest',
            fallbackTarget: '#wechatBotCard',
            prepare: (ctx) => ctx.openApiTab('bot'),
          },
          {
            title: '查看右侧 AI 能力状态条',
            body: '查待办、日程、订阅不需要模型即可秒回；如果要总结多群讨论内容，请确保这里显示可用模型（未配可点右侧直达设置）。',
            target: '#wechatBotAiBanner',
            fallbackTarget: '.bot-capability-card',
            prepare: (ctx) => ctx.openApiTab('bot'),
          },
          {
            title: '用语音或文字直接发送指令',
            body: '在手机微信对机器人发语音或文字说：「今天有什么日程」「我的待办」「帮我记一个周五交报价的待办」「订阅 合同」「今日简报」。',
            tip: '所有待办、日程和订阅均统一保存在本机 ChatsHub 平台中，与桌面端工作台实时互通。',
            target: '#wechatBotCapGroups',
            fallbackTarget: '.bot-capability-card',
            prepare: (ctx) => ctx.openApiTab('bot'),
          },
          {
            title: '在「收发记录」核对交互过程',
            body: '每条发来的文字、语音转写内容与机器人的回复，都会实时记录在左侧，方便对照核查。',
            target: '#wechatBotTranscript',
            fallbackTarget: '#wechatBotRecordsTitle',
            prepare: (ctx) => ctx.openApiTab('bot'),
          },
          {
            title: '切到「运行监控」看请求处理详情',
            body: '下方可展开每条请求的命中规则、上下文检索与模型耗时，遇到没有按预期回复时能第一时间定位。',
            target: '#wechatBotRequestsMode',
            fallbackTarget: '#wechatBotLogsTitle',
            prepare: (ctx) => ctx.openApiTab('bot'),
          },
        ],
      },
      {
        id: 'agentApi',
        category: 'setup',
        categoryLabel: '初始化配置',
        shortTitle: 'Agent / MCP',
        question: '如何让 Agent / MCP 接入 ChatsHub？',
        steps: [
          {
            title: '先为数据源点击「开放 API」',
            body: '在「设置 → API 与权限」中，为你授权外部工具查阅的微信或 WhatsApp 来源点「开放 API」（随时可一键收回，不影响软件内浏览）。',
            target: '#apiPermissionSettingsTitle',
            fallbackTarget: '[data-settings-panel="api"]',
            prepare: (ctx) => ctx.openSettings('api'),
          },
          {
            title: '核对本机网络监听地址与端口',
            body: '默认仅监听回环地址 127.0.0.1:6132 且强制校验 Token；仅当 Agent 跑在虚拟机或局域网另一台机器时才需切内网网卡。',
            tip: '请勿将无鉴权保护的服务直接暴露到公网。',
            target: '.api-host-card',
            fallbackTarget: '[data-settings-panel="api"]',
            prepare: (ctx) => ctx.openSettings('api'),
          },
          {
            title: '进入「接入 → Reader / API」核对第 1 步',
            body: '第 1 步变成绿色「已就绪」代表来源授权已生效；若仍提示未授权，直接点提示里的按钮可跳回设置补开。',
            target: '#guideStep1',
            fallbackTarget: '#accessReader',
            prepare: (ctx) => ctx.openApiTab('reader'),
          },
          {
            title: '第 2 步选择要接入的 Agent',
            body: '点选 Codex、Claude Code、Gemini 或其他 Agent，下方安装命令、SKILL 协议与连接模板会自动切到对应格式。',
            target: '#guideStep2',
            fallbackTarget: '#accessReader',
            prepare: (ctx) => ctx.openApiTab('reader'),
          },
          {
            title: '第 3 步复制指令、MCP 配置与 Token',
            body: '点「复制安装指令」直接发给 Agent，或在预览卡切换到「MCP 配置」复制端点；调用端所需的地址与 Token 可在右侧栏一键复制。',
            target: '#guideStep3',
            fallbackTarget: '#apiClientBase',
            prepare: (ctx) => ctx.openApiTab('reader'),
          },
          {
            title: '用下方「接口目录」就地测试调通',
            body: '可以在这里搜任意只读接口点「测试」打开调试台核对真实返回，或点「复制测试命令」在命令行验证，确认无误即接入完成。',
            target: '.api-directory',
            fallbackTarget: '#apiEndpointList',
            prepare: (ctx) => ctx.openApiTab('reader'),
          },
        ],
      },
      {
        id: 'chats',
        category: 'feature',
        categoryLabel: '高频功能使用',
        shortTitle: '会话操作',
        question: '如何在「会话」搜索、中英互译与导出？',
        steps: [
          {
            title: '切换平台来源与筛选会话',
            body: '顶部一键切换 WhatsApp / 微信；下方搜索框可按群名或联系人过滤，左侧分隔线支持拖拽调整宽度。',
            target: '#page-chats .inbox-source-row',
            fallbackTarget: '#page-chats',
            prepare: (ctx) => ctx.openPage('chats'),
          },
          {
            title: '用全局搜索（⌘K）跨群秒找历史',
            body: '点击「搜索 ⌘K」可在全部已连接平台与群聊中按关键词、发送人和日期范围跨会话精准查找聊天与文件。',
            target: '#btnUnifiedSearch',
            fallbackTarget: '#page-chats .inbox-header',
            prepare: (ctx) => ctx.openPage('chats'),
          },
          {
            title: '用会话顶栏跳日期、生成摘要或导出',
            body: '选中左侧任意会话后，消息顶栏解锁「日期」跳转、「搜索（⌘F）」、「摘要」（带原文跳转的 AI 总结）和「导出」（HTML/MD/CSV/JSON+附件）。',
            target: '#threadTools',
            fallbackTarget: '#wxThreadTools',
            altFallbackTarget: '#page-chats .thread-header',
            suppressFallbackNote: true,
            prepare: (ctx) => ctx.openPage('chats'),
          },
          {
            title: '右键消息气泡：中英互译与多选批量处理',
            body: '在任意聊天消息上鼠标右键：可直接「中英互译此条」或「互译当前已加载消息」（气泡内直接呈流光加载并展示译文），也能开启「多选消息…」批量互译、总结或导出精选。',
            target: '#messageStack',
            fallbackTarget: '#wxMessageStack',
            altFallbackTarget: '#page-chats .thread-pane',
            suppressFallbackNote: true,
            prepare: (ctx) => ctx.openPage('chats'),
          },
          {
            title: '在「任务」页持久回看所有摘要与导出',
            body: '所有耗时较长的 AI 摘要、简报与会话导出都会存入「任务」页对应 Tab，随时可以重新检索、复制原文或打开文件目录。',
            target: '#taskCenter',
            fallbackTarget: '#page-tasks',
            prepare: (ctx) => ctx.openPage('tasks'),
          },
        ],
      },
      {
        id: 'assistant',
        category: 'feature',
        categoryLabel: '高频功能使用',
        shortTitle: '智能工作台',
        question: '如何使用「智能」工作台追踪并闭环待办？',
        steps: [
          {
            title: '展开「运行影子」掌握后台监听明细',
            body: '点击顶部实时状态条可展开 6 阶段流水线，看清后台每次抓了哪些消息、过滤了哪些闲聊，或按时间补扫指定群聊。',
            target: '#assistantLiveBadge',
            fallbackTarget: '#page-assistant .workspace-header',
            prepare: (ctx) => ctx.openPage('assistant'),
          },
          {
            title: '用「⚙ 联动与范围」定制识别重点',
            body: '点这里可调整 AI 提取规则（只盯真实交付、排期和 @我 事项）、维护排除扫描名单，以及开启日历/提醒事项联动。',
            target: '#btnOpenIntegrations',
            fallbackTarget: '#page-assistant .workspace-header',
            prepare: (ctx) => ctx.openPage('assistant'),
          },
          {
            title: '在「待办与事件流」筛选、建卡与追踪',
            body: '左侧按「待确认 / 跟进中 / 已完结」、日期和来源筛选；后续群聊有相关回复时会自动追加更新并在语义确认完成后自动完结，也能手动「+ 新建」。',
            target: '.assistant-proposals-pane',
            fallbackTarget: '#page-assistant .assistant-master-detail',
            prepare: (ctx) => ctx.openPage('assistant'),
          },
          {
            title: '点时间线消息，右侧抽屉秒核上下文',
            body: '在右侧点击「关联时间线」中任意一条发言，右侧会滑出与原聊天窗口样式一致的上下文抽屉查看前后几句原话，也能一键跳回原会话。',
            target: '.assistant-inspector-pane',
            fallbackTarget: '#page-assistant .assistant-master-detail',
            prepare: (ctx) => ctx.openPage('assistant'),
          },
          {
            title: '用底部「更新事件」补充并驱动状态流转',
            body: '输入人工补充说明后点「更新事件」，你的记录会带上人工标记插进时间线末尾，并让工作台同步重刷进度或完结该待办。',
            target: '.inspector-update-bar',
            fallbackTarget: '.assistant-inspector-pane',
            prepare: (ctx) => ctx.openPage('assistant'),
          },
          {
            title: '每日简报与导出台账一键沉淀',
            body: '右上角支持一键汇总当天日程与待办生成「每日简报」（历史版本均留存在「任务 → 总结」），或「导出台账」为 MD / CSV / JSON 文件。',
            target: '.assistant-header-actions',
            fallbackTarget: '#btnAssistantBriefing',
            prepare: (ctx) => ctx.openPage('assistant'),
          },
        ],
      },
      {
        id: 'storage',
        category: 'feature',
        categoryLabel: '高频功能使用',
        shortTitle: '空间清理',
        question: '如何使用「空间」清理缓存与盘点大文件？',
        steps: [
          {
            title: '先在本机建立微信文件只读索引',
            body: '打开「空间」并确保已连接微信，点击「开始扫描」盘点图片、视频和文档（若有历史记录可直接读取索引，全程不修改微信原文件）。',
            target: '#storageScanPrimary',
            fallbackTarget: '#storageTitle',
            prepare: (ctx) => ctx.openPage('storage'),
          },
          {
            title: '切换「空间透镜 / AI 建议 / 找相似」',
            body: '用左侧栏切换分析维度：按群聊占用排行查看、用自然语言或本机规则筛选大旧文件，或纯本地找近似图片组。',
            target: '#page-storage .app-side',
            fallbackTarget: '#page-storage .app-shell',
            prepare: (ctx) => ctx.openPage('storage'),
          },
          {
            title: '预览详情并核对发送来源',
            body: '在右侧文件列表点开任意文件可预览图片/文档内容，并溯源是哪个群聊或联系人发来的，彻底避免盲删误伤重要资料。',
            target: '#storageWorkbench',
            fallbackTarget: '#page-storage .app-main',
            prepare: (ctx) => ctx.openPage('storage'),
          },
          {
            title: '重要文件先「标记保留」，冗余加进清理篮',
            body: isMac
              ? '重要合同与单据点「标记保留」上锁；确认可清理的重复图或大视频加入「清理篮」，避免误选。'
              : 'Windows 端支持精准盘点、预览和「标记保留」，帮你定位具体文件夹后按需清理（暂不直接移动微信源文件）。',
            target: '#storageBasketBar',
            fallbackTarget: '#storageWorkbench',
            prepare: (ctx) => ctx.openPage('storage'),
          },
          {
            title: '在清理篮复核体积后安全移入废纸篓',
            body: isMac
              ? '展开「清理篮」核对候选文件总体积，可先选择目录留一份备份再统一移入系统废纸篓，确保万无一失。'
              : '用右侧文件明细的「在文件夹中显示」可直接定位到磁盘对应目录进行整理，安全释放空间。',
            target: '#storageReviewDialog',
            fallbackTarget: '#storageBasketBar',
            altFallbackTarget: '#storageWorkbench',
            prepare: (ctx) => ctx.openPage('storage'),
          },
        ],
      },
    ];
  }

  function isElementVisible(el) {
    if (!el || el.hidden) return false;
    if (typeof el.closest === 'function' && el.closest('[hidden]')) return false;
    if (typeof el.getBoundingClientRect === 'function') {
      const rect = el.getBoundingClientRect();
      if (rect && (rect.width <= 0 || rect.height <= 0)) return false;
    }
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const style = window.getComputedStyle(el);
      if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
    }
    return true;
  }

  function resolveStepTarget(step) {
    if (typeof document === 'undefined') return { element: null, usedFallback: false };
    const candidates = [step?.target, step?.fallbackTarget, step?.altFallbackTarget].filter(Boolean);
    for (let i = 0; i < candidates.length; i++) {
      const sel = candidates[i];
      const el = typeof sel === 'function' ? sel() : document.querySelector?.(sel);
      if (isElementVisible(el)) {
        return { element: el, usedFallback: i > 0 };
      }
    }
    for (let i = 0; i < candidates.length; i++) {
      const sel = candidates[i];
      const el = typeof sel === 'function' ? sel() : document.querySelector?.(sel);
      if (el) return { element: el, usedFallback: i > 0 };
    }
    return { element: null, usedFallback: true };
  }

  function computePopoverLayout(targetRect, popSize, viewport) {
    const pad = 12;
    const gap = 14;
    const vw = Math.max(360, viewport?.width || 1200);
    const vh = Math.max(320, viewport?.height || 800);
    const pw = Math.min(popSize?.width || 358, vw - pad * 2);
    const ph = Math.min(popSize?.height || 220, vh - pad * 2);

    if (!targetRect || (targetRect.width <= 0 && targetRect.height <= 0)) {
      return {
        top: Math.max(pad, Math.round((vh - ph) / 2)),
        left: Math.max(pad, Math.round((vw - pw) / 2)),
        placement: 'center',
      };
    }

    const spaceBelow = vh - (targetRect.bottom + gap + pad);
    const spaceAbove = targetRect.top - gap - pad;
    const spaceRight = vw - (targetRect.right + gap + pad);
    const spaceLeft = targetRect.left - gap - pad;

    const clampLeft = (x) => Math.max(pad, Math.min(vw - pw - pad, Math.round(x)));
    const clampTop = (y) => Math.max(pad, Math.min(vh - ph - pad, Math.round(y)));

    if (spaceBelow >= ph) {
      return { top: Math.round(targetRect.bottom + gap), left: clampLeft(targetRect.left), placement: 'bottom' };
    }
    if (spaceAbove >= ph) {
      return { top: Math.round(targetRect.top - gap - ph), left: clampLeft(targetRect.left), placement: 'top' };
    }
    if (spaceRight >= pw) {
      return { top: clampTop(targetRect.top), left: Math.round(targetRect.right + gap), placement: 'right' };
    }
    if (spaceLeft >= pw) {
      return { top: clampTop(targetRect.top), left: Math.round(targetRect.left - gap - pw), placement: 'left' };
    }
    const preferTop = targetRect.top > vh * 0.48 ? pad : Math.max(pad, vh - ph - pad);
    return {
      top: preferTop,
      left: clampLeft(targetRect.right - pw),
      placement: 'inset',
    };
  }

  function loadGuideState() {
    try {
      const raw = typeof window !== 'undefined' && window.localStorage?.getItem(STORAGE_KEY);
      if (!raw) return { menuOpened: false, completedIds: [] };
      const parsed = JSON.parse(raw);
      return {
        menuOpened: !!parsed?.menuOpened,
        completedIds: Array.isArray(parsed?.completedIds) ? parsed.completedIds.filter((x) => typeof x === 'string') : [],
      };
    } catch {
      return { menuOpened: false, completedIds: [] };
    }
  }

  function saveGuideState(state) {
    try {
      if (typeof window !== 'undefined' && window.localStorage?.setItem) {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify({
          menuOpened: !!state.menuOpened,
          completedIds: [...new Set(state.completedIds || [])],
        }));
      }
    } catch { /* Ignore storage failures in restricted contexts */ }
  }

  function init({ switchPage } = {}) {
    if (typeof document === 'undefined') return null;
    const guides = buildGuideCatalog();
    let state = loadGuideState();
    let activeTour = null;
    let stepIndex = 0;
    let menuOpen = false;
    let repositionRaf = null;
    let runSeq = 0;
    let stepCleanup = null;
    let tourOpenedWxAdvanced = false;
    let clickTriggerCleanup = null;

    const byId = (id) => document.getElementById(id);
    const triggerBtn = byId('btnGuideMenu');
    const triggerDot = byId('guideMenuDot');
    const menuEl = byId('tourGuideMenu');
    const menuBody = byId('tourGuideMenuBody');
    const menuProgress = byId('tourGuideMenuProgress');
    const menuBar = byId('tourGuideMenuBar');
    const menuClose = byId('btnTourGuideMenuClose');
    const overlayRoot = byId('tourSpotlightRoot');
    const ringEl = byId('tourSpotlightRing');
    const popEl = byId('tourCoachmark');

    const ctx = {
      clickIfPresent(sel) {
        const el = typeof sel === 'string' ? document.querySelector?.(sel) : sel;
        if (el && typeof el.click === 'function') el.click();
      },
      openPage(page) {
        if (typeof switchPage === 'function') switchPage(page);
        else document.querySelector?.(`.nav-item[data-page="${page}"]`)?.click?.();
      },
      openSettings(tab, { resetSourceFlow = false } = {}) {
        ctx.openPage('settings');
        document.querySelector?.(`[data-setting="${tab}"]`)?.click?.();
        if (resetSourceFlow && tab === 'sources') {
          const backBtn = byId('backToSources');
          const sourceFlow = byId('sourceFlow');
          if (backBtn && sourceFlow && !sourceFlow.hidden) backBtn.click?.();
        }
      },
      openSourceProvider(provider) {
        ctx.openSettings('sources');
        const addedId = provider === 'wechat' ? 'addedWx' : 'addedWa';
        const setupId = provider === 'wechat' ? 'setupWx' : 'setupWa';
        const panelId = provider === 'wechat' ? 'wxConfig' : 'waSetup';
        const panel = byId(panelId);
        if (panel && !panel.hidden) return;
        const addedBtn = byId(addedId);
        const setupBtn = byId(setupId);
        if (addedBtn && !addedBtn.hidden) addedBtn.click?.();
        else setupBtn?.click?.();
      },
      ensureModelEditorOpen() {
        const form = byId('modelEditor');
        if (form && form.hidden) byId('btnNewSummaryModel')?.click?.();
      },
      collapseEmptyModelEditor() {
        const form = byId('modelEditor');
        if (!form || form.hidden) return;
        const hasInput = ['modelName', 'modelBase', 'modelKey', 'modelId'].some((id) => String(byId(id)?.value || '').trim().length > 0);
        if (!hasInput) byId('btnCloseModelEditor')?.click?.();
      },
      setWeChatAdvancedOpen(open) {
        const adv = byId('wxAdvanced');
        if (!adv) return;
        if (open) {
          if (!adv.open) {
            adv.open = true;
            tourOpenedWxAdvanced = true;
          }
        } else if (tourOpenedWxAdvanced) {
          adv.open = false;
          tourOpenedWxAdvanced = false;
        }
      },
      openApiTab(tab) {
        if (typeof switchPage === 'function') switchPage('api', { accessTab: tab });
        else {
          ctx.openPage('api');
          byId(tab === 'bot' ? 'accessTabBot' : 'accessTabReader')?.click?.();
        }
      },
    };

    const syncOverlayHost = (targetEl = null) => {
      if (!overlayRoot || !document.body) return;
      const openDialog = (typeof targetEl?.closest === 'function' ? targetEl.closest('dialog[open]') : null)
        || document.querySelector?.('dialog[open]');
      const desiredHost = openDialog || document.body;
      if (desiredHost && overlayRoot.parentNode !== desiredHost && typeof desiredHost.appendChild === 'function') {
        desiredHost.appendChild(overlayRoot);
      }
    };

    const clearStepHooks = () => {
      if (clickTriggerCleanup) {
        try { clickTriggerCleanup(); } catch { /* ignore */ }
        clickTriggerCleanup = null;
      }
      if (stepCleanup) {
        try { stepCleanup(ctx); } catch { /* ignore */ }
        stepCleanup = null;
      }
    };

    const syncTriggerBadge = () => {
      if (triggerDot) triggerDot.hidden = state.menuOpened;
      if (triggerBtn) triggerBtn.setAttribute('aria-expanded', String(menuOpen));
    };

    const renderMenu = () => {
      if (!menuEl || !menuBody) return;
      menuEl.hidden = !menuOpen;
      if (!menuOpen) {
        syncTriggerBadge();
        return;
      }
      const completedSet = new Set(state.completedIds);
      if (menuProgress) {
        menuProgress.textContent = `${completedSet.size} / ${guides.length}`;
      }
      if (menuBar) {
        const pct = guides.length ? Math.round((completedSet.size / guides.length) * 100) : 0;
        menuBar.style.width = `${pct}%`;
      }
      const frag = document.createDocumentFragment();
      const groups = [
        ['setup', '初始化配置'],
        ['feature', '高频使用'],
      ];
      let seqNum = 0;
      for (const [cat, heading] of groups) {
        const items = guides.filter((g) => g.category === cat);
        if (!items.length) continue;
        const sec = document.createElement('section');
        sec.className = 'tour-menu-group';
        const h = document.createElement('div');
        h.className = 'tour-menu-group-label';
        h.textContent = heading;
        sec.append(h);

        for (const guide of items) {
          seqNum++;
          const done = completedSet.has(guide.id);
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = `tour-menu-item${done ? ' is-done' : ''}`;
          btn.dataset.guideId = guide.id;

          const idxBadge = document.createElement('span');
          idxBadge.className = 'tour-menu-index';
          idxBadge.setAttribute('aria-hidden', 'true');
          idxBadge.textContent = done ? '✓' : String(seqNum);

          const title = document.createElement('span');
          title.className = 'tour-menu-item-title';
          title.textContent = guide.question;

          const badge = document.createElement('span');
          badge.className = `tour-menu-badge${done ? ' is-done' : ''}`;
          badge.textContent = done ? '已完成' : `${guide.steps.length} 步`;

          btn.append(idxBadge, title, badge);
          btn.onclick = () => {
            closeMenu();
            void startTour(guide.id);
          };
          sec.append(btn);
        }
        frag.append(sec);
      }
      menuBody.replaceChildren(frag);
      syncTriggerBadge();
    };

    const openMenu = () => {
      menuOpen = true;
      if (!state.menuOpened) {
        state.menuOpened = true;
        saveGuideState(state);
      }
      renderMenu();
    };

    const closeMenu = () => {
      if (!menuOpen) return;
      menuOpen = false;
      renderMenu();
    };

    const positionSpotlight = () => {
      if (!activeTour || !overlayRoot || !popEl || !ringEl) return;
      const step = activeTour.steps[stepIndex];
      if (!step) return;
      const { element, usedFallback } = resolveStepTarget(step);
      syncOverlayHost(element);
      const fallbackNote = byId('tourCoachFallbackNote');
      if (fallbackNote) {
        const showFallback = usedFallback && !step.suppressFallbackNote;
        fallbackNote.hidden = !showFallback;
        fallbackNote.textContent = showFallback
          ? '提示：对应面板需先展开或完成前置点击，当前先为你标出操作入口。'
          : '';
      }

      const vw = typeof window !== 'undefined' ? (window.innerWidth || 1200) : 1200;
      const vh = typeof window !== 'undefined' ? (window.innerHeight || 800) : 800;

      if (element && typeof element.getBoundingClientRect === 'function') {
        const rawRect = element.getBoundingClientRect();
        const pad = 6;
        const rect = {
          top: Math.max(4, rawRect.top - pad),
          left: Math.max(4, rawRect.left - pad),
          right: Math.min(vw - 4, rawRect.right + pad),
          bottom: Math.min(vh - 4, rawRect.bottom + pad),
          width: Math.max(24, Math.min(vw - 8, rawRect.width + pad * 2)),
          height: Math.max(24, Math.min(vh - 8, rawRect.height + pad * 2)),
        };
        ringEl.hidden = false;
        ringEl.style.top = `${Math.round(rect.top)}px`;
        ringEl.style.left = `${Math.round(rect.left)}px`;
        ringEl.style.width = `${Math.round(rect.width)}px`;
        ringEl.style.height = `${Math.round(rect.height)}px`;

        const popRect = popEl.getBoundingClientRect?.() || { width: 358, height: 220 };
        const pos = computePopoverLayout(rect, { width: popRect.width || 358, height: popRect.height || 220 }, { width: vw, height: vh });
        popEl.style.top = `${pos.top}px`;
        popEl.style.left = `${pos.left}px`;
        popEl.dataset.placement = pos.placement;
      } else {
        ringEl.hidden = true;
        const popRect = popEl.getBoundingClientRect?.() || { width: 358, height: 220 };
        const pos = computePopoverLayout(null, { width: popRect.width || 358, height: popRect.height || 220 }, { width: vw, height: vh });
        popEl.style.top = `${pos.top}px`;
        popEl.style.left = `${pos.left}px`;
        popEl.dataset.placement = pos.placement;
      }
    };

    const scheduleReposition = () => {
      if (!activeTour) return;
      if (repositionRaf) return;
      const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 16);
      repositionRaf = raf(() => {
        repositionRaf = null;
        positionSpotlight();
      });
    };

    const bindAdvanceOnClick = (step, expectedSeq) => {
      if (!step?.advanceOnClick || stepIndex >= (activeTour?.steps.length || 0) - 1) return;
      const { element } = resolveStepTarget(step);
      if (!element || typeof element.addEventListener !== 'function') return;
      const handler = () => {
        if (seqInvalid(expectedSeq)) return;
        setTimeout(() => {
          if (seqInvalid(expectedSeq)) return;
          if (stepIndex < activeTour.steps.length - 1) {
            stepIndex++;
            void renderStep();
          }
        }, 40);
      };
      element.addEventListener('click', handler);
      clickTriggerCleanup = () => element.removeEventListener?.('click', handler);
    };

    const seqInvalid = (seq) => seq !== runSeq || !activeTour;

    const renderStep = async () => {
      if (!activeTour || !overlayRoot || !popEl) return;
      clearStepHooks();
      const seq = ++runSeq;
      const step = activeTour.steps[stepIndex];
      if (!step) return;
      try {
        await step.prepare?.(ctx);
      } catch { /* Keep tour resilient even if view hook fails */ }
      if (seqInvalid(seq)) return;
      stepCleanup = typeof step.cleanup === 'function' ? step.cleanup : null;

      overlayRoot.hidden = false;
      const kickerEl = byId('tourCoachKicker');
      const countEl = byId('tourCoachProgress');
      const barEl = byId('tourCoachProgressBar');
      const titleEl = byId('tourCoachTitle');
      const bodyEl = byId('tourCoachBody');
      const tipEl = byId('tourCoachTip');
      const dotsEl = byId('tourCoachDots');
      const prevBtn = byId('btnTourCoachPrev');
      const nextBtn = byId('btnTourCoachNext');
      const skipBtn = byId('btnTourCoachSkip');
      const closeBtn = byId('btnTourCoachClose');

      if (kickerEl) kickerEl.textContent = activeTour.shortTitle;
      if (countEl) countEl.textContent = `${stepIndex + 1} / ${activeTour.steps.length}`;
      if (barEl) {
        const pct = Math.round(((stepIndex + 1) / activeTour.steps.length) * 100);
        barEl.style.width = `${pct}%`;
      }
      if (titleEl) titleEl.textContent = step.title;
      if (bodyEl) bodyEl.textContent = step.body;
      if (tipEl) {
        tipEl.hidden = !step.tip;
        tipEl.textContent = step.tip || '';
      }

      if (dotsEl) {
        dotsEl.replaceChildren(...activeTour.steps.map((s, idx) => {
          const dot = document.createElement('button');
          dot.type = 'button';
          dot.className = `tour-step-dot${idx === stepIndex ? ' is-active' : idx < stepIndex ? ' is-done' : ''}`;
          dot.setAttribute('aria-label', `跳到第 ${idx + 1} 步：${s.title}`);
          dot.onclick = () => {
            if (idx !== stepIndex) {
              stepIndex = idx;
              void renderStep();
            }
          };
          return dot;
        }));
      }

      const isLast = stepIndex >= activeTour.steps.length - 1;
      if (prevBtn) {
        prevBtn.disabled = stepIndex === 0;
        prevBtn.onclick = () => {
          if (stepIndex > 0) {
            stepIndex--;
            void renderStep();
          }
        };
      }
      if (nextBtn) {
        nextBtn.textContent = isLast ? '完成' : '下一步';
        nextBtn.onclick = () => {
          if (!isLast) {
            stepIndex++;
            void renderStep();
          } else {
            finishTour();
          }
        };
      }
      if (skipBtn) skipBtn.onclick = () => stopTour();
      if (closeBtn) closeBtn.onclick = () => stopTour();

      const waitFrame = () => new Promise((resolve) => {
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => resolve());
        else resolve();
      });
      await waitFrame();
      if (seqInvalid(seq)) return;

      const { element } = resolveStepTarget(step);
      if (element && typeof element.scrollIntoView === 'function') {
        try { element.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'auto' }); } catch { /* ignore */ }
      }
      await waitFrame();
      if (seqInvalid(seq)) return;
      positionSpotlight();
      bindAdvanceOnClick(step, seq);
    };

    async function startTour(guideId) {
      const found = guides.find((g) => g.id === guideId);
      if (!found) return false;
      activeTour = found;
      stepIndex = 0;
      await renderStep();
      return true;
    }

    function finishTour() {
      if (activeTour && !state.completedIds.includes(activeTour.id)) {
        state.completedIds.push(activeTour.id);
        saveGuideState(state);
      }
      stopTour();
    }

    function stopTour() {
      runSeq++;
      clearStepHooks();
      activeTour = null;
      if (overlayRoot) {
        overlayRoot.hidden = true;
        if (document.body && overlayRoot.parentNode !== document.body && typeof document.body.appendChild === 'function') {
          document.body.appendChild(overlayRoot);
        }
      }
      if (ringEl) ringEl.hidden = true;
    }

    if (triggerBtn) {
      triggerBtn.onclick = (e) => {
        e?.stopPropagation?.();
        if (menuOpen) closeMenu();
        else openMenu();
      };
    }
    if (menuClose) menuClose.onclick = () => closeMenu();

    document.addEventListener?.('click', (e) => {
      if (!menuOpen || !menuEl) return;
      const target = e.target;
      if (menuEl.contains?.(target) || triggerBtn?.contains?.(target)) return;
      closeMenu();
    });

    document.addEventListener?.('keydown', (e) => {
      if (e.key === 'Escape') {
        if (activeTour) {
          e.preventDefault?.();
          stopTour();
          return;
        }
        if (menuOpen) {
          e.preventDefault?.();
          closeMenu();
          return;
        }
      }
      if (!activeTour) return;
      if (e.key === 'ArrowRight') {
        e.preventDefault?.();
        if (stepIndex < activeTour.steps.length - 1) {
          stepIndex++;
          void renderStep();
        } else {
          finishTour();
        }
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault?.();
        if (stepIndex > 0) {
          stepIndex--;
          void renderStep();
        }
      }
    });

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('resize', scheduleReposition);
      window.addEventListener('scroll', scheduleReposition, true);
    }

    syncTriggerBadge();
    return {
      startTour,
      stopTour,
      openMenu,
      closeMenu,
      getState: () => ({ ...state, activeTourId: activeTour?.id || null, stepIndex }),
    };
  }

  return {
    STORAGE_KEY,
    buildGuideCatalog,
    resolveStepTarget,
    computePopoverLayout,
    init,
  };
});
