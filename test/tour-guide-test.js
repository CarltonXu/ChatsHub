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

test('guide catalog covers 9 end-to-end walkthroughs with >= 5 steps each and valid HTML target selectors', () => {
  const catalog = buildGuideCatalog();
  assert.deepEqual(
    catalog.map((g) => g.id),
    ['wechat', 'whatsapp', 'models', 'backup', 'wechatBot', 'agentApi', 'chats', 'assistant', 'storage'],
  );

  const html = fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '../renderer/styles.css'), 'utf8');
  assert.ok(!html.includes('tour-why-goal'), 'Legacy verbose why/goal container should be removed from renderer/index.html');
  assert.ok(html.includes('id="tourCoachDots"'));
  assert.ok(html.includes('id="tourCoachTip"'));
  assert.ok(html.includes('id="tourCoachProgressBar"'));
  assert.match(css, /\.tour-step-dot\s*\{[^}]*min-height:\s*0/, '.tour-step-dot button must reset global button min-height');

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
    assert.ok(guide.steps.length >= 5, `${guide.id}: expected end-to-end depth (>= 5 steps), got ${guide.steps.length}`);
    for (const step of guide.steps) {
      assert.ok(step.title, `${guide.id}: missing step title`);
      assert.ok(step.body && step.body.length >= 16, `${guide.id} / ${step.title}: missing concise body`);
      assert.equal(step.why, undefined, `${guide.id} / ${step.title}: should not expose explicit why box`);
      assert.equal(step.goal, undefined, `${guide.id} / ${step.title}: should not expose explicit goal box`);
      assert.equal(typeof step.prepare, 'function', `${guide.id} / ${step.title}: missing prepare hook`);
      assert.ok(step.target, `${guide.id} / ${step.title}: missing target`);
      assertSelectorPresentInHtml(step.target);
      if (step.fallbackTarget) assertSelectorPresentInHtml(step.fallbackTarget);
      if (step.altFallbackTarget) assertSelectorPresentInHtml(step.altFallbackTarget);
    }
  }
});

test('computePopoverLayout keeps coachmark within viewport and picks non-overlapping sides', () => {
  const bottom = computePopoverLayout({ top: 100, left: 120, right: 320, bottom: 160, width: 200, height: 60 }, { width: 358, height: 220 }, { width: 1200, height: 800 });
  assert.equal(bottom.placement, 'bottom');
  assert.ok(bottom.top >= 170);

  const top = computePopoverLayout({ top: 600, left: 200, right: 420, bottom: 760, width: 220, height: 160 }, { width: 358, height: 220 }, { width: 1200, height: 800 });
  assert.equal(top.placement, 'top');
  assert.ok(top.top + 220 <= 600);

  const centered = computePopoverLayout(null, { width: 358, height: 220 }, { width: 1200, height: 800 });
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

test('tour-guide-ui opens compact menu, expands sub-panels end-to-end, jumps via dots, and supports advanceOnClick', async () => {
  const source = fs.readFileSync(require.resolve('../renderer/tour-guide-ui'), 'utf8');

  function makeNode(tag = 'div', cls = '') {
    const classes = new Set(cls ? cls.split(/\s+/).filter(Boolean) : []);
    const listeners = new Map();
    const node = {
      tagName: tag.toUpperCase(),
      get className() { return [...classes].join(' '); },
      set className(v) { classes.clear(); for (const c of String(v || '').split(/\s+/).filter(Boolean)) classes.add(c); },
      hidden: false,
      disabled: false,
      textContent: '',
      value: '',
      children: [],
      parentNode: null,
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
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        const arr = listeners.get(type);
        if (!arr) return;
        const idx = arr.indexOf(fn);
        if (idx >= 0) arr.splice(idx, 1);
      },
      click() {
        if (typeof this.onclick === 'function') this.onclick();
        for (const fn of [...(listeners.get('click') || [])]) fn();
      },
      append(...items) {
        for (const it of items) {
          if (!it) continue;
          if (it.tagName === 'FRAGMENT') this.append(...it.children);
          else {
            it.parentNode = node;
            this.children.push(it);
          }
        }
      },
      appendChild(it) {
        this.append(it);
        return it;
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
    'btnGuideMenu', 'guideMenuDot', 'tourGuideMenu', 'tourGuideMenuBody', 'tourGuideMenuProgress', 'tourGuideMenuBar', 'btnTourGuideMenuClose',
    'tourSpotlightRoot', 'tourSpotlightRing', 'tourCoachmark', 'tourCoachKicker', 'tourCoachProgress', 'tourCoachProgressBar',
    'tourCoachTitle', 'tourCoachBody', 'tourCoachTip', 'tourCoachFallbackNote', 'tourCoachDots',
    'btnTourCoachPrev', 'btnTourCoachNext', 'btnTourCoachSkip', 'btnTourCoachClose',
    'btnNewSummaryModel', 'btnCloseModelEditor', 'modelEditor', 'modelType', 'modelKeyLabel', 'btnModelCatalog',
    'btnTestSummaryModel', 'aiTopologyCard', 'storageAiForm',
    'setupWx', 'addedWx', 'wxConfig', 'backToSources', 'sourceFlow',
  ]) idNode(id);
  idNode('tourGuideMenu').hidden = true;
  idNode('tourSpotlightRoot').hidden = true;
  idNode('modelEditor').hidden = true;
  idNode('addedWx').hidden = true;
  idNode('wxConfig').hidden = true;
  idNode('sourceFlow').hidden = true;
  idNode('btnNewSummaryModel').onclick = () => { idNode('modelEditor').hidden = false; };
  idNode('btnCloseModelEditor').onclick = () => { idNode('modelEditor').hidden = true; };
  idNode('setupWx').onclick = () => { idNode('wxConfig').hidden = false; };

  const settingsClicks = [];
  const switchedPages = [];
  const docListeners = new Map();
  const storageMap = new Map();
  const bodyNode = makeNode('body');
  bodyNode.append(idNode('tourSpotlightRoot'));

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
    body: bodyNode,
    getElementById: (id) => idNode(id),
    createElement: (tag) => makeNode(tag),
    createDocumentFragment: () => makeNode('fragment'),
    querySelector: (sel) => {
      const m = sel.match(/^\[data-setting="([^"]+)"\]$/);
      if (m) return { click: () => settingsClicks.push(m[1]) };
      if (sel === 'dialog[open]') return null;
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
  assert.equal(idNode('tourGuideMenuProgress').textContent, '0 / 9');

  const collectMenuItems = (node) => [
    ...(node.dataset?.guideId ? [node] : []),
    ...(node.children || []).flatMap(collectMenuItems),
  ];
  const items = collectMenuItems(idNode('tourGuideMenuBody'));
  assert.equal(items.length, 9);

  const modelsItem = items.find((i) => i.dataset.guideId === 'models');
  modelsItem.onclick();
  await new Promise(setImmediate);

  assert.equal(idNode('tourGuideMenu').hidden, true);
  assert.equal(idNode('tourSpotlightRoot').hidden, false);
  assert.equal(switchedPages[0].page, 'settings');
  assert.equal(settingsClicks[0], 'models');
  assert.equal(idNode('tourCoachProgress').textContent, '1 / 7');
  assert.equal(idNode('tourCoachTip').hidden, true);
  assert.equal(idNode('btnTourCoachPrev').disabled, true);
  assert.equal(idNode('btnNewSummaryModel').scrolledIntoView, true);

  // Step 2 automatically opens #modelEditor so user sees actual form controls
  idNode('btnTourCoachNext').onclick();
  await new Promise(setImmediate);
  assert.equal(idNode('tourCoachProgress').textContent, '2 / 7');
  assert.equal(idNode('modelEditor').hidden, false);

  // Step 3 shows tip callout concisely
  idNode('btnTourCoachNext').onclick();
  await new Promise(setImmediate);
  assert.equal(idNode('tourCoachProgress').textContent, '3 / 7');
  assert.equal(idNode('tourCoachTip').hidden, false);

  // Click step dot 7 directly and finish
  const dots = idNode('tourCoachDots').children;
  assert.equal(dots.length, 7);
  dots[6].onclick();
  await new Promise(setImmediate);
  assert.equal(idNode('tourCoachProgress').textContent, '7 / 7');
  assert.equal(idNode('btnTourCoachNext').textContent, '完成');
  assert.equal(idNode('modelEditor').hidden, true, 'Empty auto-opened model editor collapses cleanly on topology/routing steps');

  idNode('btnTourCoachNext').onclick();
  assert.equal(idNode('tourSpotlightRoot').hidden, true);
  const saved = JSON.parse(storageMap.get(STORAGE_KEY));
  assert.deepEqual(saved.completedIds, ['models']);
  assert.equal(saved.menuOpened, true);

  // Reopen menu and verify updated progress meter
  controller.openMenu();
  assert.equal(idNode('tourGuideMenuProgress').textContent, '1 / 9');
  assert.equal(idNode('tourGuideMenuBar').style.width, '11%');

  // Test advanceOnClick in wechat walkthrough: clicking #setupWx opens #wxConfig and advances to step 2
  // Also verify suppressFallbackNote avoids showing fallback warning when #addedWx is the active entry card
  idNode('setupWx').hidden = true;
  idNode('addedWx').hidden = false;
  await controller.startTour('wechat');
  assert.equal(idNode('tourCoachProgress').textContent, '1 / 6');
  assert.equal(idNode('tourCoachFallbackNote').hidden, true);
  idNode('setupWx').hidden = false;
  idNode('addedWx').hidden = true;
  await controller.startTour('wechat');
  idNode('setupWx').click();
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(idNode('wxConfig').hidden, false);
  assert.equal(idNode('tourCoachProgress').textContent, '2 / 6');

  // Escape stops without marking completed
  for (const fn of docListeners.get('keydown') || []) fn({ key: 'Escape', preventDefault() {} });
  assert.equal(idNode('tourSpotlightRoot').hidden, true);
  assert.deepEqual(JSON.parse(storageMap.get(STORAGE_KEY)).completedIds, ['models']);
});
