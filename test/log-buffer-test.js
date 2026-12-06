'use strict';
const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const {createLogBuffer} = require('../src/shared/log-buffer');

test('details are chronological, deduplicated, and cannot evict key events', () => {
  let time = 0;
  const buffer=createLogBuffer({normalLimit:3,detailLimit:2,now:()=>time});
  buffer.append('API 已启动');
  assert.equal(buffer.append('探测 t1',{detail:true,key:'探测'}),true);
  assert.equal(buffer.append('探测 t2',{detail:true,key:'探测'}),false);
  time=6000;
  buffer.append('探测 t3',{detail:true,key:'探测'});
  buffer.append('WhatsApp 已连接');
  buffer.append('读取耗时',{detail:true});
  assert.deepEqual(buffer.snapshot(),{
    lines:['API 已启动','WhatsApp 已连接'],
    detailedLines:['API 已启动','探测 t3','WhatsApp 已连接','读取耗时'],
  });
  buffer.clear();
  assert.deepEqual(buffer.snapshot(),{lines:[],detailedLines:[]});
  assert.equal(buffer.append('读取耗时',{detail:true}),true);
});

test('the log page shows key events first and retains detail for the explicit toggle', () => {
  const html=fs.readFileSync(require.resolve('../renderer/index.html'),'utf8');
  assert.match(html,/<input id="logShowDetails" type="checkbox">显示诊断细节/);
  const source=fs.readFileSync(require.resolve('../renderer/renderer.js'),'utf8');
  const ids={'logShowDetails':{checked:false},'connectionLogPreview':{replaceChildren(...rows){this.rows=rows;}}};
  const logView={scrollTop:1,scrollHeight:20};
  const context=vm.createContext({$:id=>ids[id],currentPage:'logs',logAutoScroll:true,logView,logRevision:-1,logLines:[],detailedLogLines:[],document:{createElement:()=>({})}});
  vm.runInContext(source.slice(source.indexOf('function updateLogText()'),source.indexOf('// ---- 事件绑定')),context);
  context.renderLogs({revision:1,lines:['[wa] 已连接'],detailedLines:['[wa] 已连接','[诊断] [wa] 连接诊断 #1']});
  assert.equal(logView.textContent,'[wa] 已连接');
  ids.logShowDetails.checked=true; context.updateLogText();
  assert.match(logView.textContent,/连接诊断/);
  assert.deepEqual(ids.connectionLogPreview.rows.map((row)=>row.textContent),['[wa] 已连接']);
  assert.equal(logView.scrollTop,20);
});

test('structured log filters match module, severity, keyword and update count summary', () => {
  const source=fs.readFileSync(require.resolve('../renderer/renderer.js'),'utf8');
  const makeNode = () => {
    const children = [];
    return {
      hidden: false, textContent: '', title: '', dataset: {}, scrollTop: 0, scrollHeight: 80,
      get children() { return children; },
      append(...items) { children.push(...items); },
      replaceChildren(...items) { children.splice(0, children.length, ...items); },
    };
  };
  const structuredList = makeNode();
  const emptyState = makeNode();
  const ids = {
    logShowDetails: { checked: true },
    logSearchInput: { value: '' },
    logModuleFilter: { value: '' },
    logLevelFilter: { value: '' },
    logCountMeta: makeNode(),
    logEnvMeta: makeNode(),
    logConnMeta: makeNode(),
    logPathMeta: makeNode(),
    logStructuredList: structuredList,
    logEmptyState: emptyState,
    logEmptyTitle: makeNode(),
    logEmptyHint: makeNode(),
    connectionLogPreview: makeNode(),
  };
  const logView = { scrollTop: 0, scrollHeight: 40, hidden: false, textContent: '' };
  const context = vm.createContext({
    $: id => ids[id],
    currentPage: 'logs',
    logAutoScroll: true,
    logView,
    logRevision: -1,
    logLines: [],
    detailedLogLines: [],
    logFilePath: '/tmp/app.log',
    latestStatus: { version: '2.3.4', source: 'web', state: 'ready', listenHost: '127.0.0.1', listenPort: 6132 },
    wxNavigationStatus: { connected: true },
    window: { bridge: { platform: 'win32' } },
    document: { createElement: () => makeNode() },
  });
  vm.runInContext(source.slice(source.indexOf('function updateLogText()'), source.indexOf('// ---- 事件绑定')), context);
  context.renderLogs({
    revision: 1,
    lines: [
      '[22:00:01] [app] ChatsHub v2.3.4 启动',
      '[22:00:02] [wechat] 数据库连接失败 · invalid_key · 密钥无效',
    ],
    detailedLines: [
      '[22:00:01] [app] ChatsHub v2.3.4 启动',
      '[22:00:01] [诊断] [app] 环境基线 · win32/x64',
      '[22:00:02] [wechat] 数据库连接失败 · invalid_key · 密钥无效',
    ],
  });
  assert.equal(structuredList.children.length, 3);
  assert.match(ids.logCountMeta.textContent, /共 3 条 · 1 条异常/);
  assert.match(ids.logEnvMeta.textContent, /v2\.3\.4 · Windows/);
  assert.equal(structuredList.children[2].className.includes('is-error'), true);

  ids.logLevelFilter.value = 'error';
  context.updateLogText();
  assert.equal(structuredList.children.length, 1);
  assert.match(logView.textContent, /invalid_key/);

  ids.logSearchInput.value = 'not_found_anywhere';
  context.updateLogText();
  assert.equal(structuredList.hidden, true);
  assert.equal(emptyState.hidden, false);
});
