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
