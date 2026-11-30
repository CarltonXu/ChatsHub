'use strict';
const { createHash } = require('node:crypto');
const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c]);
const hash = (value) => createHash('sha256').update(value).digest('base64');
const labels = { text:'文字', image:'图片', video:'视频', audio:'语音', document:'文件', other:'其他' };
const avatarPath = (value) => typeof value === 'string' && /^avatars\/a[a-f0-9]{12}\.(?:png|jpg|jpeg|gif|webp|avif)$/.test(value) ? value : null;
const css = `
:root{color-scheme:light;font:15px/1.55 system-ui,sans-serif;color:#182420;background:#f5f7f6;--line:#dce4e0;--muted:#52625a;--green:#126346}
*{box-sizing:border-box}body{margin:0}.sheet{max-width:1120px;margin:auto;padding:0 24px}header{position:sticky;top:0;z-index:1;background:#fff;border-bottom:1px solid var(--line)}.toolbar{padding-block:16px;display:grid;gap:10px}.heading{display:flex;gap:10px 22px;align-items:baseline;flex-wrap:wrap}h1{font-size:22px;margin:0;overflow-wrap:anywhere}.meta,small,time,output{color:var(--muted);font-size:13px}.controls{display:flex;gap:8px;flex-wrap:nowrap;min-width:0}.controls input{min-width:0}.controls select{flex:none}input,select,button{font:inherit;border:1px solid var(--line);border-radius:7px;padding:7px 10px;background:#fff;color:inherit}input{width:min(390px,100%)}:focus-visible{outline:2px solid var(--green);outline-offset:2px}a{color:var(--green)}button{cursor:pointer}
.layout{display:grid;grid-template-columns:145px minmax(0,1fr);gap:28px;padding-block:20px}.timeline{position:sticky;top:var(--nav-top,155px);max-height:calc(100dvh - var(--nav-top,155px) - 15px);overflow:auto;align-self:start;border-right:1px solid var(--line);padding-right:12px}.timeline a{display:block;padding:4px 0}.timeline summary{cursor:pointer;color:var(--muted)}.timeline details a{padding-left:14px}h2{text-align:center;scroll-margin-top:var(--nav-top,155px);font-size:13px;color:var(--muted);font-weight:600;margin:16px 0 10px}.row{display:flex;align-items:flex-start;gap:8px;margin:10px 0}.row.mine{justify-content:flex-end}.avatar{display:grid;place-items:center;flex:0 0 32px;width:32px;height:32px;border-radius:50%;background:#dce8e1;color:#126346;font-weight:600;font-size:14px;overflow:hidden}.avatar img{width:100%;height:100%;object-fit:cover}.mine .avatar{order:2;background:#d8eadf}.bubble{min-width:min(180px,100%);max-width:min(78%,700px);padding:10px 13px;background:#fff;border:1px solid var(--line);border-radius:3px 13px 13px;overflow-wrap:anywhere}.mine .bubble{background:#e5f3ea;border-color:#c6e1d1;border-radius:13px 3px 13px 13px}.sender{color:var(--green)}p{margin:5px 0;white-space:pre-wrap}blockquote{margin:6px 0;padding-inline:8px;border-left:3px solid #9bc3ad;white-space:pre-wrap;color:var(--muted)}time{display:block;text-align:right}.attachment{margin:8px 0}.attachment :is(img,video,audio){max-width:100%;display:block}.attachment img{max-height:310px;border-radius:6px;cursor:zoom-in}.attachment a{display:table;margin-top:5px}.preview{max-width:96vw;max-height:96dvh;border:0;border-radius:12px;background:#182420;color:white;padding:12px}.preview:modal img{display:block;max-width:89vw;max-height:80dvh;object-fit:contain}.preview::backdrop{background:#000c}.preview-actions{text-align:right;margin-bottom:8px}.preview button{color:#182420}.empty{text-align:center;padding:30px}[hidden]{display:none!important}
@media(max-width:630px){.sheet{padding-inline:12px}.layout{grid-template-columns:1fr;gap:8px}.timeline{position:static;max-height:110px;border:0}.bubble{max-width:91%}}@media print{header,.timeline{position:static}.timeline,.controls{display:none}.layout{display:block}.bubble{break-inside:avoid}}

/* ChatsHub HTML archive follows the TraceMemo archive rhythm: a quiet
   toolbar, a contained timeline, 38px avatars and generous chat bubbles. */
:root{--page:#edf2f0;--panel:#fff;--text:#1d2a25;--muted:#68766f;--line:#d8e2dc;--mine:#d9f0e2;--green:#176b57;--green-soft:#e4f2ec}
body{background:var(--page);color:var(--text);font:14px/1.55 system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif}
.sheet{width:100%;max-width:1380px;padding-inline:24px}
header{background:transparent;border:0}
.toolbar{display:grid;grid-template-columns:minmax(220px,1fr) auto;gap:14px 24px;align-items:center;margin-top:20px;padding:16px 20px;background:var(--panel);border:1px solid var(--line);border-radius:18px;box-shadow:0 8px 24px #29483b12}
.heading{gap:8px 12px;align-items:baseline}.heading h1{font-size:18px;font-weight:700}.meta{font-size:12px;color:var(--muted)}
.controls{justify-content:flex-end}.controls input,.controls select{height:36px;border:1px solid var(--line);border-radius:10px;padding:8px 11px;background:#fff}
.controls input{width:min(320px,34vw)}.controls select{min-width:90px}
output{grid-column:1/-1;color:var(--muted);font-size:12px}
.layout{grid-template-columns:168px minmax(0,1fr);gap:18px;min-height:calc(100vh - 118px);padding-block:16px 20px}
.timeline{position:sticky;top:16px;max-height:calc(100vh - 36px);padding:12px 9px;background:#f7faf8;border:1px solid var(--line);border-right:1px solid var(--line);border-radius:16px}
.timeline details{margin:0 0 4px}.timeline summary{padding:7px 8px;border-radius:6px;color:var(--text);font-size:13px;font-weight:700;cursor:pointer}.timeline summary:hover{background:#eaf2ee}
.timeline a{display:block;padding:5px 7px;border-radius:6px;color:var(--muted);font-size:11px;text-decoration:none}.timeline a:hover{background:var(--green-soft);color:var(--green)}
.timeline details a{padding-left:16px}
#messages{min-width:0;padding:10px 8px 36px}.row{width:min(100%,820px);margin:0 auto 22px;gap:12px;align-items:flex-end}.row.mine{justify-content:flex-end}
.avatar{width:38px;height:38px;flex:0 0 38px;background:#dcebe4;color:var(--green);font-size:13px}.mine .avatar{order:2;background:var(--mine)}
.bubble{max-width:min(78%,760px);padding:13px 15px;border:1px solid var(--line);border-radius:10px 18px 18px 18px;background:#fff;box-shadow:0 4px 12px #29483b0d}
.mine .bubble{background:var(--mine);border-color:#c7e6d4;border-radius:18px 10px 18px 18px}
.sender{display:block;margin-bottom:5px;color:var(--muted);font-size:12px}.bubble p{line-height:1.7}.bubble time{margin-top:8px;color:var(--muted);font-size:11px}
.attachment{margin:8px 0}.attachment :is(img,video){max-width:100%;max-height:420px;border-radius:12px;background:#eef2f5;object-fit:contain}.attachment audio{width:100%;height:38px}.attachment a{display:table;margin-top:8px;color:var(--green);font-weight:650}
.empty{display:grid;place-items:center;min-height:260px;color:var(--muted)}
@media(max-width:760px){.sheet{padding-inline:10px}.toolbar{grid-template-columns:1fr;gap:8px;margin-top:10px;padding:10px;border-radius:14px}.controls{justify-content:stretch}.controls input{width:100%}.layout{grid-template-columns:1fr;min-height:0;margin-top:0;padding-top:10px}.timeline{position:static;max-height:110px}.row{width:100%}.bubble{max-width:calc(100% - 50px);padding:10px 12px}.avatar{width:32px;height:32px;flex-basis:32px}}
`;
const script = `
const get = (id) => document.getElementById(id);
const search = get('query'), kind = get('kind'), header = document.querySelector('header');
const days = [...document.querySelectorAll('[data-section]')].map(section => ({section, rows:[...section.querySelectorAll('[data-kind]')], link:get(section.dataset.section)}));
const timeline = [...document.querySelectorAll('details')];
const updateOffset = () => document.body.style.setProperty('--nav-top', (header.offsetHeight + 10) + 'px');
new ResizeObserver(updateOffset).observe(header);
function filter(){
  const term = search.value.trim().toLocaleLowerCase(); let total = 0;
  for(const {section,rows,link} of days){
    let visible = 0;
    for(const row of rows){
      row.hidden = (kind.value !== 'all' && kind.value !== row.dataset.kind) || Boolean(term && !row.textContent.toLocaleLowerCase().includes(term));
      if(!row.hidden) visible++;
    }
    section.hidden = link.hidden = visible === 0; total += visible;
  }
  for(const month of timeline) month.hidden = !month.querySelector('a:not([hidden])');
  get('count').textContent = total + ' / ' + get('count').dataset.total + ' 条';
  get('empty').hidden = total > 0;
}
search.addEventListener('input',filter); kind.addEventListener('change',filter);
const preview = get('preview'), photo = get('preview-image'); let trigger;
get('messages').addEventListener('click',(event) => {
  const link = event.target.closest('a[data-preview]');
  if(!link || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || !preview.showModal) return;
  event.preventDefault(); trigger = link; photo.src = link.getAttribute('href'); preview.showModal();
});
get('close-preview').addEventListener('click',() => preview.close());
preview.addEventListener('close',() => { photo.removeAttribute('src'); trigger?.focus(); });
`;
function attachment(row, reason) {
  const asset = row.asset;
  if (!asset) return '';
  if (asset.status !== 'included' || !/^(?:media|files|voices)\/m\d{5}\.[a-z0-9]+$/.test(asset.path || '')) return `<small>附件未包含：${escape(reason(asset.reason))}</small>`;
  const url = escape(asset.path);
  const download = `<a href="${url}" download>下载${labels[row.category] || '附件'} · ${url}</a>`;
  const media = /^image\/(jpeg|png|gif|webp|avif)$/.test(asset.mime) ? `<a href="${url}" data-preview aria-label="放大图片"><img src="${url}" alt="聊天图片" loading="lazy"></a>`
    : asset.mime === 'video/mp4' ? `<video src="${url}" controls preload="none" playsinline></video>`
      : /^audio\/(mpeg|ogg|wav|mp4)$/.test(asset.mime) ? `<audio src="${url}" controls preload="none"></audio>` : '';
  return `<div class="attachment">${media}${download}</div>`;
}
function renderHtml(info, records, reason) {
  const dayFormat = new Intl.DateTimeFormat('sv-SE', { timeZone:info.timezone, year:'numeric', month:'2-digit', day:'2-digit' });
  const clock = new Intl.DateTimeFormat('zh-CN', { timeZone:info.timezone, hour:'2-digit', minute:'2-digit', hour12:false });
  const groups = new Map(), months = new Map();
  for (const row of records) {
    const date = row.timestamp ? new Date(row.timestamp * 1000) : null;
    const day = date ? dayFormat.format(date) : '日期未知';
    if (!groups.has(day)) groups.set(day, []);
    const avatarName = String(row.sender || '').replace(/^\s*~/,'').trim() || '未知成员';
    const avatarImage = avatarPath(row.avatarPath);
    const avatar = `<span class="avatar" aria-hidden="true">${avatarImage ? `<img src="${escape(avatarImage)}" alt="">` : escape(avatarName.charAt(0).toUpperCase() || '·')}</span>`;
    groups.get(day).push(`<article class="row${row.fromMe ? ' mine' : ''}" data-kind="${row.category}">${avatar}<div class="bubble"><strong class="sender">${escape(row.sender)}</strong>
${row.quote ? `<blockquote>${escape([row.quote.sender,row.quote.text].filter(Boolean).join('：'))}</blockquote>` : ''}${row.mentions?.length ? `<small>${escape(row.mentions.map((name) => '@'+name).join(' '))}</small>` : ''}
<p>${escape(row.text || `[${labels[row.category] || '消息'}]`)}</p>${attachment(row, reason)}<time${date ? ` datetime="${escape(row.time)}"` : ''}>${date ? clock.format(date) : '时间未知'}</time></div></article>`);
  }
  const sections = [...groups].map(([day,rows],index) => {
    const id = `day-${index}`, month = /^\d{4}-\d{2}-/.test(day) ? day.slice(0,7) : day;
    if (!months.has(month)) months.set(month,[]);
    months.get(month).push(`<a id="nav-${id}" href="#${id}">${escape(day)}</a>`);
    return `<section data-section="nav-${id}"><h2 id="${id}">${escape(day)}</h2>${rows.join('\n')}</section>`;
  });
  const timeline = [...months].map(([month,links],i) => `<details${i === 0 ? ' open' : ''}><summary>${escape(month)}</summary>${links.join('')}</details>`).join('');
  const options = Object.entries(labels).map(([kind,label]) => `<option value="${kind}">${label}</option>`).join('');
  const scopeLabel = info.scope === 'all_available_messages' ? '全部可读取历史' : info.scope === 'selected_time_range' ? '所选时间范围' : info.scope === 'api_page' ? 'API 读取范围' : '当前已加载记录';
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'sha256-${hash(css)}'; script-src 'sha256-${hash(script)}'; img-src data: file: 'self'; media-src file: 'self'; base-uri 'none'; form-action 'none'"><title>${escape(info.title)} - 聊天记录</title><style>${css}</style></head>
<body><header><div class="sheet toolbar"><div class="heading"><h1>${escape(info.title)}</h1><span class="meta">${escape(info.source)} · ${scopeLabel} · ${escape(info.timezone)}</span></div><div class="controls"><input id="query" type="search" placeholder="搜索发送者、消息内容或附件" aria-label="搜索消息"><select id="kind" aria-label="消息类型"><option value="all">所有类型</option>${options}</select></div><output id="count" data-total="${records.length}" aria-live="polite">${records.length} / ${records.length} 条</output></div></header>
<main class="sheet layout"><nav class="timeline" aria-label="聊天时间轴">${timeline}</nav><div id="messages"><p class="empty" id="empty" hidden>没有匹配的消息</p>${sections.join('\n')}</div></main>
<dialog id="preview" class="preview" aria-label="图片预览"><div class="preview-actions"><button id="close-preview" type="button" aria-label="关闭预览">关闭</button></div><img id="preview-image" alt="聊天图片"></dialog><script>${script}</script></body></html>\n`;
}
module.exports = { renderHtml };
