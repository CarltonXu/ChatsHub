'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');

function decodeMimeWord(raw) {
  return String(raw || '').replace(/=\?([^?]+)\?([BQ])\?([^?]*)\?=/gi, (full, charset, enc, data) => {
    try {
      const buf = enc.toUpperCase() === 'B'
        ? Buffer.from(data, 'base64')
        : Buffer.from(data.replace(/_/g, ' ').replace(/=([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))), 'binary');
      return new TextDecoder(charset.trim().toLowerCase(), { fatal: false }).decode(buf);
    } catch {
      return full;
    }
  });
}

function decodeBodyTransfer(rawBody, encoding = '', charset = 'utf-8') {
  const enc = String(encoding || '').trim().toLowerCase();
  let buf;
  if (enc === 'base64') {
    buf = Buffer.from(String(rawBody || '').replace(/\s+/g, ''), 'base64');
  } else if (enc === 'quoted-printable') {
    const unfolded = String(rawBody || '').replace(/=\r?\n/g, '');
    const bytes = [];
    for (let i = 0; i < unfolded.length; i++) {
      if (unfolded[i] === '=' && /^[0-9a-fA-F]{2}$/.test(unfolded.slice(i + 1, i + 3))) {
        bytes.push(parseInt(unfolded.slice(i + 1, i + 3), 16));
        i += 2;
      } else {
        const b = Buffer.from(unfolded[i], 'utf8');
        for (const byte of b) bytes.push(byte);
      }
    }
    buf = Buffer.from(bytes);
  } else {
    buf = Buffer.from(String(rawBody || ''), 'utf8');
  }
  try {
    return new TextDecoder(String(charset || 'utf-8').trim().toLowerCase(), { fatal: false }).decode(buf);
  } catch {
    return buf.toString('utf8');
  }
}

function stripHtmlTags(html) {
  return String(html || '')
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function parseHeadersBlock(headerText) {
  const unfolded = String(headerText || '').replace(/\r?\n[ \t]+/g, ' ');
  const headers = {};
  for (const line of unfolded.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = decodeMimeWord(line.slice(idx + 1).trim());
    headers[key] = val;
  }
  return headers;
}

function extractBodyAndAttachments(headers, bodyRaw) {
  const ct = String(headers['content-type'] || 'text/plain');
  const cte = headers['content-transfer-encoding'] || '';
  const charsetMatch = ct.match(/charset=["']?([^"';\s]+)/i);
  const boundaryMatch = ct.match(/boundary=["']?([^"';\s]+)/i);
  if (boundaryMatch && /^multipart\//i.test(ct)) {
    const boundary = boundaryMatch[1];
    const parts = String(bodyRaw || '').split(new RegExp(`--${boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:--)?\\s*`));
    let plain = '';
    let htmlFallback = '';
    const attachments = [];
    for (const part of parts.slice(1)) {
      const splitIdx = part.search(/\r?\n\r?\n/);
      if (splitIdx < 0) continue;
      const sepLen = part[splitIdx] === '\r' ? 4 : 2;
      const pHeaders = parseHeadersBlock(part.slice(0, splitIdx));
      const pBody = part.slice(splitIdx + sepLen);
      const disp = String(pHeaders['content-disposition'] || '');
      const fnMatch = disp.match(/filename\*?=(?:UTF-8''|["']?)([^"';\r\n]+)/i) || String(pHeaders['content-type'] || '').match(/name=["']?([^"';\r\n]+)/i);
      if (/attachment/i.test(disp) || fnMatch) {
        if (fnMatch?.[1]) attachments.push(decodeMimeWord(fnMatch[1].replace(/["']/g, '').trim()));
        continue;
      }
      const sub = extractBodyAndAttachments(pHeaders, pBody);
      if (sub.text && !plain) plain = sub.text;
      if (sub.htmlText && !htmlFallback) htmlFallback = sub.htmlText;
      attachments.push(...sub.attachments);
    }
    return { text: plain || htmlFallback, htmlText: htmlFallback, attachments: [...new Set(attachments)] };
  }
  const decoded = decodeBodyTransfer(bodyRaw, cte, charsetMatch?.[1] || 'utf-8');
  if (/text\/html/i.test(ct)) {
    const cleaned = stripHtmlTags(decoded);
    return { text: '', htmlText: cleaned, attachments: [] };
  }
  if (/text\//i.test(ct) || !ct.includes('/')) {
    return { text: decoded.trim(), htmlText: '', attachments: [] };
  }
  return { text: '', htmlText: '', attachments: [] };
}

function normalizeSubjectThread(subject) {
  return String(subject || '').replace(/^(?:\s*(?:Re|Fwd|Fw|回复|转发)\s*[:：]\s*)+/i, '').trim() || '无主题邮件';
}

function parseSenderDisplay(rawFrom) {
  const clean = decodeMimeWord(String(rawFrom || '').trim());
  const angle = clean.match(/^"?([^"<]+?)"?\s*<([^>]+)>/);
  if (angle) return { name: angle[1].trim() || angle[2].trim(), email: angle[2].trim().toLowerCase() };
  return { name: clean.replace(/[<>]/g, '').trim() || '未知发件人', email: clean.replace(/[<>]/g, '').trim().toLowerCase() };
}

function parseEmlContent(raw, fileId = '') {
  const text = String(raw || '');
  const splitIdx = text.search(/\r?\n\r?\n/);
  const sepLen = splitIdx >= 0 && text[splitIdx] === '\r' ? 4 : 2;
  const headerRaw = splitIdx >= 0 ? text.slice(0, splitIdx) : text;
  const bodyRaw = splitIdx >= 0 ? text.slice(splitIdx + sepLen) : '';
  const headers = parseHeadersBlock(headerRaw);
  const sender = parseSenderDisplay(headers.from || '');
  const subject = normalizeSubjectThread(headers.subject || '');
  const dateMs = Date.parse(headers.date || '');
  const timestamp = Number.isFinite(dateMs) && dateMs > 0 ? Math.floor(dateMs / 1000) : Math.floor(Date.now() / 1000);
  const parsedBody = extractBodyAndAttachments(headers, bodyRaw);
  const body = (parsedBody.text || parsedBody.htmlText || '').slice(0, 6000);
  const msgId = String(headers['message-id'] || fileId || createHash('sha1').update(`${sender.email}|${subject}|${timestamp}|${body.slice(0, 120)}`).digest('hex')).slice(0, 140);
  const chatId = createHash('sha256').update(subject.toLowerCase()).digest('hex').slice(0, 24);
  return {
    id: msgId,
    chatId,
    chatName: subject,
    senderName: sender.name,
    senderEmail: sender.email,
    timestamp,
    body: body || (parsedBody.attachments.length ? `[附件] ${parsedBody.attachments.join(', ')}` : '(空邮件)'),
    attachment: parsedBody.attachments.length ? { name: parsedBody.attachments[0], count: parsedBody.attachments.length } : null,
  };
}

function parseMboxContent(raw, fileId = 'mbox') {
  const chunks = String(raw || '').split(/^From [^\r\n]*\r?\n/m).filter((s) => s.trim().length > 0);
  return chunks.slice(0, 1500).map((chunk, idx) => parseEmlContent(chunk, `${fileId}:${idx}`));
}

async function createLocalMailSource(folderPath, { maxFiles = 2000 } = {}) {
  const root = String(folderPath || '').trim();
  if (!root) throw new Error('请选择包含 .eml 或 .mbox 的本地邮件目录。');
  const st = await fsp.stat(root).catch(() => null);
  if (!st?.isDirectory()) throw new Error('所选邮件路径不是有效文件夹。');

  const records = [];
  let scannedFiles = 0;

  async function walk(dir) {
    if (scannedFiles >= maxFiles) return;
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (scannedFiles >= maxFiles) break;
      if (ent.name.startsWith('.')) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        await walk(full);
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (ext !== '.eml' && ext !== '.mbox') continue;
        scannedFiles++;
        const fileStat = await fsp.stat(full).catch(() => null);
        if (!fileStat || fileStat.size > 25 * 1024 * 1024) continue;
        const raw = await fsp.readFile(full, 'utf8').catch(() => '');
        if (!raw) continue;
        if (ext === '.mbox') {
          records.push(...parseMboxContent(raw, path.relative(root, full)));
        } else {
          records.push(parseEmlContent(raw, path.relative(root, full)));
        }
      }
    }
  }

  await walk(root);

  const byChat = new Map();
  for (const r of records) {
    if (!byChat.has(r.chatId)) {
      byChat.set(r.chatId, { id: r.chatId, name: r.chatName, isGroup: false, lastMessageTime: 0, messages: [] });
    }
    const thread = byChat.get(r.chatId);
    if (r.timestamp > thread.lastMessageTime) thread.lastMessageTime = r.timestamp;
    thread.messages.push({
      id: r.id,
      fromMe: false,
      senderName: r.senderName,
      timestamp: r.timestamp,
      type: r.attachment ? 'document' : 'chat',
      body: r.body,
      ...(r.attachment ? { attachment: r.attachment } : {}),
    });
  }
  for (const thread of byChat.values()) {
    thread.messages.sort((a, b) => a.timestamp - b.timestamp);
  }
  const chats = [...byChat.values()].sort((a, b) => b.lastMessageTime - a.lastMessageTime);

  return {
    provider: 'mail',
    folderPath: root,
    scannedFiles,
    messageCount: records.length,
    chatCount: chats.length,
    ready: () => true,
    conversations: async () => ({
      ok: true,
      chats: chats.map(({ id, name, isGroup, lastMessageTime }) => ({ id, name, isGroup, lastMessageTime })),
    }),
    messages: async (chatId, limit = 100) => {
      const found = byChat.get(chatId);
      if (!found) return { ok: true, messages: [] };
      return { ok: true, messages: found.messages.slice(-Math.max(1, Math.min(500, limit))) };
    },
  };
}

module.exports = {
  parseEmlContent,
  parseMboxContent,
  createLocalMailSource,
};
