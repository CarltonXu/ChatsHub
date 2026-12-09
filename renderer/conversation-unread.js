'use strict';

function nativeUnread(row) {
  const raw = row?.unreadCount;
  const count = typeof raw === 'number' || typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(count) && count >= 0 ? count : null;
}

function unreadSnapshot(row) {
  const count = nativeUnread(row);
  return count == null ? null : {
    id:row.id, count, time:Number(row.lastMessageTime) || 0, key:String(row.lastMessageId || row.lastMessageKey || ''),
    exact:!!row.lastMessageId,
    ...(row.lastMessageIdentity?{identity:row.lastMessageIdentity}:{}),
  };
}

function coversUnreadSnapshot(sample, messages) {
  if (!sample?.count || !messages.length) return false;
  if (sample.exact) return messages.some((m) => m.id === sample.key);
  if(sample.identity)return messages.some(m=>m.recallIdentity?.server===sample.identity||m.recallIdentity?.local===sample.identity);
  return !sample.time || messages.some((m) => Number(m.timestamp) >= sample.time);
}

function atUnreadEdge({ visible, focused, blocked, historical, filtered, height, below }) {
  return visible && focused && !blocked && !historical && !filtered && height > 0 && below <= 32;
}

function createConversationUnread(storage = () => localStorage) {
  const scopes = new Map(), limit = 4000;
  const storageKey = (scope) => `chatshub.unread.v1:${scope}`;
  function records(scope) {
    if (!scopes.has(scope)) {
      let entries = [];
      try { entries = JSON.parse(storage().getItem(storageKey(scope)) || '[]'); } catch { /* In-memory fallback. */ }
      scopes.set(scope,new Map(Array.isArray(entries) ? entries.slice(-limit).filter((entry) => Array.isArray(entry)
        && typeof entry[0] === 'string' && Number.isSafeInteger(entry[1]?.count) && entry[1].count > 0) : []));
    }
    return scopes.get(scope);
  }
  function save(scope, map) {
    while (map.size > limit) map.delete(map.keys().next().value);
    try { storage().setItem(storageKey(scope),JSON.stringify([...map])); } catch { /* Keep this session's view state. */ }
  }
  return {
    observe(scope, rows) {
      if (!scope) return;
      const map = records(scope);
      let changed = false;
      for (const row of rows) {
        const previous = map.get(row.id), sample = unreadSnapshot(row);
        if (!previous || !sample || sample.count >= previous.count || sample.time < previous.time) continue;
        if (!sample.count || sample.time > previous.time || sample.key && previous.key && sample.key !== previous.key) map.delete(row.id);
        else map.set(row.id,{ ...previous, count:sample.count });
        changed = true;
      }
      if (changed) save(scope,map);
    },
    count(scope, row) {
      const count = nativeUnread(row) || 0;
      return scope && count ? Math.max(0,count - (records(scope).get(row.id)?.count || 0)) : count;
    },
    read(scope, sample, row) {
      if (!scope || !sample?.count || row?.id !== sample.id) return false;
      const current = unreadSnapshot(row);
      // Never acknowledge a different list revision that arrived while a thread was loading.
      if (!current || current.count !== sample.count || current.time !== sample.time || current.key !== sample.key) return false;
      const map = records(scope);
      if ((map.get(sample.id)?.count || 0) >= sample.count) return false;
      map.delete(sample.id);
      map.set(sample.id,{ count:sample.count, time:sample.time, key:sample.key });
      save(scope,map);
      return true;
    },
  };
}

const conversationUnread = createConversationUnread();
const conversationUnreadTotals = new Map();

function updateConversationNavUnread(provider, scope, rows) {
  conversationUnreadTotals.set(provider, rows.reduce((total, row) => total + conversationUnread.count(scope, row), 0));
  const total = [...conversationUnreadTotals.values()].reduce((sum, count) => sum + count, 0);
  const badge = $('conversationNavCount');
  badge.hidden = total === 0;
  badge.textContent = total > 99 ? '99+' : String(total);
  const label = total ? `会话，${total} 条未读消息` : '会话';
  const button = badge.parentElement;
  if (button) {
    button.title = label;
    button.setAttribute('aria-label', label);
  }
}

function createConversationSourceNotices(active = 'whatsapp') {
  const indexes = new Map(), pending = new Set();
  return {
    select(provider) {
      active = provider;
      pending.delete(provider);
    },
    reset(provider) {
      indexes.delete(provider);
      pending.delete(provider);
    },
    observe(provider, rows) {
      const previous = indexes.get(provider);
      const next = new Map();
      let newest = 0;
      for (const row of rows) {
        const time = Number(row.lastMessageTime) || 0;
        const key = String(row.lastMessageId || row.lastMessageKey || '');
        const unread = nativeUnread(row);
        const old = previous?.rows.get(row.id);
        if (old && time < old.time) {
          next.set(row.id, old);
          continue;
        }
        next.set(row.id, { time, key, unread });
        newest = Math.max(newest, time);
        if (!previous || provider === active || !time || row.lastMessage?.fromMe || row.lastMessage?.type === 'revoked') continue;
        const possibleIncoming = row.lastMessage?.fromMe === false || unread !== 0;
        const advanced = old ? time > old.time || (key && old.key && key !== old.key)
          || (unread != null && old.unread != null && unread > old.unread) : time >= previous.newest;
        if (possibleIncoming && advanced) pending.add(provider);
      }
      indexes.set(provider, { rows: next, newest: Math.max(newest, previous?.newest || 0) });
    },
    has(provider) { return pending.has(provider); },
  };
}

const conversationSourceNotices = createConversationSourceNotices();

function renderConversationSourceNotices() {
  for (const [provider, prefix, name] of [['whatsapp', 'chatWa', 'WhatsApp'], ['wechat', 'chatWx', '微信']]) {
    const hasNew = conversationSourceNotices.has(provider);
    const label = `${name}${hasNew ? '，有新消息' : ''}`;
    for (const suffix of ['', 'InWx']) {
      $(`${prefix}Notice${suffix}`).hidden = !hasNew;
      $(`${prefix}${suffix}`).setAttribute('aria-label', label);
    }
  }
}

if (typeof module !== 'undefined') module.exports = { nativeUnread, unreadSnapshot, coversUnreadSnapshot, atUnreadEdge, createConversationUnread, createConversationSourceNotices };
