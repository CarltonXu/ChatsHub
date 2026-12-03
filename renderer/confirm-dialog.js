/* confirm-dialog.js — 共用确认弹窗与全局快捷键 */
'use strict';

window.confirmAction = ({ title = '确认操作', message = '', detail = '', confirmText = '确定', cancelText = '取消', danger = false } = {}) => {
  const dialog = $('confirmDialog');
  if (!dialog?.showModal) return Promise.resolve(Boolean(globalThis.confirm?.(message || title)));
  const titleEl = $('confirmTitle'), msgEl = $('confirmMessage'), detailEl = $('confirmDetail');
  const okBtn = $('confirmOk'), cancelBtn = $('confirmCancel'), closeBtn = $('confirmClose');
  titleEl.textContent = title;
  msgEl.textContent = message;
  detailEl.textContent = detail;
  detailEl.hidden = !detail;
  okBtn.textContent = confirmText;
  cancelBtn.textContent = cancelText;
  okBtn.classList.toggle('danger', !!danger);
  const previousFocus = document.activeElement;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      closeBtn.removeEventListener('click', onCancel);
      dialog.removeEventListener('cancel', onCancel);
      dialog.removeEventListener('close', onClose);
      if (dialog.open) dialog.close();
      previousFocus?.focus?.({ preventScroll: true });
      resolve(result);
    };
    const onOk = () => finish(true);
    const onCancel = (e) => { e?.preventDefault?.(); finish(false); };
    const onClose = () => finish(false);
    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    closeBtn.addEventListener('click', onCancel);
    dialog.addEventListener('cancel', onCancel);
    dialog.addEventListener('close', onClose);
    dialog.showModal();
    (danger ? cancelBtn : okBtn).focus();
  });
};

window.bindGlobalShortcuts = ({ getCurrentPage, switchPage }) => {
  document.addEventListener('keydown', (e) => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
    const key = e.key.toLowerCase();
    if (key === 'k') {
      e.preventDefault();
      const activeDialog = document.querySelector('dialog[open]');
      if (activeDialog && activeDialog.id !== 'unifiedSearchDialog') activeDialog.close();
      if ($('unifiedSearchDialog')?.open) {
        $('unifiedSearchDialog').close();
      } else {
        const page = getCurrentPage();
        const defaultSource = page === 'chats' && !$('wxWorkspace').hidden ? 'wechat' : page === 'chats' ? 'whatsapp' : 'all';
        window.openUnifiedSearch?.(defaultSource);
      }
      return;
    }
    if (document.querySelector('dialog[open]')) return;
    if (key === 'f' && getCurrentPage() === 'chats') {
      e.preventDefault();
      const isWx = !$('wxWorkspace').hidden;
      const msgTrigger = $(isWx ? 'wxMessageSearch' : 'messageSearch');
      const chatInput = $(isWx ? 'wxChatSearch' : 'chatSearch');
      if (msgTrigger && !msgTrigger.disabled && !msgTrigger.closest('[hidden]')) {
        if (msgTrigger.tagName === 'BUTTON' || typeof msgTrigger.click === 'function') msgTrigger.click();
        else { msgTrigger.focus(); msgTrigger.select?.(); }
      } else {
        chatInput?.focus();
        chatInput?.select?.();
      }
      return;
    }
    const pageByDigit = { '1': 'chats', '2': 'storage', '3': 'tasks', '4': 'api', '5': 'logs', '6': 'settings' };
    if (pageByDigit[key]) {
      e.preventDefault();
      switchPage(pageByDigit[key]);
    }
  });
};
