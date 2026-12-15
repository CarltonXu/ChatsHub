'use strict';

function localDayKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function parseClockMinutes(clock, fallback = 9 * 60) {
  const m = String(clock || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return fallback;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) return fallback;
  return hh * 60 + mm;
}

function isBriefingSlotDue(slot, schedule, nowDate = new Date(), lastSentTs = 0) {
  if (!schedule || (slot !== 'morning' && slot !== 'evening')) return false;
  const enabled = slot === 'morning' ? schedule.morningEnabled === true : schedule.eveningEnabled === true;
  if (!enabled) return false;
  const dayKey = localDayKey(nowDate);
  if (lastSentTs > 0 && localDayKey(new Date(lastSentTs * 1000)) === dayKey) {
    return false;
  }
  const targetMinutes = parseClockMinutes(
    slot === 'morning' ? schedule.morningTime : schedule.eveningTime,
    slot === 'morning' ? 9 * 60 : 18 * 60 + 30,
  );
  const currentMinutes = nowDate.getHours() * 60 + nowDate.getMinutes();
  if (currentMinutes < targetMinutes) return false;
  // Catch up within 6 hours (and avoid firing morning slot once evening slot has already arrived)
  if (currentMinutes - targetMinutes > 6 * 60) return false;
  if (slot === 'morning' && schedule.eveningEnabled === true) {
    const eveningMin = parseClockMinutes(schedule.eveningTime, 18 * 60 + 30);
    if (eveningMin > targetMinutes && currentMinutes >= eveningMin) return false;
  }
  return true;
}

function createBriefingScheduler({
  assistantStore,
  connectors,
  generateSlotBriefing,
  deliverDesktop,
  deliverWechatBot,
  deliverWebhook,
  intervalMs = 30_000,
  clock = () => new Date(),
} = {}) {
  let timer = null;
  let running = false;

  const watermarkKey = (slot) => `briefing_slot_${slot}_sent_v1`;

  async function runSlot(slot, { manual = false, nowDate = clock() } = {}) {
    if (running && !manual) return { ok: false, busy: true };
    running = true;
    const dayKey = localDayKey(nowDate);
    const label = slot === 'morning' ? '早报' : '晚报';
    try {
      const result = await generateSlotBriefing({
        slot,
        dayKey,
        triggerSource: manual ? `manual:${slot}` : `schedule:${slot}`,
      });
      if (!result?.ok) return { ok: false, error: result?.error || `生成${label}失败` };
      const digestMarkdown = String(result.digestMarkdown || result.briefing?.digestMarkdown || '').trim();
      const title = `${dayKey} ChatsHub ${label}`;
      if (!manual && assistantStore?.setWatermark) {
        await assistantStore.setWatermark(watermarkKey(slot), Math.floor(nowDate.getTime() / 1000)).catch(() => {});
      }
      const schedule = connectors?.status?.()?.briefingSchedule || {};
      const channels = schedule.channels || {};
      const deliveries = {};
      if (channels.desktop && typeof deliverDesktop === 'function') {
        deliveries.desktop = await Promise.resolve(deliverDesktop({ slot, title, body: digestMarkdown })).catch((e) => ({ ok: false, error: e?.message }));
      }
      if (channels.wechatBot && typeof deliverWechatBot === 'function') {
        deliveries.wechatBot = await Promise.resolve(deliverWechatBot({ slot, title, text: digestMarkdown })).catch((e) => ({ ok: false, error: e?.message }));
      }
      if (channels.webhook && schedule.webhookUrl && typeof deliverWebhook === 'function') {
        deliveries.webhook = await Promise.resolve(deliverWebhook({ slot, title, markdown: digestMarkdown })).catch((e) => ({ ok: false, error: e?.message }));
      }
      return { ok: true, slot, dayKey, briefing: result.briefing, deliveries };
    } finally {
      running = false;
    }
  }

  async function tick(nowDate = clock()) {
    if (running) return null;
    const schedule = connectors?.status?.()?.briefingSchedule;
    if (!schedule || (!schedule.morningEnabled && !schedule.eveningEnabled)) return null;
    for (const slot of ['morning', 'evening']) {
      const lastSentTs = assistantStore?.getWatermark
        ? await assistantStore.getWatermark(watermarkKey(slot)).catch(() => 0)
        : 0;
      if (isBriefingSlotDue(slot, schedule, nowDate, lastSentTs)) {
        return runSlot(slot, { manual: false, nowDate });
      }
    }
    return null;
  }

  function start() {
    stop();
    timer = setInterval(() => {
      void tick().catch(() => {});
    }, Math.max(10_000, intervalMs));
    timer.unref?.();
    const warmup = setTimeout(() => {
      void tick().catch(() => {});
    }, 18_000);
    warmup.unref?.();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return { start, stop, tick, runSlot };
}

module.exports = {
  localDayKey,
  parseClockMinutes,
  isBriefingSlotDue,
  createBriefingScheduler,
};
