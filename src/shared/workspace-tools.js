'use strict';

function filters(input = {}) {
  const str = (x) => typeof x === 'string' ? x.trim().replace(/\0/g, '').slice(0, 200) : '';
  const date = (v) => Number.isSafeInteger(v) && v >= 0 && v <= 253402300800 ? v : 0;
  return { q: str(input?.q), sender: str(input?.sender), from: date(input?.from), until: date(input?.until),
    kind: ['group', 'personal'].includes(input?.kind) ? input.kind : 'all',
    type: ['chat', 'image', 'video', 'audio', 'ptt', 'document', 'sticker', 'media'].includes(input?.type) ? input.type : 'all' };
}

function formatExport(input) {
  const format = input?.format;
  if (!['md', 'json', 'csv'].includes(format) || !Array.isArray(input.messages) || input.messages.length > 20000) throw new Error('invalid_export');
  const f = filters(input);
  const label = String(input.title || '会话').slice(0, 200);
  const origin = input.source === 'wechat' ? '微信本机' : input.source === 'desktop' ? 'WhatsApp Desktop' : 'WhatsApp Web';
  const rows = input.messages.filter((m) => m && (!f.from || m.timestamp >= f.from) && (!f.until || m.timestamp < f.until)).map((m) => ({
    time: typeof m.time === 'string' ? m.time.slice(0, 40) : '', sender: m.fromMe ? '我' : String(m.senderName || '未知成员').slice(0, 200),
    type: String(m.type || 'chat').slice(0, 30), text: typeof m.body === 'string' ? m.body : '',
  }));
  if (!rows.length) throw new Error('empty_export');
  const csv = (v) => `"${(/^[\s\uFEFF]*[=+\-@]|^[\t\r\n]/.test(v) ? "'" + v : v).replaceAll('"', '""')}"`;
  const cell = (v) => v.replace(/[\\|<>]/g, '\\$&').replace(/\r?\n/g, ' ');
  const content = format === 'json' ? JSON.stringify({ title: label, source: origin, scope: 'loaded_messages', messages: rows }, null, 2)
    : format === 'csv' ? '\uFEFF时间,发送者,类型,消息\r\n' + rows.map((r) => Object.values(r).map(csv).join(',')).join('\r\n')
      : `# ${cell(label)}\n\n来源：${origin}；仅导出已加载记录。\n\n| 时间 | 发送者 | 类型 | 消息 |\n| --- | --- | --- | --- |\n${rows.map((r) => `| ${Object.values(r).map(cell).join(' | ')} |`).join('\n')}\n`;
  return { format, content, count: rows.length };
}

function archiveFileStem(value) {
  return (typeof value === 'string' ? value.slice(0,120) : '').replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g,' ')
    .trim().replace(/^[. ]+|[. ]+$/g,'') || 'ChatsHub-会话档案';
}

module.exports = { filters, formatExport, archiveFileStem };
