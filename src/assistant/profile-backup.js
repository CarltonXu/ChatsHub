'use strict';

const SCHEMA_VERSION = 'chatshub.profile.v1';

async function exportProfileBundle({ connectors, assistantStore, modelStore, backupPlans = [] } = {}) {
  const conn = connectors?.status?.() || {};
  const subscriptions = assistantStore?.listSubscriptions ? await assistantStore.listSubscriptions().catch(() => []) : [];
  const projects = assistantStore?.listProjects ? await assistantStore.listProjects().catch(() => []) : [];
  const modelList = modelStore?.list ? modelStore.list() : { models: [] };

  return {
    schema: SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    assistant: {
      autopilot: conn.autopilot !== false,
      autoIntervalMinutes: conn.autoIntervalMinutes || 30,
      initialScanDays: conn.initialScanDays || 3,
      desktopNotify: conn.desktopNotify === true,
      crossChatCloudAllowed: conn.crossChatCloudAllowed === true,
      customPrompt: conn.customPrompt || '',
      blacklist: Array.isArray(conn.blacklist) ? conn.blacklist.map(({ provider, chatId, chatName }) => ({ provider, chatId, chatName })) : [],
      missedReplyRadar: conn.missedReplyRadar || {
        enabled: true,
        mode: 'precision',
        thresholdHours: 2,
        maxAgeHours: 24,
        includeGroupsMentioned: true,
        requirePriorInteraction: true,
        aiVerify: true,
        autoSyncExternal: false,
      },
      briefingSchedule: conn.briefingSchedule
        ? {
            morningEnabled: !!conn.briefingSchedule.morningEnabled,
            morningTime: conn.briefingSchedule.morningTime || '09:00',
            eveningEnabled: !!conn.briefingSchedule.eveningEnabled,
            eveningTime: conn.briefingSchedule.eveningTime || '18:30',
            channels: { ...(conn.briefingSchedule.channels || {}) },
            webhookUrl: conn.briefingSchedule.webhookUrl || '',
            webhookFormat: conn.briefingSchedule.webhookFormat || 'auto',
          }
        : undefined,
    },
    subscriptions: subscriptions.map(({ kind, keyword, provider, chatId, chatName, enabled }) => ({
      kind, keyword, provider, chatId, chatName, enabled: enabled !== false,
    })),
    projects: projects.map(({ name, client, keywords, chatKeys, notes, status }) => ({
      name, client, keywords, chatKeys, notes, status,
    })),
    modelsMeta: (modelList.models || []).map(({ name, type, base, model, protocol, agentKind, agentCommand }) => ({
      name, type, base, model, protocol, ...(agentKind ? { agentKind, agentCommand } : {}),
    })),
    backupPlansMeta: (Array.isArray(backupPlans) ? backupPlans : []).map(({ name, provider, periodMinutes, types, chats }) => ({
      name,
      provider,
      periodMinutes,
      types,
      chatCount: Array.isArray(chats) ? chats.length : 0,
    })),
  };
}

async function importProfileBundle(raw, { connectors, assistantStore } = {}) {
  if (!raw || typeof raw !== 'object' || raw.schema !== SCHEMA_VERSION) {
    throw new Error('配置文件格式无效，请选择 ChatsHub 导出的迁移配置包。');
  }
  const applied = {
    rulesUpdated: false,
    blacklistAdded: 0,
    subscriptionsAdded: 0,
    projectsAdded: 0,
  };
  if (raw.assistant && typeof raw.assistant === 'object' && connectors?.updatePreferences) {
    const a = raw.assistant;
    const beforeBl = new Set((connectors.status()?.blacklist || []).map((b) => b.key));
    connectors.updatePreferences({
      ...(typeof a.autopilot === 'boolean' ? { autopilot: a.autopilot } : {}),
      ...(Number.isInteger(a.autoIntervalMinutes) ? { autoIntervalMinutes: a.autoIntervalMinutes } : {}),
      ...(Number.isInteger(a.initialScanDays) ? { initialScanDays: a.initialScanDays } : {}),
      ...(typeof a.desktopNotify === 'boolean' ? { desktopNotify: a.desktopNotify } : {}),
      ...(typeof a.crossChatCloudAllowed === 'boolean' ? { crossChatCloudAllowed: a.crossChatCloudAllowed } : {}),
      ...(typeof a.customPrompt === 'string' && a.customPrompt.trim() ? { customPrompt: a.customPrompt } : {}),
      ...(Array.isArray(a.blacklist) ? { blacklistAdd: a.blacklist } : {}),
      ...(a.missedReplyRadar && typeof a.missedReplyRadar === 'object' ? { missedReplyRadar: a.missedReplyRadar } : {}),
      ...(a.briefingSchedule && typeof a.briefingSchedule === 'object' ? { briefingSchedule: a.briefingSchedule } : {}),
    });
    const afterBl = connectors.status()?.blacklist || [];
    applied.blacklistAdded = afterBl.filter((b) => !beforeBl.has(b.key)).length;
    applied.rulesUpdated = true;
  }
  if (Array.isArray(raw.subscriptions) && assistantStore?.upsertSubscription) {
    for (const sub of raw.subscriptions.slice(0, 100)) {
      if (!sub || (!sub.keyword && !sub.chatId)) continue;
      await assistantStore.upsertSubscription(sub).catch(() => {});
      applied.subscriptionsAdded++;
    }
  }
  if (Array.isArray(raw.projects) && assistantStore?.upsertProject) {
    const existingNames = new Set((await assistantStore.listProjects().catch(() => [])).map((p) => p.name));
    for (const proj of raw.projects.slice(0, 100)) {
      if (!proj?.name || existingNames.has(proj.name)) continue;
      await assistantStore.upsertProject(proj).catch(() => {});
      existingNames.add(proj.name);
      applied.projectsAdded++;
    }
  }
  return { ok: true, applied };
}

module.exports = {
  SCHEMA_VERSION,
  exportProfileBundle,
  importProfileBundle,
};
