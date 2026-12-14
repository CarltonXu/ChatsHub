'use strict';

const STATUS_LABELS = {
  pending: '待确认',
  progressing: '跟进中',
  approved: '已写入本地应用',
  auto_executed: '已自动直写',
  auto_resolved: '已完结',
  dismissed: '已忽略',
};

const KIND_LABELS = {
  open_loop: '未闭环承诺',
  conflict_alert: '跨源冲突预警',
  calendar_event: '日程事件',
  reminder_todo: '待办跟进',
  meeting_briefing: '会前准备',
  note_digest: '资料沉淀',
};

function formatTime(value) {
  if (!value) return '';
  const dt = typeof value === 'number' ? new Date(value * 1000) : new Date(String(value));
  if (!Number.isFinite(dt.valueOf())) return '';
  return dt.toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
}

function escapeCsvCell(value) {
  const str = String(value ?? '').replace(/\r?\n/g, ' ');
  return /[",\n\r]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

function uniqueSourceNames(proposal) {
  const names = [];
  const seen = new Set();
  for (const ev of proposal?.evidence || []) {
    const plat = ev.provider === 'wechat' ? '微信' : ev.provider === 'whatsapp' ? 'WhatsApp' : '平台';
    const label = ev.chatName ? `${plat}·${ev.chatName}` : plat;
    if (!seen.has(label)) { seen.add(label); names.push(label); }
  }
  return names;
}

function summarizeEvidence(proposal, limit = 10) {
  return (proposal?.evidence || []).slice(-limit).map((ev) => {
    const who = ev.fromMe ? '我' : (ev.sender || '成员');
    const when = formatTime(ev.timestamp);
    return `[${ev.chatName || '会话'}] ${who}${when ? ` (${when})` : ''}：${String(ev.text || '').trim()}`;
  });
}

/**
 * Format workbench proposals into Markdown, Excel-ready UTF-8 CSV, or structured JSON.
 */
function formatWorkbenchExport(proposals = [], { format = 'md', includeEvidence = true, scopeLabel = '智能工作台导出' } = {}) {
  const rows = Array.isArray(proposals) ? proposals : [];
  const exportedAt = new Date();
  const safeFormat = ['md', 'csv', 'json'].includes(format) ? format : 'md';

  if (safeFormat === 'json') {
    const payload = {
      title: scopeLabel,
      exportedAt: exportedAt.toISOString(),
      total: rows.length,
      includeEvidence: !!includeEvidence,
      items: rows.map((p) => ({
        id: p.id,
        displayId: p.displayId || p.id,
        kind: p.kind,
        kindLabel: KIND_LABELS[p.kind] || p.kind,
        status: p.status,
        statusLabel: STATUS_LABELS[p.status] || p.status,
        title: p.title,
        scheduledOrDueAt: p.payload?.startIso || p.payload?.dueIso || null,
        summary: p.summary || '',
        dynamicSummary: p.payload?.dynamicSummary || '',
        analysisReason: p.payload?.analysisReason || '',
        resolutionNote: p.payload?.resolutionNote || '',
        closureReason: p.payload?.tracking?.closureReason || '',
        awaitingParty: p.payload?.tracking?.awaitingParty || '',
        sources: uniqueSourceNames(p),
        createdAt: p.createdAt ? new Date(p.createdAt).toISOString() : null,
        updatedAt: p.updatedAt ? new Date(p.updatedAt).toISOString() : null,
        ...(includeEvidence ? { evidence: summarizeEvidence(p, 24) } : {}),
      })),
    };
    return JSON.stringify(payload, null, 2);
  }

  if (safeFormat === 'csv') {
    const headers = ['ID', '状态', '类型', '标题', '计划或截止时间', '来源会话', 'AI结论或进展', '原话条数', '更新时间'];
    if (includeEvidence) headers.push('关联原话摘要');
    const lines = [headers.map(escapeCsvCell).join(',')];
    for (const p of rows) {
      const when = formatTime(p.payload?.startIso || p.payload?.dueIso);
      const conclusion = [p.summary, p.payload?.resolutionNote].filter(Boolean).join(' | ');
      const cols = [
        p.displayId || p.id,
        STATUS_LABELS[p.status] || p.status,
        KIND_LABELS[p.kind] || p.kind,
        p.title || '',
        when,
        uniqueSourceNames(p).join(' / '),
        conclusion,
        String((p.evidence || []).length),
        p.updatedAt ? new Date(p.updatedAt).toLocaleString('zh-CN', { hour12: false }) : '',
      ];
      if (includeEvidence) cols.push(summarizeEvidence(p, 8).join(' ; '));
      lines.push(cols.map(escapeCsvCell).join(','));
    }
    return `\uFEFF${lines.join('\r\n')}\r\n`;
  }

  // Markdown
  const groups = [
    { key: 'active', label: '跟进中与已同步', match: (p) => ['progressing', 'approved', 'auto_executed'].includes(p.status) },
    { key: 'pending', label: '待确认', match: (p) => p.status === 'pending' },
    { key: 'done', label: '已完结与忽略', match: (p) => ['auto_resolved', 'dismissed'].includes(p.status) },
  ];
  const out = [
    `# ${scopeLabel}`,
    '',
    `> 导出时间：${exportedAt.toLocaleString('zh-CN', { hour12: false })} · 共 ${rows.length} 项`,
    '',
  ];
  if (!rows.length) {
    out.push('_当前范围内暂无待办或事件记录。_', '');
    return out.join('\n');
  }
  for (const group of groups) {
    const list = rows.filter(group.match);
    if (!list.length) continue;
    out.push(`## ${group.label}（${list.length}）`, '');
    for (const p of list) {
      const kind = KIND_LABELS[p.kind] || p.kind;
      const status = STATUS_LABELS[p.status] || p.status;
      const when = formatTime(p.payload?.startIso || p.payload?.dueIso);
      const sources = uniqueSourceNames(p);
      out.push(`### [${kind}] ${p.title || '未命名事件'}`, '');
      out.push(`- **状态**：${status}${when ? ` · **计划/截止时间**：${when}` : ''}${sources.length ? ` · **来源**：${sources.join('、')}` : ''}`);
      if (p.summary) out.push(`- **摘要与建议**：${p.summary.replace(/\r?\n/g, ' ')}`);
      if (p.payload?.dynamicSummary && p.payload.dynamicSummary !== p.summary) out.push(`- **最新汇总**：${p.payload.dynamicSummary.replace(/\r?\n/g, ' ')}`);
      if (p.payload?.resolutionNote) out.push(`- **最新进展**：${p.payload.resolutionNote.replace(/\r?\n/g, ' ')}`);
      if (p.status === 'auto_resolved' && p.payload?.tracking?.closureReason) out.push(`- **完结依据**：${p.payload.tracking.closureReason.replace(/\r?\n/g, ' ')}`);
      if (includeEvidence) {
        const lines = summarizeEvidence(p, 10);
        if (lines.length) {
          out.push('- **关联时间线**：');
          for (const line of lines) out.push(`  - ${line}`);
        }
      }
      out.push('');
    }
  }
  return out.join('\n');
}

module.exports = { formatWorkbenchExport };
