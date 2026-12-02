'use strict';
const html=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const md=s=>String(s??'').replace(/[\r\n]+/g,' ').replace(/[\\`*_{}\[\]()<>#!|&]/g,c=>'\\'+c);
const stamp=n=>n>0&&n<=253402300799?new Date(n*1000).toISOString():'未记录';
function renderEvidenceReport({format,title,messages,senders,kinds,coverage,range}){
  const totals=map=>[...map].sort((a,b)=>b[1]-a[1]);
  const window=`${range.from?stamp(range.from):'不限开始'} 至 ${range.until?`${stamp(range.until)}（不含）`:'不限结束'}`;
  const scope=`${coverage.state==='complete'?'本地来源范围已读完':'仅覆盖本次已读取的部分'}；扫描 ${coverage.scanned} 条，纳入 ${messages.length} 条。以下为证据底稿，不是 AI 总结。`;
  if(format==='markdown')return [`# ${md(title)} · 会话证据底稿`,'',window,scope,'','## 发言与类型',...totals(senders).map(([n,c])=>`- ${md(n)}：${c}`),...totals(kinds).map(([n,c])=>`- ${md(n)}：${c}`),'','## 消息证据',...messages.map(m=>`- ${stamp(m.timestamp)} · ${md(m.senderName||'未知')}（${md(m.id)}）：${md(String(m.body||m.label||'').slice(0,2000))}`),''].join('\n');
  const list=map=>totals(map).map(([n,c])=>`<li>${html(n)} <strong>${c}</strong></li>`).join('');
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${html(title)} · 会话证据底稿</title><style>body{font:15px/1.65 system-ui,sans-serif;margin:0 auto;padding:32px 20px;max-width:760px;color:#17201c;background:#f8faf9}h1{font-size:25px}h2{font-size:17px}section{border-block-start:1px solid #cdd6d0;padding:12px 0}article{padding:10px 0;border-bottom:1px solid #dce3df;overflow-wrap:anywhere}header,small{color:#52605a}p{margin:4px 0;white-space:pre-wrap}@media(prefers-color-scheme:dark){body{color:#ecefed;background:#191b1a}header,small{color:#b5bdb8}section,article{border-color:#414743}}</style><header><h1>${html(title)} · 会话证据底稿</h1><p>${html(window)}</p><p>${html(scope)}</p></header><section><h2>发言与类型</h2><ul>${list(senders)}${list(kinds)}</ul></section><section><h2>消息证据</h2>${messages.map(m=>`<article><small>${html(stamp(m.timestamp))} · ${html(m.senderName||'未知')} · ${html(m.id)}</small><p>${html(String(m.body||m.label||'').slice(0,2000))}</p></article>`).join('')}</section></html>`;
}
module.exports={renderEvidenceReport};
