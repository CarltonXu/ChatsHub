'use strict';

// Rich message fields are display data, never HTML. Only known web schemes
// may leave the application, and automatic previews use a small CDN allowlist.
function safeWebUrl(value) {
  if(typeof value!=='string'||value.length>4096||/[\s\\\x00-\x1f\x7f]/u.test(value)||!/^https?:\/\//i.test(value))return '';
  try{
    const url=new URL(value);
    return url.hostname&&!url.username&&!url.password?url.href:'';
  }catch{return '';}
}
const previewHosts=new Set(['mmbiz.qpic.cn','mmbiz.qlogo.cn','wx.qlogo.cn','weixin.qlogo.cn','thirdwx.qlogo.cn','mmcomm.qpic.cn']);
function previewUrl(value) {
  try{
    const url=new URL(safeWebUrl(value));
    if(url.port||!previewHosts.has(url.hostname))return '';
    url.protocol='https:';
    return url.href;
  }catch{return '';}
}

function appHeader(app) {
  return app.replace(/<(refermsg|recorditem|weappinfo|appattach|wcpayinfo|findernamecard|finderFeed|patmsg|mmreader)\b[^>]*>[\s\S]*?<\/\1>/gi,'');
}
function parseRichMessage(type, xml, {app, subtype, tag, decode}) {
  const clean=(value,limit=400)=>decode(value).slice(0,limit);
  const read=(body,key,limit)=>clean(tag(body,key),limit);
  const attr=(body,element,key)=>new RegExp(`<${element}\\b[^>]*?\\s${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`,'i').exec(body)?.slice(1).find(v=>v!==undefined)||'';
  const url=(value)=>{
    const decoded=decode(decode(value));
    if(/^https?%3a/i.test(decoded)){try{return safeWebUrl(decodeURIComponent(decoded));}catch{return '';}}
    return safeWebUrl(decoded);
  };
  const cover=(value)=>previewUrl(url(value));
  if(type===42){
    const name=read(xml,'nickname',160)||read(xml,'cardNickname',160)||clean(attr(xml,'msg','nickname')||attr(xml,'card','nickname'),160);
    const username=read(xml,'username',128)||read(xml,'cardUsername',128)||clean(attr(xml,'msg','username')||attr(xml,'card','username'),128);
    return name||username?{kind:'contact',label:'微信名片',title:name||username,username}:null;
  }
  if(type===48){
    const value=key=>attr(xml,'location',key);
    const name=read(xml,'poiname',160)||clean(value('poiname'),160);
    const label=read(xml,'label',240)||clean(value('label'),240);
    const x=value('x')||value('latitude'),y=value('y')||value('longitude');
    const lat=x.trim()?Number(x):NaN,lng=y.trim()?Number(y):NaN;
    const coords=Number.isFinite(lat)&&Number.isFinite(lng)&&Math.abs(lat)<=90&&Math.abs(lng)<=180&&(lat!==0||lng!==0);
    if(!name&&!label&&!coords)return null;
    const title=name||label||'位置';
    const target=coords?`https://maps.apple.com/?${new URLSearchParams({q:title,ll:`${lat},${lng}`})}`:'';
    return {kind:'location',label:'位置',title,description:label===title?'':label,url:target,...(coords&&{lat,lng})};
  }
  if(type===50){
    const label=read(xml,'room_type')==='1'?'视频通话':'语音通话';
    const seconds=Number(read(xml,'duration'));
    return {kind:'call',label,title:read(xml,'msg',160)||label,...(Number.isSafeInteger(seconds)&&seconds>0&&seconds<=86400&&{seconds})};
  }
  if(type!==49)return null;
  const header=appHeader(app||xml), title=read(header,'title',240);
  const description=read(header,'des',480)||read(header,'desc',480);
  const webUrl=url(tag(header,'url'));
  const reader=tag(app||xml,'mmreader');
  const rawPublisher=tag(reader,'publisher')||tag(xml,'publisher');
  const publisher=read(header,'sourcedisplayname',120)||read(xml,'appname',120)||
    read(rawPublisher,'nickname',120)||read(rawPublisher,'name',120)||read(tag(reader,'category'),'name',120)||
    (!/<[\w/]/.test(rawPublisher)?clean(rawPublisher,120):'');
  if(subtype==='33'||subtype==='36'){
    return {kind:'miniProgram',label:'小程序',title:title||'小程序',description,publisher,url:webUrl,
      cover:cover(tag(app,'weappiconurl')||tag(app,'thumburl'))};
  }
  if(subtype==='3'||subtype==='76'){
    return {kind:'music',label:'音乐',title:title||'音乐',description,publisher,url:webUrl,
      cover:cover(tag(header,'songalbumurl')||tag(header,'thumburl')||tag(header,'cover'))};
  }
  if(subtype==='51'||/<finderFeed\b/i.test(app||xml)){
    const finder=tag(app||xml,'finderFeed')||tag(app||xml,'findernamecard');
    const author=read(finder,'nickname',120)||publisher;
    const desc=read(finder,'desc',480)||description;
    return {kind:'channel',label:'视频号',title:title||desc||(author?`${author}的视频号`:'视频号'),description:desc&&desc!==title?desc:'',publisher:author,url:webUrl,
      cover:cover(tag(finder,'coverUrl')||tag(finder,'thumbUrl')||tag(header,'thumburl'))};
  }
  if(subtype==='2001')return {kind:'notice',label:'微信红包',title:title||'微信红包',description};
  if(subtype==='2000'){
    const pay=tag(app,'wcpayinfo');
    return {kind:'notice',label:'微信转账',title:title||read(pay,'feedesc',160)||'微信转账',description:description||read(pay,'pay_memo',240)};
  }
  if(subtype==='19'||reader===''&&/<recorditem\b/i.test(app)){
    const record=decode(tag(app,'recorditem')||app), items=[];
    const seen=new Set();
    for(const [,body] of record.matchAll(/<dataitem\b[^>]*>([\s\S]*?)<\/dataitem>/gi)){
      const sender=read(body,'sourcename',120), text=read(body,'datadesc',320)||read(body,'datatitle',320)||read(body,'content',320);
      const key=JSON.stringify([sender,read(body,'sourcetime',64),text]);
      if(!text||seen.has(key))continue;
      seen.add(key);items.push({sender,text});
      if(items.length>=40)break;
    }
    return {kind:'forwardBundle',label:'合并转发',title:title||'聊天记录',description,items};
  }
  const articles=[], seen=new Set();
  for(const [,item] of reader.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)){
    const name=read(item,'title',240), href=url(tag(item,'url'));
    const key=JSON.stringify([href,name]);
    if((!name&&!href)||seen.has(key))continue;
    seen.add(key);
    articles.push({title:name||'公众号文章',url:href,description:read(item,'digest',480)||read(item,'summary',480)||read(item,'des',480),
      cover:cover(tag(item,'cover')||tag(item,'cover_1_1'))});
    if(articles.length>=20)break;
  }
  const tpl=tag(reader||xml,'template_detail');
  if(!articles.length&&tpl){
    const top=tag(tpl,'topline');
    const topKey=read(tag(top,'key'),'word',120), topVal=read(tag(top,'value'),'word',240);
    const tplTitle=read(tpl,'title',240)||read(reader,'title',240)||title||[topKey,topVal].filter(Boolean).join('：')||publisher||'服务通知';
    const parts=[];
    if(topKey&&topVal&&tplTitle!==`${topKey}：${topVal}`)parts.push(`${topKey}：${topVal}`);
    for(const [,line] of tpl.matchAll(/<line\b[^>]*>([\s\S]*?)<\/line>/gi)){
      const k=read(tag(line,'key'),'word',120), v=read(tag(line,'value'),'word',240);
      if(k&&v)parts.push(`${k}：${v}`);
      else if(v||k)parts.push(v||k);
      if(parts.length>=8)break;
    }
    const op=read(tag(tpl,'op_content')||tag(xml,'op_item'),'word',240)||read(xml,'op_content',240);
    if(op)parts.push(op);
    return {kind:'notice',label:publisher||'服务通知',title:tplTitle,description:parts.join(' · ').slice(0,480)||description};
  }
  if(!articles.length&&(title||webUrl)){
    articles.push({title:title||'链接',description,url:webUrl,cover:cover(tag(header,'thumburl')||tag(header,'cover'))});
  }
  if(!articles.length)return null;
  const official=!!reader||/^https?:\/\/mp\.weixin\.qq\.com(?:\/|$)/i.test(articles[0].url);
  return {kind:'share',label:official?'公众号文章':'链接',title:articles[0].title,publisher,articles};
}

module.exports={safeWebUrl,appHeader,parseRichMessage};
