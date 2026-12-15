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
        id: 'sources',
        category: 'setup',
        categoryLabel: '初始化配置',
        shortTitle: '数据源配置',
        question: '如何配置微信与 WhatsApp 数据源？',
        benefit: '安全只读连接本机聊天库，是浏览、搜索、归档与 AI 分析的基础。',
        steps: [
          {
            title: '打开「设置 → 数据源」并查看接入方式',
            why: 'ChatsHub 不走云端同步，所有聊天记录都直接从你本机只读加载。',
            body: '在这里可以看到已添加的账号，并随时添加微信或 WhatsApp 连接（两者可同时使用、互不影响）。',
            goal: '了解两个数据源的统一管理入口，随时可查看状态或断开重连。',
            target: '#sourceCatalog',
            fallbackTarget: '#sourceOverview',
            prepare: (ctx) => ctx.openSettings('sources', { resetSourceFlow: true }),
          },
          {
            title: '配置微信：自动取钥并连接本机数据库',
            why: '微信聊天与图片缓存都在本机加密存放，需要先完成目录识别与密钥验证。',
            body: isMac
              ? '点击「微信」卡片或上方「分步配置向导」，先做环境检查并按提示确认磁盘读取授权，再点「自动获取密钥并连接」，程序会自动识别数据库与图片解密密钥。'
              : '点击「微信」卡片或上方「分步配置向导」，检查微信数据目录后按引导完成一次微信登录触发自动取钥，即可同时解密文字与高清图片。',
            goal: '连接成功后，可直接在会话页查看微信文字、语音、文件与原图。',
            target: '#setupWx',
            fallbackTarget: '#addedWx',
            prepare: (ctx) => ctx.openSettings('sources', { resetSourceFlow: true }),
          },
          {
            title: '配置 WhatsApp：扫码或读取桌面端',
            why: '方便跨平台团队或外贸沟通用户在同一界面同步处理 WhatsApp 消息。',
            body: isMac
              ? '点击「WhatsApp」可选 Web 扫码实时监听，或直接读取本机 WhatsApp Desktop 数据库；扫码仅在独立窗口进行，登录后可切入后台静默同步。'
              : '点击「WhatsApp」进入设置，使用独立浏览器窗口扫码登录 WhatsApp Web，登录后即可自动同步近期会话并在后台持续更新。',
            goal: '完成后即可在统一「会话」列表里同时查阅微信与 WhatsApp 全部沟通。',
            target: '#setupWa',
            fallbackTarget: '#addedWa',
            prepare: (ctx) => ctx.openSettings('sources', { resetSourceFlow: true }),
          },
        ],
      },
      {
        id: 'models',
        category: 'setup',
        categoryLabel: '初始化配置',
        shortTitle: '大模型与容灾',
        question: '如何配置大模型与容灾备用模型？',
        benefit: '解锁工作台待办识别、会话中英互译、多轮摘要与机器人智能问答。',
        steps: [
          {
            title: '新增大模型连接',
            why: 'ChatsHub 的摘要、互译与智能工作台均需调用你自主配置的模型，凭据仅存于系统钥匙串。',
            body: '在「设置 → AI 能力」点击「新增连接」，支持 OpenAI 官方、HTTP/HTTPS 兼容中转平台、本机 Ollama 以及本机 Agent CLI（Codex / Claude / Gemini）。',
            goal: '把你手头可用的云端或本地算力接入 ChatsHub 模型池。',
            target: '#btnNewSummaryModel',
            fallbackTarget: '[data-settings-panel="models"]',
            prepare: (ctx) => ctx.openSettings('models'),
          },
          {
            title: '测试连接并保存可用状态',
            why: '只有真正连通且返回合法结构的模型，才适合执行长对话摘要和批量互译。',
            body: '在下方模型连接池中填写 Base URL、API Key 与模型 ID 后，点击「测试并保存」（也可对已有模型点击重新测试），状态显示「已通过」即可使用。',
            goal: '确保后续调用不报错、不丢失原文依据，并解锁设为默认与备用资格。',
            target: '#modelConnectionsTitle',
            fallbackTarget: '#summaryModelList',
            prepare: (ctx) => ctx.openSettings('models'),
          },
          {
            title: '设置主力模型与容灾备用链路',
            why: '单个 API 平台偶尔会遇限流（429）、超时或维护波动，只配一个模型容易中断工作台分析。',
            body: '在此指定「主力模型」与「容灾备用」，并勾选自动切备保护；主模型异常时会自动无缝切换给备用模型接管，并在任务流里提醒已触发容灾。',
            goal: '达成高可用连续推理，关键会议前摘要和后台待办监控不因单点故障而停摆。',
            target: '#aiTopologyCard',
            fallbackTarget: '[data-settings-panel="models"]',
            prepare: (ctx) => ctx.openSettings('models'),
          },
          {
            title: '按场景分配最合适的算力',
            why: '后台高频过滤需要响应快、成本低；长群聊深度摘要则需要上下文更强的大模型。',
            body: '在「按场景能力分配」中，可分别为智能工作台、会话深度摘要与文件分析挑选不同模型（不设置则自动使用默认主力模型）。',
            goal: '兼顾速度、准确率与 Token 成本，各模块各司其职。',
            target: '#storageAIConfigTitle',
            fallbackTarget: '#storageAiForm',
            prepare: (ctx) => ctx.openSettings('models'),
          },
        ],
      },
      {
        id: 'backup',
        category: 'setup',
        categoryLabel: '初始化配置',
        shortTitle: '自动归档计划',
        question: '如何创建定时自动归档计划？',
        benefit: '持续增量备份重要群聊和附件原件，退出软件也能离线浏览器查看。',
        steps: [
          {
            title: '新建一条定时自动归档计划',
            why: '聊天软件清理缓存或换机时最容易丢图、丢文件，提前建好离线档案是最稳妥的保险。',
            body: '在「设置 → 自动归档」点击「新建归档计划」，选择需要长期留存的微信或 WhatsApp 会话、消息类型（含图片/视频/语音/文档）及同步频率。',
            goal: '后续按设定周期自动增量抓取新消息与附件，无需人工反复手动导出。',
            target: '#btnNewBackup',
            fallbackTarget: '[data-settings-panel="backup"]',
            prepare: (ctx) => ctx.openSettings('backup'),
          },
          {
            title: '管理归档计划与一键打开离线档案',
            why: '需要核对备份覆盖时间范围、补齐缺失附件或分享档案目录时可随时来这里操作。',
            body: '创建后的计划会显示在下方列表；支持一键「打开离线档案」直接在浏览器中通过群聊模糊搜索、查看原图视频与收听语音。',
            goal: '达成脱离 ChatsHub 或断网状态下也能永久检索与还原重要沟通。',
            target: '#backupPlans',
            fallbackTarget: '.backup-toolbar',
            prepare: (ctx) => ctx.openSettings('backup'),
          },
          {
            title: '在任务中心追踪每轮归档明细',
            why: '批量备份多个群时，需要看清新增条数、附件写入量及是否有个别跳过项。',
            body: '点击「查看归档任务」即可切到「任务 → 自动归档」查看实时进度条、每个会话的扫描与缺失明细，并对未完成项一键重试。',
            goal: '让每一次备份过程都透明可控、随时可查可恢复。',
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
        shortTitle: '微信机器人接入',
        question: '如何接入并连接微信机器人？',
        benefit: '通过手机微信发文字或语音，远程查工作台待办、建日程、设订阅和收推送。',
        steps: [
          {
            title: '打开「接入 → 微信机器人」并扫码登录',
            why: '不想一直守在电脑前时，微信机器人是你与本机 ChatsHub 交互的随身安全通道。',
            body: '点击「扫码登录微信机器人」，使用手机微信扫一扫并点击确认，进度条流转至绿色对钩「就绪可用」即完成连接（默认已开启基础查询与回复）。',
            goal: '把手机微信变成 ChatsHub 的随身遥控器，在手机端就能随时查待办、建提醒。',
            target: '#wechatBotConnect',
            fallbackTarget: '#wechatBotCard',
            prepare: (ctx) => ctx.openApiTab('bot'),
          },
          {
            title: '检查对话所需的 AI 能力状态',
            why: '查询今天待办/日程或订阅无需 AI 即可秒回；但如果要“跨群总结主题要点”则需要对话模型。',
            body: '留意右侧「AI 能力状态」提示条：若提示尚未配置可用模型，点击按钮即可直达模型设置页测试并保存。',
            goal: '同时解锁基础快捷指令和复杂的自然语言多群概括能力。',
            target: '#wechatBotAiBanner',
            fallbackTarget: '.bot-capability-card',
            prepare: (ctx) => ctx.openApiTab('bot'),
          },
          {
            title: '直接向机器人发语音或指令体验',
            why: '所有日程、待办和订阅都归属 ChatsHub 本机平台统一管理，安全且跨设备可查。',
            body: '连接后可对机器人发消息或说语音：「今天有什么日程？」「我的待办」「订阅 合同」「今日简报」；收发与处理过程都会记录在左侧面板。',
            goal: '实现在外部沟通时随时语音控管工作台待办与精准订阅告警。',
            target: '#wechatBotCapGroups',
            fallbackTarget: '.bot-capability-card',
            prepare: (ctx) => ctx.openApiTab('bot'),
          },
        ],
      },
      {
        id: 'agentApi',
        category: 'setup',
        categoryLabel: '初始化配置',
        shortTitle: 'Agent / MCP 接入',
        question: '如何让 Agent / MCP 接入 ChatsHub？',
        benefit: '授权 Codex、Claude、Gemini 或 OpenClaw 安全只读检索你的本机聊天上下文。',
        steps: [
          {
            title: '第 1 步：先明确开放数据源的 API 读取权限',
            why: '出于隐私保护，ChatsHub 默认锁闭外部读取接口；必须由你亲自授权哪个账号可被访问。',
            body: '在「设置 → API 与权限」中，为你希望让 Agent 查阅的微信或 WhatsApp 来源点击「开放 API」（需要连接就绪后操作，撤回随时生效）。',
            goal: '建立最小权限边界，确保外部 Agent 只能读你允许的数据源。',
            target: '#apiPermissionSettingsTitle',
            fallbackTarget: '[data-settings-panel="api"]',
            prepare: (ctx) => ctx.openSettings('api'),
          },
          {
            title: '第 2 步：确认本机网络监听范围',
            why: '本机使用只需回环地址 127.0.0.1；如果 Agent 运行在另一台内网设备或虚拟机中才需选内网网卡。',
            body: '在「网络监听」确认地址与端口（默认 127.0.0.1:6132），所有接口均受本地自动生成的 Token 保护。',
            goal: '既满足跨环境 Agent 调通，又保障不会暴露在不可信网络。',
            target: '.api-host-card',
            fallbackTarget: '[data-settings-panel="api"]',
            prepare: (ctx) => ctx.openSettings('api'),
          },
          {
            title: '第 3 步：进入「接入中心」复制配置或 Token',
            why: '不同 Agent（Codex / Claude Code / Gemini / OpenClaw）所需的配置片段与 Skill 指令不同。',
            body: '在「接入 → Reader / API」中按左侧 1-2-3 步选择你的目标 Agent，一键复制本机只读 Token 与推荐配置，粘贴到对应工具即可开始只读检索会话。',
            goal: '让你的编程或办公 Agent 拥有真实群聊记忆，回答问题不再缺上下文。',
            target: '#guideStep1',
            fallbackTarget: '#accessReader .agent-guide-card',
            prepare: (ctx) => ctx.openApiTab('reader'),
          },
        ],
      },
      {
        id: 'storage',
        category: 'feature',
        categoryLabel: '高频功能使用',
        shortTitle: '空间清理与盘点',
        question: '如何使用「空间」清理缓存与盘点大文件？',
        benefit: '安全找出微信重复图、大视频和旧文档，避免盲删聊天目录误丢重要文件。',
        steps: [
          {
            title: '盘点微信本机缓存占用',
            why: '微信多年累积的图片视频常占满硬盘，但直接去文件夹删文件完全分不清哪份是重要合同。',
            body: '打开「空间」页面，确保已连接微信后点击「开始扫描」（若已有历史扫描记录会直接读取索引，不会重复耗时扫描）。',
            goal: '生成可视化文件体积分布与来源群聊映射，全程纯本机只读分析。',
            target: '#storageScanPrimary',
            fallbackTarget: '#storageTitle',
            prepare: (ctx) => ctx.openPage('storage'),
          },
          {
            title: '切换「空间透镜 / AI 建议 / 找相似」筛选',
            why: '光按大小排序还不够，结合聊天上下文和副本识别才能判断哪些可以放心删。',
            body: '使用左侧导航切换不同分析维度：找出超大旧文件、相似图片组或按自然语言筛选特定文件；点击任意文件可预览详情并溯源至原微信消息。',
            goal: '精确锁定可清理目标，避免误删重要客户资料或历史单据。',
            target: '#page-storage .app-side',
            fallbackTarget: '#page-storage .app-shell',
            prepare: (ctx) => ctx.openPage('storage'),
          },
          {
            title: '标记保留或加入清理篮安全处理',
            why: '误删文件往往不可逆，先标保留、再集中复核是更安心的清理流程。',
            body: isMac
              ? '重要文件点「标记保留」锁定保护；需要清理的冗余副本可先加入右下角「清理篮」，核对无误后再统一移入废纸篓。'
              : 'Windows 端支持扫描盘点、本地快速预览和「标记保留」，帮你精准筛选并定位到文件夹中按需整理（暂不直接移动微信源文件）。',
            goal: '在不影响微信正常运行的前提下，安全释放宝贵磁盘空间。',
            target: '#storageWorkbench',
            fallbackTarget: '#page-storage .app-main',
            prepare: (ctx) => ctx.openPage('storage'),
          },
        ],
      },
      {
        id: 'chats',
        category: 'feature',
        categoryLabel: '高频功能使用',
        shortTitle: '会话核心操作',
        question: '如何在「会话」中搜索、中英互译与导出消息？',
        benefit: '在一个界面秒搜跨平台历史、即时中英双语对照，并批量导出与 AI 摘要。',
        steps: [
          {
            title: '切换平台与全库跨会话搜索（⌘K）',
            why: '原客户端搜跨群记录往往卡顿或找不到上下文，这里提供统一的高速只读检索。',
            body: '点击来源按钮可随时切换 WhatsApp / 微信列表；点击右上角「搜索（⌘K）」可在所有已连接会话中按关键词、发送者与日期跨群查找。',
            goal: '几秒内定位到几个月前任意客户群聊的一句话或某个文件。',
            target: '#btnUnifiedSearch',
            fallbackTarget: '#page-chats .inbox-source-row',
            prepare: (ctx) => ctx.openPage('chats'),
          },
          {
            title: '使用会话顶栏：日期定位、摘要与导出',
            why: '打开具体群聊后，经常需要快速回到某一天、总结这周讨论或整段导出留档。',
            body: '选定任意左侧会话后，消息区顶部工具栏会解锁「日期」跳转、「搜索（⌘F）」、「摘要」（生成带原文引用的 AI 总结）和「导出」（支持 HTML/MD/CSV/JSON+附件）。',
            goal: '一站式完成追溯、总结与归档，全部耗时操作均可在「任务」页持久回看。',
            target: '#threadTools',
            fallbackTarget: '#wxThreadTools',
            altFallbackTarget: '#page-chats .thread-header',
            prepare: (ctx) => ctx.openPage('chats'),
          },
          {
            title: '右键消息气泡：中英互译与多选批量操作',
            why: '跨境沟通、技术群中英文混杂或只想挑某几条需求发言发给 AI 时最方便。',
            body: '在任意聊天消息上**鼠标右键**：可直接「中英互译此条」或「互译当前已加载消息」（气泡内直接展示流光加载与双语对照）；也可点「多选消息…」批量互译、总结或导出精选。',
            goal: '无需切出软件复制粘贴，直接在聊天上下文中完成双语阅读与精选处理。',
            target: '#messageStack',
            fallbackTarget: '#wxMessageStack',
            altFallbackTarget: '#page-chats .thread-pane',
            prepare: (ctx) => ctx.openPage('chats'),
          },
        ],
      },
      {
        id: 'assistant',
        category: 'feature',
        categoryLabel: '高频功能使用',
        shortTitle: '智能工作台操作',
        question: '如何使用「智能」工作台追踪待办与看上下文？',
        benefit: '把分散在群聊里的承诺和需求自动聚合成待办流，持续跟进并智能闭环。',
        steps: [
          {
            title: '查看后台实时监控轨迹与自定义范围',
            why: '让你清楚知道后台正在监听哪些群、为什么某条闲聊被跳过或某条待办何时被提取。',
            body: '点击顶部「后台实时监控中 · 运行影子」可展开 6 阶段诊断流水线；点右上角「⚙ 联动与范围」可自定义提示词规则、排除无关群及授权日历/提醒事项自动同步。',
            goal: '让 AI 按你的个人工作重点静音跑在后台，不再被无关群聊淹没。',
            target: '#assistantLiveBadge',
            fallbackTarget: '#btnOpenIntegrations',
            prepare: (ctx) => ctx.openPage('assistant'),
          },
          {
            title: '在「待办与事件流」筛选、建卡与发简报',
            why: '每天早晚快速梳理待拍板事件和正在跟进中的承诺，做到事事有回音。',
            body: '左侧支持按「待确认 / 跟进中 / 已完结」、日期、来源搜索筛选；右上角支持手动「+ 新建」、生成「每日简报」与一键「导出台账」。',
            goal: '集中掌控全平台真实工作待办，一键汇总成清晰可分享的日报或台账。',
            target: '.assistant-proposals-pane',
            fallbackTarget: '#page-assistant .assistant-master-detail',
            prepare: (ctx) => ctx.openPage('assistant'),
          },
          {
            title: '抽屉秒核上下文 + 人工补充驱动闭环',
            why: '光看几行摘要有时不够放心，需要随时核对前后几句到底是谁说了什么。',
            body: '在右侧「关联时间线」点击任意消息，会从右侧滑出原生聊天样式的上下文抽屉展示前后对话（支持跳回原会话）；底部「更新事件」还能记录你的人工补充并自动重刷状态或完结待办。',
            goal: '达成“信息不遗漏、上下文秒核对、闭环自动完结”的高效工作流。',
            target: '.assistant-inspector-pane',
            fallbackTarget: '#page-assistant .assistant-master-detail',
            prepare: (ctx) => ctx.openPage('assistant'),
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
    const pw = Math.min(popSize?.width || 376, vw - pad * 2);
    const ph = Math.min(popSize?.height || 260, vh - pad * 2);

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
    // Target spans most of the viewport: dock cleanly inside bottom-right without covering top header.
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

    const byId = (id) => document.getElementById(id);
    const triggerBtn = byId('btnGuideMenu');
    const triggerDot = byId('guideMenuDot');
    const menuEl = byId('tourGuideMenu');
    const menuBody = byId('tourGuideMenuBody');
    const menuProgress = byId('tourGuideMenuProgress');
    const menuClose = byId('btnTourGuideMenuClose');
    const overlayRoot = byId('tourSpotlightRoot');
    const ringEl = byId('tourSpotlightRing');
    const popEl = byId('tourCoachmark');

    const ctx = {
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
      openApiTab(tab) {
        if (typeof switchPage === 'function') switchPage('api', { accessTab: tab });
        else {
          ctx.openPage('api');
          byId(tab === 'bot' ? 'accessTabBot' : 'accessTabReader')?.click?.();
        }
      },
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
        menuProgress.textContent = `已掌握 ${completedSet.size} / ${guides.length} 项`;
      }
      const frag = document.createDocumentFragment();
      const groups = [
        ['setup', '初始化必看 · 一步步完成配置'],
        ['feature', '高频使用 · 发挥全部核心能力'],
      ];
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
          const done = completedSet.has(guide.id);
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = `tour-menu-item${done ? ' is-done' : ''}`;
          btn.dataset.guideId = guide.id;

          const top = document.createElement('div');
          top.className = 'tour-menu-item-top';
          const q = document.createElement('strong');
          q.textContent = guide.question;
          const badge = document.createElement('span');
          badge.className = `tour-menu-badge${done ? ' is-done' : ''}`;
          badge.textContent = done ? '✓ 已完成' : `${guide.steps.length} 步`;
          top.append(q, badge);

          const desc = document.createElement('p');
          desc.className = 'tour-menu-item-desc';
          desc.textContent = guide.benefit;

          btn.append(top, desc);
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
      const fallbackNote = byId('tourCoachFallbackNote');
      if (fallbackNote) {
        fallbackNote.hidden = !usedFallback;
        fallbackNote.textContent = usedFallback
          ? '提示：目标操作区当前尚未展开或需要先连接账号，已为你定位到对应入口卡片。'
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

        const popRect = popEl.getBoundingClientRect?.() || { width: 376, height: 280 };
        const pos = computePopoverLayout(rect, { width: popRect.width || 376, height: popRect.height || 280 }, { width: vw, height: vh });
        popEl.style.top = `${pos.top}px`;
        popEl.style.left = `${pos.left}px`;
        popEl.dataset.placement = pos.placement;
      } else {
        ringEl.hidden = true;
        const popRect = popEl.getBoundingClientRect?.() || { width: 376, height: 280 };
        const pos = computePopoverLayout(null, { width: popRect.width || 376, height: popRect.height || 280 }, { width: vw, height: vh });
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

    const renderStep = async () => {
      if (!activeTour || !overlayRoot || !popEl) return;
      const seq = ++runSeq;
      const step = activeTour.steps[stepIndex];
      if (!step) return;
      try {
        await step.prepare?.(ctx);
      } catch { /* Keep tour resilient even if view hook fails */ }
      if (seq !== runSeq || !activeTour) return;

      overlayRoot.hidden = false;
      const kickerEl = byId('tourCoachKicker');
      const countEl = byId('tourCoachProgress');
      const titleEl = byId('tourCoachTitle');
      const whyEl = byId('tourCoachWhy');
      const bodyEl = byId('tourCoachBody');
      const goalEl = byId('tourCoachGoal');
      const dotsEl = byId('tourCoachDots');
      const prevBtn = byId('btnTourCoachPrev');
      const nextBtn = byId('btnTourCoachNext');
      const skipBtn = byId('btnTourCoachSkip');
      const closeBtn = byId('btnTourCoachClose');

      if (kickerEl) kickerEl.textContent = `${activeTour.categoryLabel} · ${activeTour.shortTitle}`;
      if (countEl) countEl.textContent = `第 ${stepIndex + 1} / ${activeTour.steps.length} 步`;
      if (titleEl) titleEl.textContent = step.title;
      if (whyEl) whyEl.textContent = step.why || activeTour.benefit;
      if (bodyEl) bodyEl.textContent = step.body;
      if (goalEl) goalEl.textContent = step.goal || '';

      if (dotsEl) {
        dotsEl.replaceChildren(...activeTour.steps.map((_, idx) => {
          const dot = document.createElement('span');
          dot.className = `tour-step-dot${idx === stepIndex ? ' is-active' : idx < stepIndex ? ' is-done' : ''}`;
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
        nextBtn.textContent = isLast ? '完成引导' : '下一步';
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
      if (seq !== runSeq || !activeTour) return;

      const { element } = resolveStepTarget(step);
      if (element && typeof element.scrollIntoView === 'function') {
        try { element.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'auto' }); } catch { /* ignore */ }
      }
      await waitFrame();
      if (seq !== runSeq || !activeTour) return;
      positionSpotlight();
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
      activeTour = null;
      if (overlayRoot) overlayRoot.hidden = true;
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
