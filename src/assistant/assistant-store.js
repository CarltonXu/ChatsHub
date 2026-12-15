'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { sql, regular } = require('../backup/store');
const { createSqliteSession } = require('../shared/sqlite-worker');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS proposals (
  id TEXT PRIMARY KEY,
  dedup_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  confidence REAL NOT NULL DEFAULT 0.75,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL DEFAULT '{}',
  evidence_json TEXT NOT NULL DEFAULT '[]',
  external_ref_json TEXT NOT NULL DEFAULT 'null',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  is_new INTEGER NOT NULL DEFAULT 0,
  message_update_count INTEGER NOT NULL DEFAULT 0,
  seen_update_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_proposals_status_time ON proposals(status, updated_at DESC);

CREATE TABLE IF NOT EXISTS briefings (
  day_key TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  digest_markdown TEXT NOT NULL DEFAULT '',
  highlights_json TEXT NOT NULL DEFAULT '[]',
  qa_history_json TEXT NOT NULL DEFAULT '[]',
  stats_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS briefing_versions (
  id TEXT PRIMARY KEY,
  day_key TEXT NOT NULL,
  title TEXT NOT NULL,
  trigger_source TEXT NOT NULL DEFAULT 'manual',
  status TEXT NOT NULL DEFAULT 'done',
  model_name TEXT NOT NULL DEFAULT '',
  digest_markdown TEXT NOT NULL DEFAULT '',
  error_message TEXT NOT NULL DEFAULT '',
  stats_json TEXT NOT NULL DEFAULT '{}',
  task_hidden INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_briefing_versions_time ON briefing_versions(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_briefing_versions_day ON briefing_versions(day_key, created_at DESC);

CREATE TABLE IF NOT EXISTS watermarks (
  scope_key TEXT PRIMARY KEY,
  last_ts INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS ignored_patterns (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS run_traces (
  id TEXT PRIMARY KEY,
  trace_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_run_traces_time ON run_traces(created_at DESC);

CREATE TABLE IF NOT EXISTS run_trace_items (
  trace_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  item_json TEXT NOT NULL,
  PRIMARY KEY (trace_id, position)
);

CREATE TABLE IF NOT EXISTS scan_edges (
  scope_key TEXT PRIMARY KEY,
  last_ts INTEGER NOT NULL,
  message_ids_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS scan_backlogs (
  scope_key TEXT PRIMARY KEY,
  data_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS scan_receipts (
  scope_key TEXT NOT NULL,
  message_id TEXT NOT NULL,
  message_ts INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  PRIMARY KEY (scope_key, message_id)
);
CREATE INDEX IF NOT EXISTS idx_scan_receipts_time ON scan_receipts(message_ts);
CREATE INDEX IF NOT EXISTS idx_scan_receipts_scope_time ON scan_receipts(scope_key,message_ts);

CREATE TABLE IF NOT EXISTS proposal_deliveries (
  proposal_id TEXT PRIMARY KEY,
  result_json TEXT
);

CREATE TABLE IF NOT EXISTS proposal_sources (
  proposal_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  chat_id TEXT NOT NULL DEFAULT '',
  source_id TEXT NOT NULL DEFAULT '',
  connection TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (proposal_id, provider, chat_id, source_id, connection)
);
CREATE INDEX IF NOT EXISTS idx_proposal_sources_chat ON proposal_sources(provider, chat_id);
CREATE INDEX IF NOT EXISTS idx_proposal_sources_prop ON proposal_sources(proposal_id);

CREATE TABLE IF NOT EXISTS subscriptions (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'keyword',
  keyword TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL DEFAULT 'all',
  chat_id TEXT NOT NULL DEFAULT '',
  chat_name TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  hit_count INTEGER NOT NULL DEFAULT 0,
  last_hit_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_subscriptions_updated ON subscriptions(updated_at DESC);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  client TEXT NOT NULL DEFAULT '',
  keywords_json TEXT NOT NULL DEFAULT '[]',
  chat_keys_json TEXT NOT NULL DEFAULT '[]',
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_projects_updated ON projects(updated_at DESC);
`;

function safeJsonParse(raw, fallback) {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function proposalDisplayId(id) {
  const key = String(id).replace(/-/g, '');
  return `CH${(/^[a-f\d]{32}$/i.test(key) ? key : createHash('sha256').update(String(id)).digest('hex').slice(0, 32)).toUpperCase()}`;
}

function hydrateProposal(row) {
  if (!row) return null;
  return {
    id: row.id,
    displayId: proposalDisplayId(row.id),
    dedupKey: row.dedup_key,
    kind: row.kind,
    status: row.status,
    confidence: Number(row.confidence || 0.75),
    title: row.title,
    summary: row.summary || '',
    payload: safeJsonParse(row.payload_json, {}),
    evidence: safeJsonParse(row.evidence_json, []),
    externalRef: safeJsonParse(row.external_ref_json, null),
    createdAt: Number(row.created_at || 0),
    updatedAt: Number(row.updated_at || 0),
    isNew: !!row.is_new,
    messageUpdateCount: Number(row.message_update_count || 0),
    seenUpdateCount: Number(row.seen_update_count || 0),
  };
}

function hydrateBriefing(row) {
  if (!row) return null;
  return {
    dayKey: row.day_key,
    title: row.title,
    digestMarkdown: row.digest_markdown || '',
    highlights: safeJsonParse(row.highlights_json, []),
    qaHistory: safeJsonParse(row.qa_history_json, []),
    stats: safeJsonParse(row.stats_json, {}),
    createdAt: Number(row.created_at || 0),
    updatedAt: Number(row.updated_at || 0),
  };
}

function hydrateBriefingVersion(row) {
  if (!row) return null;
  return {
    id: row.id,
    dayKey: row.day_key,
    title: row.title,
    triggerSource: row.trigger_source || 'manual',
    status: row.status || 'done',
    modelName: row.model_name || '',
    digestMarkdown: row.digest_markdown || '',
    errorMessage: row.error_message || '',
    stats: safeJsonParse(row.stats_json, {}),
    taskHidden: !!row.task_hidden,
    createdAt: Number(row.created_at || 0),
    updatedAt: Number(row.updated_at || 0),
    finishedAt: Number(row.finished_at || 0),
  };
}

async function openAssistantStore(file, { execute: customExecute } = {}) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  if (!await regular(file, true)) {
    await (await fsp.open(file, 'wx', 0o600)).close();
  }
  await fsp.chmod(file, 0o600).catch(() => {});

  const rwSession = customExecute ? null : createSqliteSession(file, { readonly: false });
  const roSession = customExecute ? null : createSqliteSession(file, { readonly: true });
  const execute = customExecute || ((statement, readonly = false) => (readonly ? roSession : rwSession).execute(statement));

  await execute(`PRAGMA journal_mode=WAL;\n${SCHEMA}`);
  await execute(`UPDATE briefing_versions SET status='failed', error_message='应用重启，简报生成未完成', updated_at=${Date.now()}, finished_at=${Date.now()} WHERE status='running';`);
  const proposalColumns = new Set((await execute('PRAGMA table_info(proposals);')).map((column) => column.name));
  for (const column of ['is_new', 'message_update_count', 'seen_update_count']) {
    if (!proposalColumns.has(column)) await execute(`ALTER TABLE proposals ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0;`);
  }
  const edgeColumns = new Set((await execute('PRAGMA table_info(scan_edges);')).map((column) => column.name));
  if (!edgeColumns.has('receipts_ready')) await execute('ALTER TABLE scan_edges ADD COLUMN receipts_ready INTEGER NOT NULL DEFAULT 0;');
  await execute(`INSERT OR IGNORE INTO proposal_sources(proposal_id,provider,chat_id,source_id,connection)
    SELECT p.id, COALESCE(json_extract(ev.value,'$.provider'),''), COALESCE(json_extract(ev.value,'$.chatId'),''),
      COALESCE(json_extract(ev.value,'$.sourceId'),''), COALESCE(json_extract(ev.value,'$.connection'),'')
    FROM proposals p JOIN json_each(p.evidence_json) ev
    WHERE COALESCE(json_extract(ev.value,'$.provider'),'')!=''
      AND NOT EXISTS (SELECT 1 FROM proposal_sources ps WHERE ps.proposal_id=p.id);`);

  let tail = Promise.resolve();
  const write = (command, canUpdate) => {
    const pending = tail.then(() => canUpdate && !canUpdate() ? [] : execute(`BEGIN IMMEDIATE;\n${command}\nCOMMIT;`));
    tail = pending.catch(() => {});
    return pending;
  };
  const read = (statement) => execute(statement, true);

  function sourceIndexRows(proposalId, evidence = []) {
    const unique = new Map();
    for (const entry of Array.isArray(evidence) ? evidence : []) {
      const provider = String(entry?.provider || '');
      if (!provider) continue;
      const chatId = String(entry?.chatId || '');
      const sourceId = String(entry?.sourceId || '');
      const connection = String(entry?.connection || '');
      const key = `${provider}\0${chatId}\0${sourceId}\0${connection}`;
      if (!unique.has(key)) unique.set(key, [proposalId, provider, chatId, sourceId, connection]);
    }
    return [...unique.values()];
  }

  async function upsertProposals(items = []) {
    if (!items.length) return { inserted: [], existing: [] };
    const normalized = [];
    const seenKeys = new Set();
    for (const item of items) {
      const dedupKey = String(item?.dedupKey || '').trim().slice(0, 320);
      if (!dedupKey || seenKeys.has(dedupKey)) continue;
      seenKeys.add(dedupKey);
      normalized.push({ item, dedupKey });
    }
    if (!normalized.length) return { inserted: [], existing: [] };
    const existingByKey = new Map();
    for (let offset = 0; offset < normalized.length; offset += 200) {
      const batch = normalized.slice(offset, offset + 200).map((entry) => sql(entry.dedupKey));
      const rows = await read(`SELECT * FROM proposals WHERE dedup_key IN (${batch.join(',')});`);
      for (const row of rows) existingByKey.set(row.dedup_key, hydrateProposal(row));
    }
    const inserted = [];
    const existing = [];
    const statements = [];
    const now = Date.now();
    for (const { item, dedupKey } of normalized) {
      const found = existingByKey.get(dedupKey);
      if (found) {
        existing.push(found);
        continue;
      }
      const id = String(item.id || randomUUID());
      const confidence = Math.max(0.1, Math.min(1, Number(item.confidence || 0.75)));
      const record = {
        id,
        displayId: proposalDisplayId(id),
        dedupKey,
        kind: String(item.kind || 'reminder_todo').slice(0, 48),
        status: String(item.status || 'pending').slice(0, 32),
        confidence,
        title: String(item.title || '待办事项').slice(0, 220),
        summary: String(item.summary || '').slice(0, 2400),
        payload: item.payload && typeof item.payload === 'object' ? item.payload : {},
        evidence: Array.isArray(item.evidence) ? item.evidence.slice(0, 30) : [],
        externalRef: item.externalRef || null,
        createdAt: Number(item.createdAt || now),
        updatedAt: now,
        isNew: true,
        messageUpdateCount: 0,
        seenUpdateCount: 0,
      };
      statements.push(
        `INSERT INTO proposals(id,dedup_key,kind,status,confidence,title,summary,payload_json,evidence_json,external_ref_json,created_at,updated_at,is_new) `
        + `VALUES(${[
          sql(record.id),
          sql(record.dedupKey),
          sql(record.kind),
          sql(record.status),
          confidence,
          sql(record.title),
          sql(record.summary),
          sql(JSON.stringify(record.payload)),
          sql(JSON.stringify(record.evidence)),
          sql(JSON.stringify(record.externalRef)),
          record.createdAt,
          record.updatedAt,
          1,
        ].join(',')});`,
      );
      for (const vals of sourceIndexRows(record.id, record.evidence)) {
        statements.push(`INSERT OR IGNORE INTO proposal_sources(proposal_id,provider,chat_id,source_id,connection) VALUES(${vals.map(sql).join(',')});`);
      }
      inserted.push(record);
    }
    if (statements.length) await write(statements.join('\n'));
    return { inserted, existing };
  }

  const awaitingMeSql = `(status IN ('pending','progressing','approved','auto_executed') AND (json_extract(payload_json,'$.radarType')='missed_reply' OR json_extract(payload_json,'$.awaitingParty')='me' OR kind='open_loop'))`;
  const workspaceTabs = {
    pending: "status='pending'",
    progressing: "status IN ('progressing','approved','auto_executed')",
    done: "status IN ('auto_resolved','dismissed')",
  };
  const eventTimeSql = `COALESCE((SELECT MAX(CAST(json_extract(value,'$.timestamp') AS INTEGER)) * 1000 FROM json_each(evidence_json)
    WHERE CAST(json_extract(value,'$.timestamp') AS INTEGER) > 0),NULLIF(updated_at,0),created_at)`;
  const scheduledTimeSql = `CAST(strftime('%s',COALESCE(NULLIF(json_extract(payload_json,'$.startIso'),''),json_extract(payload_json,'$.dueIso'))) AS INTEGER)*1000`;

  function workspaceConditions(filter = {}) {
    const conditions = [];
    if (Array.isArray(filter.sharedSources)) {
      const visible = filter.sharedSources.map(({ id, provider, connection }) => `(ps.provider=${sql(provider)} AND
        (ps.source_id=${sql(id)} OR (ps.source_id='' AND ps.connection=${sql(connection)})))`);
      conditions.push(visible.length ? `EXISTS (SELECT 1 FROM proposal_sources ps WHERE ps.proposal_id=proposals.id) AND NOT EXISTS (SELECT 1 FROM proposal_sources ps WHERE ps.proposal_id=proposals.id AND NOT COALESCE((${visible.join(' OR ')}),0))` : '0');
    }
    if (['wechat', 'whatsapp', 'mail'].includes(filter.source)) conditions.push(`EXISTS (SELECT 1 FROM proposal_sources ps WHERE ps.proposal_id=proposals.id AND ps.provider=${sql(filter.source)})`);
    if (filter.awaitingMe) conditions.push(awaitingMeSql);
    if (typeof filter.kind === 'string' && filter.kind && filter.kind !== 'all') conditions.push(`kind=${sql(filter.kind.slice(0, 64))}`);
    if (typeof filter.query === 'string' && filter.query.trim()) {
      const query = sql(filter.query.trim().slice(0, 250).toLowerCase());
      conditions.push(`(instr(lower(title||' '||summary||' '||COALESCE(json_extract(payload_json,'$.analysisReason'),'')||' '||COALESCE(json_extract(payload_json,'$.resolutionNote'),'')),${query})>0
        OR EXISTS(SELECT 1 FROM json_each(evidence_json) WHERE instr(lower(COALESCE(json_extract(value,'$.chatName'),'')||' '||COALESCE(json_extract(value,'$.sender'),'')||' '||COALESCE(json_extract(value,'$.text'),'')),${query})>0))`);
    }
    if (Number.isSafeInteger(filter.from)) {
      const within = (field) => `(${field}>=${filter.from}${Number.isSafeInteger(filter.until) ? ` AND ${field}<${filter.until}` : ''})`;
      conditions.push(filter.includeScheduled ? `(${within(eventTimeSql)} OR ${within(scheduledTimeSql)})` : within(eventTimeSql));
    }
    if (Array.isArray(filter.resultIds)) {
      const ids = filter.resultIds.filter((id) => typeof id === 'string' && id.length <= 100).slice(0, 4000);
      conditions.push(ids.length ? `id IN (${ids.map(sql).join(',')})` : '0');
    }
    return conditions;
  }

  async function listProposals({ status = 'all', limit = 100, offset = 0, completionSyncPending = false, workspace } = {}) {
    const safeLimit = Math.max(1, Math.min(1000, Number(limit) || 100));
    const conditions = [];
    if (status === 'active') conditions.push("status IN ('pending','progressing','approved','auto_executed')");
    else if (status && status !== 'all') conditions.push(`status=${sql(String(status))}`);
    if (completionSyncPending) conditions.push("status='auto_resolved' AND json_extract(payload_json, '$.completionSyncPending')=1 AND external_ref_json IS NOT NULL");
    if (workspace && typeof workspace === 'object') {
      conditions.push(...workspaceConditions(workspace));
      if (Object.hasOwn(workspaceTabs, workspace.tab)) conditions.push(workspaceTabs[workspace.tab]);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const order = completionSyncPending
      ? 'updated_at ASC, created_at ASC, id'
      : workspace?.sort === 'scheduled'
        ? `CASE WHEN ${scheduledTimeSql} IS NULL THEN 1 ELSE 0 END ASC, ${scheduledTimeSql} ASC, updated_at DESC, id`
        : workspace && !workspace.sharedSources
          ? `${eventTimeSql} DESC, updated_at DESC, id`
          : 'updated_at DESC, created_at DESC, id';
    const skip = Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
    const rows = await read(`SELECT * FROM proposals ${where} ORDER BY ${order} LIMIT ${safeLimit} OFFSET ${skip};`);
    return rows.map(hydrateProposal);
  }

  async function getProposal(id) {
    if (!id) return null;
    const [row] = await read(`SELECT * FROM proposals WHERE id=${sql(String(id))} LIMIT 1;`);
    return hydrateProposal(row);
  }

  async function readTodoFlow({ sharedSources, provider, status, sinceMs, fromMs, limit, offset, id }) {
    const conditions = workspaceConditions({ sharedSources, source: provider });
    conditions.push(`(${Object.values(workspaceTabs).join(' OR ')})`);
    if (id) conditions.push(`id=${sql(id)}`);
    else conditions.push(`updated_at>=${sql(fromMs)}`, `updated_at>${sql(sinceMs)}`);
    const tab = { open: 'pending', in_progress: 'progressing', done: 'done' }[status];
    const rows = await read(`WITH visible AS (SELECT * FROM proposals WHERE ${conditions.join(' AND ')}),
      totals AS (SELECT COUNT(*) FILTER (WHERE ${workspaceTabs.pending}) todo_open,
        COUNT(*) FILTER (WHERE ${workspaceTabs.progressing}) todo_in_progress,
        COUNT(*) FILTER (WHERE ${workspaceTabs.done}) todo_done FROM visible),
      page AS (SELECT * FROM visible ${tab ? `WHERE ${workspaceTabs[tab]}` : ''} ORDER BY updated_at DESC,id LIMIT ${sql(limit)} OFFSET ${sql(offset)})
      SELECT totals.*,page.* FROM totals LEFT JOIN page ON 1=1 ORDER BY page.updated_at DESC,page.id;`);
    return { counts: { open: rows[0]?.todo_open || 0, in_progress: rows[0]?.todo_in_progress || 0, done: rows[0]?.todo_done || 0 },
      rows: rows.filter((row) => row.id).map(hydrateProposal) };
  }

  async function listProposalCatalog(threads) {
    const pairs = threads.map(({ provider, chatId }) => [provider, chatId]);
    if (!pairs.length) return [];
    const rows = await read(`WITH wanted(provider, chat_id) AS (VALUES ${pairs.map(([provider, chatId]) => `(${sql(provider)},${sql(chatId)})`).join(',')}),
      scoped AS (SELECT DISTINCT ps.proposal_id AS id, w.provider, w.chat_id, p.updated_at,
        p.status IN ('pending','progressing','approved','auto_executed') AS active
        FROM wanted w
        JOIN proposal_sources ps ON ps.provider=w.provider AND ps.chat_id=w.chat_id
        JOIN proposals p ON p.id=ps.proposal_id),
      ranked AS (SELECT id, active, ROW_NUMBER() OVER (PARTITION BY provider, chat_id, active ORDER BY updated_at DESC, id) AS priority FROM scoped)
      SELECT p.* FROM proposals p JOIN (SELECT id, MIN(priority) AS priority FROM ranked
        WHERE priority <= CASE WHEN active THEN 32 ELSE 10 END GROUP BY id ORDER BY priority LIMIT 320) available ON available.id=p.id
      ORDER BY p.updated_at DESC;`);
    return rows.map(hydrateProposal);
  }

  async function proposalCounts() {
    const [counts] = await read(`SELECT COUNT(*) total, COUNT(*) FILTER (WHERE status='pending') pending,
      COUNT(*) FILTER (WHERE status IN ('progressing','approved','auto_executed')) progressing,
      COUNT(*) FILTER (WHERE status IN ('auto_resolved','dismissed')) done,
      COUNT(*) FILTER (WHERE status IN ('pending','progressing') AND kind='open_loop') openLoops,
      COUNT(*) FILTER (WHERE ${awaitingMeSql}) awaitingMe,
      COUNT(*) FILTER (WHERE status IN ('pending','progressing') AND kind='conflict_alert') conflicts FROM proposals;`);
    return counts;
  }

  async function workspaceCounts(filter) {
    const conditions = workspaceConditions(filter);
    const [counts] = await read(`SELECT COUNT(*) FILTER (WHERE ${workspaceTabs.pending}) pending,
      COUNT(*) FILTER (WHERE ${workspaceTabs.progressing}) progressing, COUNT(*) FILTER (WHERE ${workspaceTabs.done}) done,
      COUNT(*) FILTER (WHERE ${awaitingMeSql}) awaitingMe
      FROM proposals${conditions.length ? ` WHERE ${conditions.join(' AND ')}` : ''};`);
    return counts;
  }

  async function markProposalSeen(id, throughCount) {
    if (typeof id !== 'string' || !id || !Number.isSafeInteger(throughCount) || throughCount < 0) return false;
    await write(`UPDATE proposals SET is_new=0, seen_update_count=MAX(seen_update_count, MIN(message_update_count, ${throughCount})) WHERE id=${sql(id)};`);
    return true;
  }

  async function updateProposal(id, patch = {}, { expected, canUpdate } = {}) {
    const current = await getProposal(id);
    if (!current) return null;
    const next = {
      status: patch.status !== undefined ? String(patch.status) : current.status,
      title: patch.title !== undefined ? String(patch.title).slice(0, 220) : current.title,
      summary: patch.summary !== undefined ? String(patch.summary).slice(0, 2400) : current.summary,
      payload: patch.payload !== undefined ? patch.payload : current.payload,
      evidence: patch.evidence !== undefined ? (Array.isArray(patch.evidence) ? patch.evidence.slice(0, 30) : current.evidence) : current.evidence,
      externalRef: patch.externalRef !== undefined ? patch.externalRef : current.externalRef,
      updatedAt: Math.max(Date.now(), current.updatedAt + 1),
    };
    const increment = Number.isSafeInteger(patch.messageUpdateIncrement) ? Math.max(0, patch.messageUpdateIncrement) : 0;
    const guard = expected
      ? ` AND status=${sql(expected.status)} AND updated_at=${Number(expected.updatedAt) || 0}` : '';
    const statements = [];
    if (patch.evidence !== undefined) {
      statements.push(`DELETE FROM proposal_sources WHERE proposal_id=${sql(current.id)} AND EXISTS(SELECT 1 FROM proposals WHERE id=${sql(current.id)}${guard});`);
      for (const vals of sourceIndexRows(current.id, next.evidence)) {
        statements.push(`INSERT OR IGNORE INTO proposal_sources(proposal_id,provider,chat_id,source_id,connection) `
          + `SELECT ${vals.map(sql).join(',')} WHERE EXISTS(SELECT 1 FROM proposals WHERE id=${sql(current.id)}${guard});`);
      }
    }
    statements.push(
      `UPDATE proposals SET status=${sql(next.status)}, title=${sql(next.title)}, summary=${sql(next.summary)}, `
      + `payload_json=${sql(JSON.stringify(next.payload))}, evidence_json=${sql(JSON.stringify(next.evidence))}, external_ref_json=${sql(JSON.stringify(next.externalRef))}, `
      + `message_update_count=message_update_count+${increment}, updated_at=MAX(updated_at+1, ${next.updatedAt}) WHERE id=${sql(current.id)}${guard} RETURNING *;`,
    );
    const [row] = await write(statements.join('\n'), canUpdate);
    return hydrateProposal(row);
  }

  async function deleteProposal(id) {
    if (!id) return false;
    await write(`DELETE FROM proposal_sources WHERE proposal_id=${sql(String(id))};\nDELETE FROM proposals WHERE id=${sql(String(id))};`);
    return true;
  }

  async function recordIgnoredPattern({ title, reason = '' }) {
    if (!title) return;
    const id = randomUUID();
    await write(`INSERT INTO ignored_patterns(id,title,reason,created_at) VALUES(${sql(id)},${sql(String(title).slice(0, 160))},${sql(String(reason).slice(0, 240))},${Date.now()});`);
  }

  async function listIgnoredPatterns(limit = 12) {
    const safeLimit = Math.max(1, Math.min(30, Number(limit) || 12));
    return read(`SELECT title, reason, created_at FROM ignored_patterns ORDER BY created_at DESC LIMIT ${safeLimit};`);
  }

  async function saveBriefing({ dayKey, title, digestMarkdown, highlights = [], stats = {} }) {
    const safeDay = String(dayKey || new Date().toISOString().slice(0, 10)).slice(0, 20);
    const now = Date.now();
    const [prev] = await read(`SELECT * FROM briefings WHERE day_key=${sql(safeDay)} LIMIT 1;`);
    const qaHistoryJson = prev ? prev.qa_history_json : '[]';
    const createdAt = prev ? Number(prev.created_at || now) : now;
    await write(
      `INSERT OR REPLACE INTO briefings(day_key,title,digest_markdown,highlights_json,qa_history_json,stats_json,created_at,updated_at) `
      + `VALUES(${sql(safeDay)},${sql(String(title || `${safeDay} 跨平台智能简报`).slice(0, 160))},`
      + `${sql(String(digestMarkdown || '').slice(0, 24000))},${sql(JSON.stringify(highlights.slice(0, 20)))},`
      + `${sql(qaHistoryJson)},${sql(JSON.stringify(stats))},${createdAt},${now});`,
    );
    return getBriefing(safeDay);
  }

  async function appendQaRecord(dayKey, qaItem) {
    const safeDay = String(dayKey || new Date().toISOString().slice(0, 10)).slice(0, 20);
    const now = Date.now();
    const existing = await getBriefing(safeDay);
    const list = existing?.qaHistory ? [...existing.qaHistory] : [];
    list.unshift({
      id: qaItem.id || randomUUID(),
      question: String(qaItem.question || '').slice(0, 800),
      answer: String(qaItem.answer || '').slice(0, 6000),
      citations: Array.isArray(qaItem.citations) ? qaItem.citations.slice(0, 12) : [],
      evidenceCount: Number(qaItem.evidenceCount || 0),
      modelName: String(qaItem.modelName || ''),
      createdAt: qaItem.createdAt || now,
    });
    const trimmed = list.slice(0, 30);
    if (existing) {
      await write(`UPDATE briefings SET qa_history_json=${sql(JSON.stringify(trimmed))}, updated_at=${now} WHERE day_key=${sql(safeDay)};`);
    } else {
      await write(
        `INSERT INTO briefings(day_key,title,digest_markdown,highlights_json,qa_history_json,stats_json,created_at,updated_at) `
        + `VALUES(${sql(safeDay)},${sql(`${safeDay} 跨平台智能简报`)},'','[]',${sql(JSON.stringify(trimmed))},'{}',${now},${now});`,
      );
    }
    return getBriefing(safeDay);
  }

  async function getBriefing(dayKey) {
    if (!dayKey) return null;
    const [row] = await read(`SELECT * FROM briefings WHERE day_key=${sql(String(dayKey))} LIMIT 1;`);
    return hydrateBriefing(row);
  }

  async function listBriefings(limit = 14) {
    const safeLimit = Math.max(1, Math.min(60, Number(limit) || 14));
    const rows = await read(`SELECT * FROM briefings ORDER BY day_key DESC LIMIT ${safeLimit};`);
    return rows.map(hydrateBriefing);
  }

  async function createBriefingVersion({ id = randomUUID(), dayKey, title, triggerSource = 'manual', status = 'running', modelName = '', digestMarkdown = '', errorMessage = '', stats = {} }) {
    const now = Date.now();
    const safeDay = String(dayKey || new Date(now).toISOString().slice(0, 10)).slice(0, 20);
    const safeTitle = String(title || `${safeDay} 跨平台智能简报`).slice(0, 160);
    const safeStatus = ['running', 'done', 'failed'].includes(status) ? status : 'done';
    const finishedAt = safeStatus === 'running' ? 0 : now;
    await write(
      `INSERT INTO briefing_versions(id,day_key,title,trigger_source,status,model_name,digest_markdown,error_message,stats_json,task_hidden,created_at,updated_at,finished_at) `
      + `VALUES(${sql(String(id))},${sql(safeDay)},${sql(safeTitle)},${sql(String(triggerSource || 'manual').slice(0, 32))},`
      + `${sql(safeStatus)},${sql(String(modelName || '').slice(0, 160))},${sql(String(digestMarkdown || '').slice(0, 48000))},`
      + `${sql(String(errorMessage || '').slice(0, 800))},${sql(JSON.stringify(stats && typeof stats === 'object' ? stats : {}))},0,${now},${now},${finishedAt});\n`
      + `DELETE FROM briefing_versions WHERE status!='running' AND id NOT IN (SELECT id FROM briefing_versions ORDER BY created_at DESC LIMIT 200);`,
    );
    return getBriefingVersion(id);
  }

  async function updateBriefingVersion(id, patch = {}) {
    if (!id) return null;
    const now = Date.now();
    const sets = [`updated_at=${now}`];
    if (patch.status && ['running', 'done', 'failed'].includes(patch.status)) {
      sets.push(`status=${sql(patch.status)}`);
      if (patch.status !== 'running') sets.push(`finished_at=${Number(patch.finishedAt || now)}`);
    }
    if (typeof patch.title === 'string' && patch.title.trim()) sets.push(`title=${sql(patch.title.trim().slice(0, 160))}`);
    if (typeof patch.modelName === 'string') sets.push(`model_name=${sql(patch.modelName.slice(0, 160))}`);
    if (typeof patch.digestMarkdown === 'string') sets.push(`digest_markdown=${sql(patch.digestMarkdown.slice(0, 48000))}`);
    if (typeof patch.errorMessage === 'string') sets.push(`error_message=${sql(patch.errorMessage.slice(0, 800))}`);
    if (patch.stats && typeof patch.stats === 'object') sets.push(`stats_json=${sql(JSON.stringify(patch.stats))}`);
    await write(`UPDATE briefing_versions SET ${sets.join(', ')} WHERE id=${sql(String(id))};`);
    return getBriefingVersion(id);
  }

  async function getBriefingVersion(id) {
    if (!id) return null;
    const [row] = await read(`SELECT * FROM briefing_versions WHERE id=${sql(String(id))} LIMIT 1;`);
    return hydrateBriefingVersion(row);
  }

  async function listBriefingVersions({ limit = 60, includeTaskHidden = true } = {}) {
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 60));
    const where = includeTaskHidden ? '' : 'WHERE task_hidden=0 ';
    const rows = await read(`SELECT * FROM briefing_versions ${where}ORDER BY created_at DESC LIMIT ${safeLimit};`);
    return rows.map(hydrateBriefingVersion);
  }

  async function hideBriefingTask(id) {
    if (!id) return false;
    const current = await getBriefingVersion(id);
    if (!current || current.status === 'running') return false;
    await write(`UPDATE briefing_versions SET task_hidden=1 WHERE id=${sql(String(id))} AND status!='running';`);
    return true;
  }

  async function clearFinishedBriefingTasks() {
    await write(`UPDATE briefing_versions SET task_hidden=1 WHERE status!='running' AND task_hidden=0;`);
    return true;
  }

  async function getWatermark(scopeKey) {
    const [row] = await read(`SELECT last_ts FROM watermarks WHERE scope_key=${sql(String(scopeKey))} LIMIT 1;`);
    return row ? Number(row.last_ts || 0) : 0;
  }

  async function setWatermark(scopeKey, lastTs) {
    await write(`INSERT OR REPLACE INTO watermarks(scope_key,last_ts,updated_at) VALUES(${sql(String(scopeKey))},${Math.max(0, Number(lastTs) || 0)},${Date.now()});`);
  }

  async function hasScanHistory() {
    const [row] = await read(`SELECT EXISTS(SELECT 1 FROM scan_edges WHERE last_ts > 0 UNION ALL
      SELECT 1 FROM watermarks WHERE last_ts > 0 UNION ALL SELECT 1 FROM proposals) AS seen;`);
    return !!row?.seen;
  }

  async function listScanEdges(keys) {
    if (!keys.length) return new Map();
    const filter = keys.map(sql).join(',');
    const rows = await read(`WITH edges AS (
      SELECT scope_key,last_ts,updated_at,message_ids_json,receipts_ready FROM scan_edges WHERE scope_key IN (${filter})
      UNION ALL SELECT scope_key,last_ts,0,NULL,0 FROM watermarks WHERE scope_key IN (${filter}) AND scope_key NOT IN (SELECT scope_key FROM scan_edges)
      UNION ALL SELECT scope_key,0,0,NULL,0 FROM scan_backlogs WHERE scope_key IN (${filter})
        AND scope_key NOT IN (SELECT scope_key FROM scan_edges) AND scope_key NOT IN (SELECT scope_key FROM watermarks)
    ) SELECT edges.scope_key,last_ts,MAX(edges.updated_at,COALESCE(scan_backlogs.updated_at,0)) updated_at,message_ids_json,receipts_ready
      FROM edges LEFT JOIN scan_backlogs USING(scope_key);`);
    return new Map(rows.map((row) => [row.scope_key, { time: row.last_ts, ids: safeJsonParse(row.message_ids_json, null), checkedAt: row.updated_at, receiptsReady: !!row.receipts_ready }]));
  }

  async function listScanReceipts(scopeKey, from, until) {
    const rows = await read(`SELECT message_id,outcome FROM scan_receipts WHERE scope_key=${sql(scopeKey)} AND message_ts BETWEEN ${sql(from)} AND ${sql(until)};`);
    return new Map(rows.map((row) => [row.message_id, row.outcome]));
  }

  async function settleScan(scopeKey, receipts, edge = null, backlogKey = scopeKey) {
    const statements = receipts.map(({ id, time, outcome }) => `INSERT INTO scan_receipts VALUES(${sql(scopeKey)},${sql(id)},${sql(time)},${sql(outcome)})
      ON CONFLICT(scope_key,message_id) DO UPDATE SET message_ts=excluded.message_ts,outcome=excluded.outcome
      WHERE scan_receipts.outcome NOT IN ('created','merged') OR excluded.outcome IN ('created','merged');`);
    if (edge) statements.push(`INSERT OR REPLACE INTO scan_edges(scope_key,last_ts,message_ids_json,updated_at,receipts_ready)
      VALUES(${sql(scopeKey)},${sql(edge.time)},${sql(JSON.stringify(edge.ids))},${Date.now()},1);`);
    if (backlogKey) statements.push(`DELETE FROM scan_backlogs WHERE scope_key=${sql(backlogKey)};`);
    if (statements.length) await write(statements.join('\n'));
  }

  async function purgeScanReceipts(before) {
    await write(`DELETE FROM scan_receipts WHERE message_ts < ${sql(before)} AND outcome NOT IN ('created','merged');
      DELETE FROM scan_backlogs WHERE scope_key LIKE '%:backfill:%' AND updated_at < ${Date.now() - 7 * 86400_000};`);
  }

  async function getScanBacklog(scopeKey) {
    const [row] = await read(`SELECT data_json FROM scan_backlogs WHERE scope_key=${sql(scopeKey)};`);
    return safeJsonParse(row?.data_json, null);
  }

  async function saveScanBacklog(scopeKey, data) {
    await write(`INSERT OR REPLACE INTO scan_backlogs VALUES(${sql(scopeKey)},${sql(JSON.stringify(data))},${Date.now()});`);
  }

  async function reserveDelivery(id) {
    const [row] = await write(`INSERT OR IGNORE INTO proposal_deliveries(proposal_id,result_json) VALUES(${sql(id)},NULL) RETURNING proposal_id;`);
    return !!row;
  }

  async function getDelivery(id) {
    const [row] = await read(`SELECT result_json FROM proposal_deliveries WHERE proposal_id=${sql(id)};`);
    return row ? { result: safeJsonParse(row.result_json, null) } : null;
  }

  async function saveDelivery(id, result) {
    await write(`UPDATE proposal_deliveries SET result_json=${sql(JSON.stringify(result))} WHERE proposal_id=${sql(id)};`);
  }

  async function clearDelivery(id) {
    await write(`DELETE FROM proposal_deliveries WHERE proposal_id=${sql(id)};`);
  }

  async function saveTrace(trace) {
    if (!trace?.id) return;
    const createdAt = Number(trace.startedAt || Date.now());
    const id = sql(String(trace.id));
    await write(
      `INSERT OR REPLACE INTO run_traces(id,trace_json,created_at) VALUES(${id},${sql(JSON.stringify(trace))},${createdAt});\n`
      + `DELETE FROM run_traces WHERE id NOT IN (SELECT id FROM run_traces ORDER BY created_at DESC LIMIT 40);\n`
      + `DELETE FROM run_trace_items WHERE trace_id NOT IN (SELECT id FROM run_traces);`,
    );
  }


  async function listTraces(limit = 40) {
    const safeLimit = Math.max(1, Math.min(50, Number(limit) || 40));
    const rows = await read(`SELECT trace_json FROM run_traces ORDER BY created_at DESC LIMIT ${safeLimit};`);
    return rows.map((r) => safeJsonParse(r.trace_json, null)).filter(Boolean);
  }

  const hydrateSubscription = (row) => !row ? null : ({
    id: row.id,
    kind: row.kind || 'keyword',
    keyword: row.keyword || '',
    provider: row.provider || 'all',
    chatId: row.chat_id || '',
    chatName: row.chat_name || '',
    enabled: !!row.enabled,
    hitCount: Number(row.hit_count || 0),
    lastHitAt: Number(row.last_hit_at || 0),
    createdAt: Number(row.created_at || 0),
    updatedAt: Number(row.updated_at || 0),
  });

  async function listSubscriptions() {
    const rows = await read('SELECT * FROM subscriptions ORDER BY updated_at DESC, created_at DESC;');
    return rows.map(hydrateSubscription);
  }

  async function upsertSubscription({ id, kind = 'keyword', keyword = '', provider = 'all', chatId = '', chatName = '', enabled = true } = {}) {
    const safeKind = kind === 'chat' ? 'chat' : 'keyword';
    const cleanKeyword = String(keyword || '').trim().slice(0, 80);
    const safeProvider = ['wechat', 'whatsapp'].includes(provider) ? provider : 'all';
    const cleanChatId = String(chatId || '').trim().slice(0, 256);
    const cleanChatName = String(chatName || '').trim().slice(0, 120);
    if (safeKind === 'keyword' && !cleanKeyword) throw new Error('请填写订阅关键词。');
    if (safeKind === 'chat' && !cleanChatId && !cleanChatName) throw new Error('请指定要订阅的会话。');
    const existing = await listSubscriptions();
    const matched = existing.find((item) => (id && item.id === id) || (
      item.kind === safeKind
      && item.provider === safeProvider
      && item.chatId === cleanChatId
      && item.keyword.normalize('NFKC').toLowerCase() === cleanKeyword.normalize('NFKC').toLowerCase()
      && (!cleanChatId || item.chatName === cleanChatName || true)
    ));
    const now = Date.now();
    const nextId = matched?.id || String(id || randomUUID());
    if (matched) {
      await write(
        `UPDATE subscriptions SET keyword=${sql(cleanKeyword || matched.keyword)}, provider=${sql(safeProvider)}, `
        + `chat_id=${sql(cleanChatId)}, chat_name=${sql(cleanChatName || matched.chatName)}, `
        + `enabled=${enabled ? 1 : 0}, updated_at=${now} WHERE id=${sql(nextId)};`,
      );
    } else {
      await write(
        `INSERT INTO subscriptions(id,kind,keyword,provider,chat_id,chat_name,enabled,hit_count,last_hit_at,created_at,updated_at) `
        + `VALUES(${sql(nextId)},${sql(safeKind)},${sql(cleanKeyword)},${sql(safeProvider)},${sql(cleanChatId)},${sql(cleanChatName)},${enabled ? 1 : 0},0,0,${now},${now});`,
      );
    }
    const [row] = await read(`SELECT * FROM subscriptions WHERE id=${sql(nextId)} LIMIT 1;`);
    return hydrateSubscription(row);
  }

  async function toggleSubscription(id, enabled) {
    if (!id) return null;
    await write(`UPDATE subscriptions SET enabled=${enabled ? 1 : 0}, updated_at=${Date.now()} WHERE id=${sql(String(id))};`);
    const [row] = await read(`SELECT * FROM subscriptions WHERE id=${sql(String(id))} LIMIT 1;`);
    return hydrateSubscription(row);
  }

  async function deleteSubscription(id) {
    if (!id) return false;
    await write(`DELETE FROM subscriptions WHERE id=${sql(String(id))};`);
    return true;
  }

  async function recordSubscriptionHits(ids = [], hitAt = Date.now()) {
    const clean = [...new Set((Array.isArray(ids) ? ids : []).filter((id) => typeof id === 'string' && id))];
    if (!clean.length) return;
    const at = Number(hitAt) || Date.now();
    await write(`UPDATE subscriptions SET hit_count=hit_count+1, last_hit_at=MAX(last_hit_at,${at}), updated_at=${Date.now()} WHERE id IN (${clean.map(sql).join(',')});`);
  }

  function hydrateProject(row) {
    if (!row) return null;
    return {
      id: row.id,
      name: row.name,
      client: row.client || '',
      keywords: safeJsonParse(row.keywords_json, []),
      chatKeys: safeJsonParse(row.chat_keys_json, []),
      notes: row.notes || '',
      status: row.status || 'active',
      createdAt: Number(row.created_at || 0),
      updatedAt: Number(row.updated_at || 0),
    };
  }

  async function listProjects() {
    const rows = await read('SELECT * FROM projects ORDER BY updated_at DESC, created_at DESC;');
    return rows.map(hydrateProject);
  }

  async function upsertProject(input = {}) {
    const name = String(input.name || '').trim().slice(0, 80);
    if (!name) throw new Error('请填写项目或客户名称。');
    const client = String(input.client || '').trim().slice(0, 80);
    const notes = String(input.notes || '').trim().slice(0, 800);
    const status = ['active', 'archived'].includes(input.status) ? input.status : 'active';
    const rawKeywords = Array.isArray(input.keywords)
      ? input.keywords
      : String(input.keywords || '').split(/[,，、;\n]+/);
    const keywords = [...new Set(rawKeywords.map((k) => String(k || '').trim().slice(0, 40)).filter(Boolean))].slice(0, 20);
    const chatKeys = [...new Set((Array.isArray(input.chatKeys) ? input.chatKeys : []).map((k) => String(k || '').trim().slice(0, 260)).filter(Boolean))].slice(0, 40);
    const now = Date.now();
    const id = String(input.id || randomUUID()).slice(0, 64);
    const [existing] = await read(`SELECT * FROM projects WHERE id=${sql(id)} LIMIT 1;`);
    if (existing) {
      await write(`UPDATE projects SET name=${sql(name)}, client=${sql(client)}, keywords_json=${sql(JSON.stringify(keywords))}, chat_keys_json=${sql(JSON.stringify(chatKeys))}, notes=${sql(notes)}, status=${sql(status)}, updated_at=${now} WHERE id=${sql(id)};`);
    } else {
      await write(`INSERT INTO projects(id,name,client,keywords_json,chat_keys_json,notes,status,created_at,updated_at) VALUES(${sql(id)},${sql(name)},${sql(client)},${sql(JSON.stringify(keywords))},${sql(JSON.stringify(chatKeys))},${sql(notes)},${sql(status)},${now},${now});`);
    }
    const [saved] = await read(`SELECT * FROM projects WHERE id=${sql(id)} LIMIT 1;`);
    return hydrateProject(saved);
  }

  async function deleteProject(id) {
    if (!id) return false;
    await write(`DELETE FROM projects WHERE id=${sql(String(id))};`);
    return true;
  }

  async function getProjectDossier(id) {
    const [row] = await read(`SELECT * FROM projects WHERE id=${sql(String(id))} LIMIT 1;`);
    const project = hydrateProject(row);
    if (!project) return null;
    const all = await listProposals({ status: 'all', limit: 600 });
    const chatSet = new Set(project.chatKeys);
    const kwLower = project.keywords.map((k) => k.toLowerCase());
    const nameLower = project.name.toLowerCase();
    const clientLower = project.client.toLowerCase();
    const matched = all.filter((p) => {
      const evList = p.evidence || [];
      if (chatSet.size && evList.some((e) => chatSet.has(`${e.provider}:${e.chatId}`))) return true;
      const hay = [
        p.title,
        p.summary,
        p.payload?.dynamicSummary,
        ...evList.map((e) => `${e.chatName || ''} ${e.text || ''}`),
      ].join(' ').toLowerCase();
      if (kwLower.some((kw) => kw.length >= 2 && hay.includes(kw))) return true;
      if (clientLower.length >= 2 && hay.includes(clientLower)) return true;
      return nameLower.length >= 2 && hay.includes(nameLower);
    });
    const active = matched.filter((p) => ['pending', 'progressing', 'approved', 'auto_executed'].includes(p.status));
    const done = matched.filter((p) => ['auto_resolved', 'dismissed'].includes(p.status));
    const awaitingMe = active.filter((p) => p.payload?.radarType === 'missed_reply' || p.payload?.awaitingParty === 'me' || p.kind === 'open_loop');
    const timeline = [];
    const seenMsg = new Set();
    for (const p of matched) {
      for (const ev of p.evidence || []) {
        const key = `${ev.provider}:${ev.chatId}:${ev.id || ev.timestamp}`;
        if (seenMsg.has(key)) continue;
        seenMsg.add(key);
        timeline.push({ ...ev, proposalTitle: p.title, proposalStatus: p.status });
      }
    }
    timeline.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
    return {
      project,
      stats: { total: matched.length, active: active.length, done: done.length, awaitingMe: awaitingMe.length },
      proposals: matched.slice(0, 80),
      timeline: timeline.slice(0, 50),
    };
  }

  async function close() {
    await tail.catch(() => {});
    await Promise.all([rwSession?.close?.(), roSession?.close?.()]);
  }

  return {
    upsertProposals,
    listProposals,
    getProposal,
    readTodoFlow,
    listProposalCatalog,
    proposalCounts,
    workspaceCounts,
    markProposalSeen,
    updateProposal,
    deleteProposal,
    recordIgnoredPattern,
    listIgnoredPatterns,
    saveBriefing,
    appendQaRecord,
    getBriefing,
    listBriefings,
    createBriefingVersion,
    updateBriefingVersion,
    getBriefingVersion,
    listBriefingVersions,
    hideBriefingTask,
    clearFinishedBriefingTasks,
    getWatermark,
    setWatermark,
    hasScanHistory,
    listScanEdges,
    listScanReceipts,
    settleScan,
    purgeScanReceipts,
    getScanBacklog,
    saveScanBacklog,
    reserveDelivery,
    getDelivery,
    saveDelivery,
    clearDelivery,
    saveTrace,
    listTraces,
    listSubscriptions,
    upsertSubscription,
    toggleSubscription,
    deleteSubscription,
    recordSubscriptionHits,
    listProjects,
    upsertProject,
    deleteProject,
    getProjectDossier,
    close,
  };
}

module.exports = { openAssistantStore };
