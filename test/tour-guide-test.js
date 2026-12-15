'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const {
  STORAGE_KEY,
  buildGuideCatalog,
  resolveStepTarget,
  computePopoverLayout,
} = require('../renderer/tour-guide-ui');

test('guide catalog covers all 8 required guides with why/goal explanations and valid HTML target selectors', () => {
  const catalog = buildGuideCatalog();
  assert.deepEqual(
    catalog.map((g) => g.id),
    ['sources', 'models', 'backup', 'wechatBot', 'agentApi', 'storage', 'chats', 'assistant'],
  );

  const html = fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');
  const assertSelectorPresentInHtml = (selector) => {
    const idMatches = [...String(selector).matchAll(/#([A-Za-z0-9_-]+)/g)].map((m) => m[1]);
    for (const id of idMatches) {
      assert.ok(html.includes(`id="${id}"`), `Expected id="${id}" from selector "${selector}" in renderer/index.html`);
    }
    const classMatches = [...String(selector).matchAll(/\.([A-Za-z0-9_-]+)/g)].map((m) => m[1]);
    for (const cls of classMatches) {
      assert.ok(html.includes(cls), `Expected class "${cls}" from selector "${selector}" in renderer/index.html`);
    }
    const attrMatches = [...String(selector).matchAll(/\[([A-Za-z0-9_-]+)=["']([^"']+)["']\]/g)];
    for (const [, attr, val] of attrMatches) {
      assert.ok(html.includes(`${attr}="${val}"`), `Expected [${attr}="${val}"] from selector "${selector}" in renderer/index.html`);
    }
  };

  for (const guide of catalog) {
    assert.ok(guide.question.startsWith('如何') && guide.question.endsWith('？'));
    assert.ok(guide.benefit.length >= 10);
    assert.ok(guide.steps.length >= 3);
    for (const step of guide.steps) {
      assert.ok(step.title, `${guide.id}: missing step title`);
      assert.ok(step.why && step.why.length >= 8, `${guide.id} / ${step.title}: missing why explanation`);
      assert.ok(step.body && step.body.length >= 12, `${guide.id} / ${step.title}: missing body`);
      assert.ok(step.goal && step.goal.length >= 8, `${guide.id} / ${step.title}: missing goal explanation`);
      assert.equal(typeof step.prepare, 'function', `${guide.id} / ${step.title}: missing prepare hook`);
      assert.ok(step.target, `${guide.id} / ${step.title}: missing target`);
      assertSelectorPresentInHtml(step.target);
      if (step.fallbackTarget) assertSelectorPresentInHtml(step.fallbackTarget);
      if (step.altFallbackTarget) assertSelectorPresentInHtml(step.altFallbackTarget);
    }
  }
});

test('computePopoverLayout keeps coachmark within viewport and picks non-overlapping sides', () => {
  const bottom = computePopoverLayout({ top: 100, left: 120, right: 320, bottom: 160, width: 200, height: 60 }, { width: 360, height: 240 }, { width: 1200, height: 800 });
  assert.equal(bottom.placement, 'bottom');
  assert.ok(bottom.top >= 170);

  const top = computePopoverLayout({ top: 600, left: 200, right: 420, bottom: 760, width: 220, height: 160 }, { width: 360, height: 240 }, { width: 1200, height: 800 });
  assert.equal(top.placement, 'top');
  assert.ok(top.top + 240 <= 600);

  const centered = computePopoverLayout(null, { width: 360, height: 240 }, { width: 1200, height: 800 });
  assert.equal(centered.placement, 'center');
});

test('resolveStepTarget falls back automatically when primary target is hidden', () => {
  const hiddenPrimary = { hidden: true, closest: () => null, getBoundingClientRect: () => ({ width: 0, height: 0 }) };
  const visibleFallback = { hidden: false, closest: () => null, getBoundingClientRect: () => ({ width: 140, height: 40 }) };
  const originalDoc = global.document;
  global.document = {
    querySelector: (sel) => (sel === '#primary' ? hiddenPrimary : sel === '#fallback' ? visibleFallback : null),
  };
  try {
    const resolved = resolveStepTarget({ target: '#primary', fallbackTarget: '#fallback' });
    assert.equal(resolved.element, visibleFallback);
    assert.equal(resolved.usedFallback, true);
  } finally {
    global.document = originalDoc;
  }
});

test('tour-guide-ui opens question menu, switches views across steps, tracks completion, and supports skip', async () => {
  const source = fs.readFileSync(require.resolve('../renderer/tour-guide-ui'), 'utf8');

  function makeNode(tag = 'div', cls = '') {
    const classes = new Set(cls ? cls.split(/\s+/).filter(Boolean) : []);
    const node = {
      tagName: tag.toUpperCase(),
      get className() { return [...classes].join(' '); },
      set className(v) { classes.clear(); for (const c of String(v || '').split(/\s+/).filter(Boolean)) classes.add(c); },
      hidden: false,
      disabled: false,
      textContent: '',
      children: [],
      attrs: {},
      dataset: {},
      style: {},
      scrolledIntoView: false,
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return this.attrs[k] ?? null; },
      scrollIntoView() { this.scrolledIntoView = true; },
      closest() { return null; },
      contains(target) { return target === node || this.children.some((c) => c.contains?.(target)); },
      getBoundingClientRect() { return { top: 80, left: 160, right: 440, bottom: 150, width: 280, height: 70 }; },
      append(...items) {
        for (const it of items) {
          if (!it) continue;
          if (it.tagName === 'FRAGMENT') this.append(...it.children);
          else this.children.push(it);
        }
      },
      replaceChildren(...items) { this.children = []; this.append(...items); },
      classList: {
        add: (...names) => names.forEach((n) => classes.add(n)),
        remove: (...names) => names.forEach((n) => classes.delete(n)),
        contains: (n) => classes.has(n),
      },
    };
    return node;
  }

  const byId = new Map();
  const idNode = (id) => {
    if (!byId.has(id)) { const n = makeNode('div'); n.id = id; byId.set(id, n); }
    return byId.get(id);
  };
  for (const id of [
    'btnGuideMenu', 'guideMenuDot', 'tourGuideMenu', 'tourGuideMenuBody', 'tourGuideMenuProgress', 'btnTourGuideMenuClose',
    'tourSpotlightRoot', 'tourSpotlightRing', 'tourCoachmark', 'tourCoachKicker', 'tourCoachProgress', 'tourCoachTitle',
    'tourCoachWhy', 'tourCoachGoal', 'tourCoachBody', 'tourCoachFallbackNote', 'tourCoachDots',
    'btnTourCoachPrev', 'btnTourCoachNext', 'btnTourCoachSkip', 'btnTourCoachClose',
    'btnNewSummaryModel', 'modelConnectionsTitle', 'aiTopologyCard', 'storageAIConfigTitle',
  ]) idNode(id);
  idNode('tourGuideMenu').hidden = true;
  idNode('tourSpotlightRoot').hidden = true;

  const settingsClicks = [];
  const switchedPages = [];
  const docListeners = new Map();
  const storageMap = new Map();
  const windowObj = {
    innerWidth: 1280,
    innerHeight: 860,
    localStorage: {
      getItem: (k) => storageMap.get(k) ?? null,
      setItem: (k, v) => storageMap.set(k, v),
    },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    addEventListener: () => {},
  };
  const docObj = {
    getElementById: (id) => idNode(id),
    createElement: (tag) => makeNode(tag),
    createDocumentFragment: () => makeNode('fragment'),
    querySelector: (sel) => {
      const m = sel.match(/^\[data-setting="([^"]+)"\]$/);
      if (m) return { click: () => settingsClicks.push(m[1]) };
      if (sel.startsWith('#')) return idNode(sel.slice(1));
      return idNode('btnNewSummaryModel');
    },
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
  };

  vm.runInNewContext(source, {
    window: windowObj,
    document: docObj,
    globalThis: { window: windowObj },
    navigator: { platform: 'MacIntel' },
    requestAnimationFrame: (fn) => fn(),
    setTimeout,
  });

  const controller = windowObj.ChatsHubTourGuide.init({
    switchPage: (page, opts) => switchedPages.push({ page, opts }),
  });

  assert.equal(idNode('guideMenuDot').hidden, false);
  idNode('btnGuideMenu').onclick({ stopPropagation() {} });
  assert.equal(idNode('tourGuideMenu').hidden, false);
  assert.equal(idNode('guideMenuDot').hidden, true);
  assert.equal(idNode('tourGuideMenuProgress').textContent, '已掌握 0 / 8 项');

  const collectMenuItems = (node) => [
    ...(node.dataset?.guideId ? [node] : []),
    ...(node.children || []).flatMap(collectMenuItems),
  ];
  const items = collectMenuItems(idNode('tourGuideMenuBody'));
  assert.equal(items.length, 8);

  const modelsItem = items.find((i) => i.dataset.guideId === 'models');
  modelsItem.onclick();
  await new Promise(setImmediate);

  assert.equal(idNode('tourGuideMenu').hidden, true);
  assert.equal(idNode('tourSpotlightRoot').hidden, false);
  assert.equal(switchedPages[0].page, 'settings');
  assert.equal(settingsClicks[0], 'models');
  assert.equal(idNode('tourCoachProgress').textContent, '第 1 / 4 步');
  assert.ok(idNode('tourCoachWhy').textContent.length > 5);
  assert.ok(idNode('tourCoachGoal').textContent.length > 5);
  assert.equal(idNode('btnTourCoachPrev').disabled, true);
  assert.equal(idNode('btnNewSummaryModel').scrolledIntoView, true);

  // Advance to step 4 and complete tour
  idNode('btnTourCoachNext').onclick();
  await new Promise(setImmediate);
  assert.equal(idNode('tourCoachProgress').textContent, '第 2 / 4 步');
  idNode('btnTourCoachPrev').onclick();
  await new Promise(setImmediate);
  assert.equal(idNode('tourCoachProgress').textContent, '第 1 / 4 步');
  idNode('btnTourCoachNext').onclick();
  await new Promise(setImmediate);
  idNode('btnTourCoachNext').onclick();
  await new Promise(setImmediate);
  idNode('btnTourCoachNext').onclick();
  await new Promise(setImmediate);
  assert.equal(idNode('tourCoachProgress').textContent, '第 4 / 4 步');
  assert.equal(idNode('btnTourCoachNext').textContent, '完成引导');

  idNode('btnTourCoachNext').onclick();
  assert.equal(idNode('tourSpotlightRoot').hidden, true);
  const saved = JSON.parse(storageMap.get(STORAGE_KEY));
  assert.deepEqual(saved.completedIds, ['models']);
  assert.equal(saved.menuOpened, true);

  // Reopen menu and confirm progress reflects completion
  controller.openMenu();
  assert.equal(idNode('tourGuideMenuProgress').textContent, '已掌握 1 / 8 项');

  // Escape stops an active skipped tour without marking it completed
  await controller.startTour('sources');
  assert.equal(idNode('tourSpotlightRoot').hidden, false);
  for (const fn of docListeners.get('keydown') || []) fn({ key: 'Escape', preventDefault() {} });
  assert.equal(idNode('tourSpotlightRoot').hidden, true);
  assert.deepEqual(JSON.parse(storageMap.get(STORAGE_KEY)).completedIds, ['models']);
});
