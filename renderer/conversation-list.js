'use strict';

function conversationKind(row, provider) {
  const id = String(row.id || '');
  if (row.isGroup || id.endsWith('@chatroom') || id.endsWith('@g.us')) return 'group';
  if (provider === 'wechat' && /^gh_/.test(id)) return 'channel';
  if (provider === 'whatsapp' && /@newsletter$/.test(id)) return 'channel';
  if (provider === 'whatsapp' && /@broadcast$/.test(id)) return 'other';
  return 'contact';
}

const conversationGroups = (provider) => ({ group: '群聊', contact: '联系人', channel: provider === 'wechat' ? '公众号' : '频道', other: '其他' });

function countConversations(items, provider) {
  const counts = { group: 0, contact: 0, channel: 0, other: 0 };
  for (const item of items) counts[conversationKind(item, provider)]++;
  return counts;
}

function firstConversationInList(rows, provider, expansion, query = '') {
  const q = query.trim().toLowerCase();
  const ordered = Object.keys(conversationGroups(provider)).flatMap((kind) => {
    const row = rows.find((c) => c.id && conversationKind(c, provider) === kind
      && (!q || (c.name || c.id).toLowerCase().includes(q)));
    return row ? [[kind, row]] : [];
  });
  return (ordered.find(([kind]) => q || expansion.get(kind) !== false) || ordered[0])?.[1];
}

function updateConversationBadge(row, unread) {
  const badge = row?.querySelector('.unread');
  if (!badge) return;
  badge.hidden = !unread;
  badge.textContent = unread > 99 ? '99+' : unread || '';
  badge.setAttribute('aria-label', `${unread} 条未读消息`);
}

function clearConversationBadge(root, chatId) {
  const active = root.querySelector('li.active');
  if (active?.dataset.chatId === chatId) updateConversationBadge(active, 0);
}

const conversationListDelegates = new WeakMap();

function bindConversationListDelegate(root) {
  if (conversationListDelegates.has(root) || typeof root.addEventListener !== 'function') return null;
  const state = { rowsById: new Map(), open: null };
  conversationListDelegates.set(root, state);
  root.addEventListener('click', (event) => {
    const button = event.target?.closest?.('button.chat-row');
    if (!button || !root.contains(button)) return;
    const li = button.closest?.('li[data-chat-id]') || button.parentElement;
    const row = li?.dataset?.chatId ? state.rowsById.get(li.dataset.chatId) : null;
    if (row) state.open?.(row);
  });
  return state;
}

function renderConversationGroups(root, rows, { provider, activeId, query, totals, expansion, open, onAvatar, unreadFor = (row) => nativeUnread(row) || 0 }) {
  const delegate = bindConversationListDelegate(root) || conversationListDelegates.get(root);
  if (delegate) {
    delegate.rowsById.clear();
    delegate.open = open;
  }
  const fragment = document.createDocumentFragment();
  const groups = Object.keys(conversationGroups(provider));
  const buckets = Object.fromEntries(groups.map((key) => [key, []]));
  for (const row of rows) if (row.id) buckets[conversationKind(row, provider)].push(row);
  for (const [key, title] of Object.entries(conversationGroups(provider))) {
    const items = buckets[key], total = totals?.[key] ?? items.length;
    if (key === 'other' && !total) continue;
    if (!total && !rows.length && !totals) continue;
    const section = document.createElement('details');
    section.className = 'conversation-group';
    section.open = query ? items.length > 0 : expansion.get(key) !== false;
    const summary = document.createElement('summary');
    const label = document.createElement('span'), number = document.createElement('span');
    label.textContent = title;
    number.className = 'conversation-count';
    number.textContent = (query ? items.length : total).toLocaleString('zh-CN');
    summary.append(label, number);
    summary.addEventListener('click', () => { if (!query) expansion.set(key, !section.open); });
    const list = document.createElement('ul');
    for (const row of items) {
      if (delegate) delegate.rowsById.set(row.id, row);
      const li = document.createElement('li');
      li.dataset.chatId = row.id;
      const name = row.name || row.id;
      const last = row.lastMessage;
      const preview = last?.body || (last?.type && last.type !== 'chat' ? mediaPlaceholder(last) : row.preview || '暂无消息预览');
      const prefix = last && (row.isGroup || last.fromMe) ? `${senderLabel(last, name, row.isGroup)}：` : '';
      const button = document.createElement('button');
      button.type = 'button'; button.className = 'chat-row'; button.title = name;
      li.classList.toggle('active', row.id === activeId);
      if (row.id === activeId) button.setAttribute('aria-current', 'true');
      const avatarWrap = document.createElement('span'), avatar = document.createElement('span'), badge = document.createElement('span');
      avatarWrap.className = 'chat-row-avatar-wrap'; badge.className = 'unread'; badge.hidden = true;
      avatarWrap.append(avatar, badge);
      avatar.className = 'chat-row-avatar'; avatar.setAttribute('aria-hidden', 'true');
      setAvatar(avatar, name, row.avatarUrls || row.avatarUrl, row.isGroup, row.id);
      onAvatar?.(row,avatar,li,button);
      button.innerHTML = `<span class="chat-row-main"><span class="chat-row-top"><span class="chat-row-name">${escapeHtml(name)}</span><time class="chat-row-time">${escapeHtml(chatTime(row.lastMessageTime))}</time></span><span class="chat-row-bottom"><span class="chat-row-preview">${escapeHtml(prefix + preview)}</span></span></span>`;
      button.prepend(avatarWrap);
      updateConversationBadge(button,unreadFor(row));
      if (!delegate) button.onclick = () => open(row);
      li.append(button); list.append(li);
    }
    if (!items.length) { const empty = document.createElement('li'); empty.className = 'conversation-group-empty'; empty.textContent = total ? '继续加载以查看本分类' : '暂无会话'; list.append(empty); }
    section.append(summary, list); fragment.append(section);
  }
  root.replaceChildren(fragment);
}

if (typeof module !== 'undefined') module.exports = { conversationKind, countConversations, firstConversationInList };
