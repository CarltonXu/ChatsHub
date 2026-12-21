'use strict';

const WECHAT_OTHER_SESSION_RE = /^(?:weixin|filehelper|fmessage|medianote|floatbottle|qqmail|newsapp|mphelper|qmessage|tmessage|notification_messages|notifymessage|conversation[_-]?box|chatroom_session_box|@placeholder_foldgroup|minimized_groups|folded)$/i;

function conversationKind(row, provider) {
  const id = String(row.id || '');
  if (row.isGroup || id.endsWith('@chatroom') || id.endsWith('@g.us')) return 'group';
  if (provider === 'wechat') {
    if (row.sessionKind === 'official_accounts' || row.sessionKind === 'service_accounts' || /^gh_/.test(id) || /^brand(?:service)?session/i.test(id)) return 'channel';
    if (row.sessionKind === 'service_notifications' || row.sessionKind === 'minimized_groups' || WECHAT_OTHER_SESSION_RE.test(id)) return 'other';
  }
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

const conversationViewStorageKey = 'chatshub.inbox-view';
let conversationViewPreference;

function conversationListView() {
  if (!conversationViewPreference) {
    try {
      conversationViewPreference = globalThis.localStorage?.getItem(conversationViewStorageKey) === 'flat' ? 'flat' : 'grouped';
    } catch { conversationViewPreference = 'grouped'; }
  }
  return conversationViewPreference;
}

function bindConversationListView(control, refresh) {
  for (const option of control.querySelectorAll('input[name="conversationView"]')) option.checked = option.value === conversationListView();
  control.addEventListener('change', ({ target }) => {
    const next = target.value;
    if (!target.checked || !['grouped', 'flat'].includes(next) || next === conversationListView()) return;
    conversationViewPreference = next;
    try { globalThis.localStorage?.setItem(conversationViewStorageKey, next); } catch {}
    refresh();
  });
}

function arrangeConversations(rows, provider, { mode = 'grouped', unreadFor = () => 0 } = {}) {
  const ordered = rows.filter((row) => row.id).sort((left, right) => (Number(right.lastMessageTime) || 0) - (Number(left.lastMessageTime) || 0));
  if (mode === 'flat') return { flat: ordered, unread: [], buckets: {}, unreadCounts: {} };
  const unread = [], unreadCounts = {}, buckets = Object.fromEntries(Object.keys(conversationGroups(provider)).map((key) => [key, []]));
  for (const row of ordered) {
    const kind = conversationKind(row, provider);
    if (unreadFor(row) > 0) {
      unread.push(row);
      unreadCounts[kind] = (unreadCounts[kind] || 0) + 1;
    } else buckets[kind].push(row);
  }
  return { unread, buckets, unreadCounts };
}

function firstConversationInList(rows, provider, expansion, query = '', options) {
  const q = query.trim().toLowerCase();
  const layout = arrangeConversations(rows.filter((row) => row.id && (!q || (row.name || row.id).toLowerCase().includes(q))), provider, options);
  if (layout.flat) return layout.flat[0];
  if (layout.unread.length) return layout.unread[0];
  const ordered = Object.keys(conversationGroups(provider)).flatMap((kind) => {
    const row = layout.buckets[kind][0];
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

function renderConversationGroups(root, rows, { provider, activeId, query, totals, expansion, open, onAvatar, mode, unreadFor = (row) => nativeUnread(row) || 0 }) {
  const focused = document.activeElement;
  const focusedId = root.contains?.(focused) ? focused?.closest?.('li[data-chat-id]')?.dataset.chatId : null;
  let focusTarget;
  const delegate = bindConversationListDelegate(root) || conversationListDelegates.get(root);
  if (delegate) {
    delegate.rowsById.clear();
    delegate.open = open;
  }
  const fragment = document.createDocumentFragment();
  const layout = arrangeConversations(rows, provider, { mode, unreadFor });
  const buildList = (items) => {
    const list = document.createElement('ul');
    list.className = 'conversation-rows';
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
      if (row.id === focusedId) focusTarget = button;
      li.classList.toggle('active', row.id === activeId);
      if (row.id === activeId) button.setAttribute('aria-current', 'true');
      const avatarWrap = document.createElement('span'), avatar = document.createElement('span'), badge = document.createElement('span');
      avatarWrap.className = 'chat-row-avatar-wrap'; badge.className = 'unread'; badge.hidden = true;
      avatarWrap.append(avatar, badge);
      avatar.className = 'chat-row-avatar'; avatar.setAttribute('aria-hidden', 'true');
      setAvatar(avatar, name, row.avatarUrls || row.avatarUrl, row.isGroup, row.id, row.sessionKind || '');
      onAvatar?.(row,avatar,li,button);
      button.innerHTML = `<span class="chat-row-main"><span class="chat-row-top"><span class="chat-row-name">${escapeHtml(name)}</span><time class="chat-row-time">${escapeHtml(chatTime(row.lastMessageTime))}</time></span><span class="chat-row-bottom"><span class="chat-row-preview">${escapeHtml(prefix + preview)}</span></span></span>`;
      button.prepend(avatarWrap);
      updateConversationBadge(button,unreadFor(row));
      if (!delegate) button.onclick = () => open(row);
      li.append(button); list.append(li);
    }
    return list;
  };
  if (layout.flat) {
    if (layout.flat.length) fragment.append(buildList(layout.flat));
  } else {
    if (layout.unread.length) {
      const section = document.createElement('section');
      section.className = 'conversation-group conversation-unread-group';
      const title = document.createElement('div'), count = document.createElement('span');
      title.className = 'conversation-unread-heading';
      title.textContent = '未读会话';
      count.className = 'conversation-count';
      count.textContent = layout.unread.length.toLocaleString('zh-CN');
      title.append(count);
      section.append(title, buildList(layout.unread));
      fragment.append(section);
    }
    for (const [key, title] of Object.entries(conversationGroups(provider))) {
      const items = layout.buckets[key], moved = layout.unreadCounts[key] || 0;
      const total = query ? items.length : Math.max(items.length, (totals?.[key] || 0) - moved);
      if (key === 'other' && !total) continue;
      if (!total && (query || layout.unreadCounts[key] || (!rows.length && !totals))) continue;
      const section = document.createElement('details');
      section.className = 'conversation-group';
      section.open = query ? items.length > 0 : expansion.get(key) !== false;
      const summary = document.createElement('summary');
      const label = document.createElement('span'), number = document.createElement('span');
      label.textContent = title;
      number.className = 'conversation-count';
      number.textContent = total.toLocaleString('zh-CN');
      summary.append(label, number);
      summary.addEventListener('click', () => { if (!query) expansion.set(key, !section.open); });
      const list = buildList(items);
      if (!section.open && items.some((row) => row.id === focusedId)) focusTarget = summary;
      if (!items.length) { const empty = document.createElement('li'); empty.className = 'conversation-group-empty'; empty.textContent = total ? '继续加载以查看本分类' : '暂无会话'; list.append(empty); }
      section.append(summary, list);
      fragment.append(section);
    }
  }
  root.replaceChildren(fragment);
  focusTarget?.focus?.({ preventScroll: true });
}

if (typeof module !== 'undefined') module.exports = { conversationKind, countConversations, firstConversationInList, arrangeConversations, conversationListView, bindConversationListView };
