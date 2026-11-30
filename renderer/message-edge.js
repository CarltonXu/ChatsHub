'use strict';

const threadDayFormatter = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: 'long', day: 'numeric', weekday: 'short',
});
const threadDayLabel = (date) => date && Number.isFinite(+date) ? threadDayFormatter.format(date) : '';
const threadClockFormatter = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const threadClockLabel = (date) => date && Number.isFinite(+date) ? threadClockFormatter.format(date) : '';

function syncMessageDays(stack) {
  let previousDay = '', separator = null;
  for (const row of [...stack.children]) {
    if (row.className === 'message-day') {
      if (separator) separator.remove();
      separator = row;
      continue;
    }
    const timestamp = Number(row.dataset.timestamp);
    const day = !row.hidden && timestamp > 0 ? threadDayLabel(new Date(timestamp * 1000)) : '';
    if (day && day !== previousDay) {
      if (!separator) {
        separator = document.createElement('div');
        separator.className = 'message-day';
        stack.insertBefore(separator, row);
      }
      if (separator.textContent !== day) separator.textContent = day;
    } else if (separator) separator.remove();
    separator = null;
    if (day) previousDay = day;
  }
  separator?.remove();
}

// The viewport can stay the same size while an image, video or font expands
// the message stack. Observe both, and keep the newest edge only while followed.
function bindLatestMessageEdge(viewport, stack, onUpdate, canResume = () => true) {
  let following = false, alignedTop = 0;
  const bottom = () => Math.max(0, viewport.scrollHeight - viewport.clientHeight);
  const sync = () => {
    if (following && viewport.clientHeight > 0) {
      alignedTop = bottom();
      viewport.scrollTop = alignedTop;
    }
    onUpdate();
  };
  const pause = () => { following = false; };
  viewport.addEventListener('scroll', () => {
    if (!viewport.clientHeight) return;
    const end = bottom();
    if (following && viewport.scrollTop < Math.min(alignedTop, end) - 2) pause();
    else if (!following && canResume() && end - viewport.scrollTop <= 2) {
      following = true; alignedTop = end;
    }
  }, { passive: true });
  viewport.addEventListener('wheel', e => { if (e.deltaY < 0) pause(); }, { passive: true });
  viewport.addEventListener('keydown', e => {
    if (['ArrowUp','PageUp','Home'].includes(e.key) || (e.key === ' ' && e.shiftKey)) pause();
  });
  if (typeof ResizeObserver === 'function') {
    const observer = new ResizeObserver(sync);
    observer.observe(viewport); observer.observe(stack);
  }
  return { follow() { following = true; sync(); }, pause, sync };
}

if (typeof module !== 'undefined') module.exports = { bindLatestMessageEdge, threadDayLabel, threadClockLabel, syncMessageDays };
