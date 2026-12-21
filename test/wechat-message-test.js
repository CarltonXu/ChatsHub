'use strict';
const assert = require('node:assert/strict');
const { parseWechatMessage, messageContent } = require('../src/wechat/wechat-message');

// Small valid raw Zstandard frame, independent of system zstd availability.
function rawFrame(text) {
  const buf = Buffer.from(text);
  assert.ok(buf.length < 256);
  const header = Buffer.from([0x28,0xb5,0x2f,0xfd,0x20,buf.length,0,0,0]);
  header.writeUIntLE((buf.length << 3) | 1, 6, 3);
  return Buffer.concat([header,buf]);
}
const compressed = rawFrame('wxid_fixture:\n压缩正文');
assert.equal(messageContent({ compress_content: compressed.toString('base64'), message_content: 'fallback' }), 'wxid_fixture:\n压缩正文');
assert.equal(messageContent({ compress_content: Buffer.concat([compressed,compressed]), message_content: 'fallback' }), 'fallback');
assert.equal(messageContent({ compress_content: rawFrame('不完整').subarray(0,12), message_content: 'fallback' }), 'fallback');
const xml = 'wxid_fixture:\n<appmsg><title><![CDATA[@wxid_friend &amp; 好]]></title><type>57</type><refermsg><type>1</type><chatusr>wxid_friend</chatusr><displayname>老王</displayname><content>原始&lt;文本&gt;</content></refermsg></appmsg>';
const result = parseWechatMessage({ local_type: '244813135921', message_content: xml, msgSource: '<msgsource><atuserlist><![CDATA[wxid_friend,notify@all]]></atuserlist></msgsource>' },true);
assert.equal(result.type,49);
assert.equal(result.sender,'wxid_fixture');
assert.equal(result.label,'引用消息');
assert.equal(result.body,'@wxid_friend & 好');
assert.deepEqual(result.quote,{sender:'老王',senderId:'wxid_friend',text:'原始<文本>'});
assert.deepEqual(result.mentions,['wxid_friend','notify@all']);
assert.equal(parseWechatMessage({ local_type: 3, content:'wxid_fixture:\n<img />' },true).sender,'wxid_fixture');
assert.equal(parseWechatMessage({ local_type: 1, content:'普通一句：\n不会当发言人' },true).sender,'');
assert.equal(parseWechatMessage({ local_type: 1, content:'wxid_fixture:\n我发的' },true,'wxid_fixture').fromMe,true);
const file = parseWechatMessage({ local_type:49, content:'<appmsg><title><![CDATA[清单 &amp; 备注.pdf]]></title><type>6</type><appattach><totallen>2300</totallen></appattach><md5>f7059123efadb8475100795cd088b3b3</md5></appmsg>' },false);
assert.equal(file.label,'文件');
assert.deepEqual(file.document,{title:'清单 & 备注.pdf',size:2300,digest:'f7059123efadb8475100795cd088b3b3'});
assert.equal(result.document,null);
const readerXml='<appmsg><title>订阅更新</title><type>5</type><mmreader><category><name>产品手记</name><item><title><![CDATA[本周更新 &amp; 说明]]></title><url><![CDATA[https://mp.weixin.qq.com/s?a=1&amp;b=2]]></url><digest>改动摘要</digest><cover>http://mmbiz.qpic.cn/sample</cover></item><item><title>第二篇</title><url>https://mp.weixin.qq.com/s/2</url></item><item><title>第二篇</title><url>https://mp.weixin.qq.com/s/2</url></item></category></mmreader></appmsg>';
const articles=parseWechatMessage({local_type:49,content:`wxid_fixture:\n${readerXml}`},true);
assert.equal(articles.sender,'wxid_fixture');
assert.equal(articles.label,'公众号文章');
assert.equal(articles.rich.publisher,'产品手记');
assert.equal(articles.rich.articles.length,2);
assert.deepEqual(articles.rich.articles[0],{title:'本周更新 & 说明',url:'https://mp.weixin.qq.com/s?a=1&b=2',description:'改动摘要',cover:'https://mmbiz.qpic.cn/sample'});
assert.equal(articles.legacyBody,'订阅更新');
const escaped=readerXml.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
const directShare=parseWechatMessage({local_type:1,content:escaped},false);
assert.equal(directShare.type,49);assert.equal(directShare.rich.articles.length,2);
assert.equal(directShare.legacyType,1);assert.equal(directShare.legacyBody,escaped);
const rawExample='示例代码 <appmsg><title>这是文本</title></appmsg>';
assert.equal(parseWechatMessage({local_type:1,content:rawExample},false).body,rawExample);
const contact=parseWechatMessage({local_type:42,content:'<msg username="wxid_friend" nickname="李&amp;周"/>'},false);
assert.deepEqual(contact.rich,{kind:'contact',label:'微信名片',title:'李&周',username:'wxid_friend'});
const unsafe=parseWechatMessage({local_type:49,content:'<appmsg><type>5</type><title>文章</title><url>javascript:alert(1)</url><thumburl>https://other.example/track.jpg</thumburl></appmsg>'},false);
assert.equal(unsafe.rich.articles[0].url,'');assert.equal(unsafe.rich.articles[0].cover,'');
const localFile=parseWechatMessage({local_type:49,content:'<appmsg><type>74</type><title>进度表.zip</title><appattach><totallen>200</totallen></appattach></appmsg>'},false);
assert.equal(localFile.document.title,'进度表.zip');assert.equal(localFile.rich,null);
const loc=parseWechatMessage({local_type:48,content:'<msg><location x="31.2" y="121.5" poiname="会议中心" label="上海"/></msg>'},false);
assert.equal(loc.rich.kind,'location');assert.match(loc.rich.url,/^https:\/\/maps\.apple\.com\/\?/);
const forward=parseWechatMessage({local_type:49,content:'<appmsg><type>19</type><title>聊天记录</title><recorditem><![CDATA[<dataitem datatype="1"><sourcename>同事</sourcename><datadesc>请看附件</datadesc></dataitem>]]></recorditem></appmsg>'},false);
assert.deepEqual(forward.rich.items,[{sender:'同事',text:'请看附件'}]);
const nestedQuote=parseWechatMessage({local_type:49,content:'<appmsg><type>19</type><title>聊天记录</title><recorditem><![CDATA[<dataitem><datadesc>带引用的记录</datadesc><refermsg><type>1</type><content>原文</content></refermsg></dataitem>]]></recorditem></appmsg>'},false);
assert.equal(nestedQuote.quote,null);assert.equal(nestedQuote.rich.kind,'forwardBundle');
console.log('WeChat structured messages: compressed content, composite type, quotes, mentions and sender recovery.');

const recall=parseWechatMessage({local_type:10002,content:'<sysmsg type="revokemsg"><revokemsg><newmsgid>9223372036854775801</newmsgid><msgid>58</msgid><replacemsg><![CDATA[You recalled a message]]></replacemsg></revokemsg></sysmsg>'},true);
assert.equal(recall.body,'You recalled a message');
assert.equal(recall.recall.server,'9223372036854775801');
assert.equal(recall.recall.local,'58');
assert.equal(parseWechatMessage({local_type:10000,content:'“李明”撤回了一条消息'},true).recall.body,'“李明”撤回了一条消息');
assert.equal(parseWechatMessage({local_type:1,content:'You recalled a message'},true).recall,undefined);
const systemTemplate=(text,links,note='')=>`<sysmsg type="sysmsgtemplate"><sysmsgtemplate><content_template><plain/><template><![CDATA[${text}]]></template><link_list>${links}</link_list>${note}</content_template></sysmsgtemplate></sysmsg>`;
const profile=(name,...members)=>`<link name="${name}" type="link_profile"><memberlist>${members.map(member=>`<member><nickname><![CDATA[${member}]]></nickname></member>`).join('')}</memberlist></link>`;
const invitation=profile('inviter','Simon')+profile('invited','Li mo');
const invited=parseWechatMessage({local_type:10002,content:`group@chatroom:\n${systemTemplate('$inviter$ invited $invited$ to the group chat',invitation,'<note>Note: &quot;Li mo&quot; is not friends with anyone else in this group chat.</note>')}`},true);
assert.equal(invited.body,'Simon invited Li mo to the group chat\nNote: "Li mo" is not friends with anyone else in this group chat.');
assert.deepEqual(invited.notice.parts.filter(part=>part.name).map(part=>part.text),['Simon','Li mo']);
assert.equal(invited.recall,undefined);
const joined=parseWechatMessage({local_type:10000,content:systemTemplate('“$adder$”邀请了$members$加入群聊 $undo$',profile('adder','小陈')+profile('members','小李','小吴')+'<link name="undo" hidden="1"><title>撤销</title></link>')},true);
assert.equal(joined.body,'“小陈”邀请了小李、小吴加入群聊');
assert.equal(parseWechatMessage({local_type:10002,content:systemTemplate('$missing$ joined',invitation)},true).body,'');
assert.equal(parseWechatMessage({local_type:10000,content:'你邀请了小李加入群聊'},true).body,'你邀请了小李加入群聊');
assert.equal(parseWechatMessage({local_type:10000,content:'<sysmsg><plain>群公告已更新</plain></sysmsg>'},true).body,'群公告已更新');
const {parseReaderJSON}=require('../src/wechat/wechat-reader');
const original=parseReaderJSON('[{"server_id":9223372036854775801,"content":"escaped \\"server_id\\":9223372036854775801"}]')[0];
assert.equal(original.chatsHubExactServerId,'9223372036854775801');
assert.equal(original.content,'escaped "server_id":9223372036854775801');
const {resolveWechatRecalls}=require('../renderer/wechat-recall');
const target={id:'original',recallIdentity:{server:'target'},body:'相同的正文'};
const resend={id:'resent',recallIdentity:{server:'other'},body:target.body};
const notice={id:'notice',type:'revoked',recallTarget:'target',timestamp:20};
const latest={...notice,id:'latest-notice',timestamp:30};
assert.deepEqual(resolveWechatRecalls([target,notice],[resend,latest]),{remove:['original','notice'],rows:[resend,latest]});
assert.deepEqual(resolveWechatRecalls([latest],[target,resend]),{remove:[],rows:[resend]});
assert.deepEqual(resolveWechatRecalls([target],[{id:'no-target',type:'revoked'}]).remove,[]);

const musicMsg = parseWechatMessage({ local_type: 49, content: '<appmsg><type>3</type><title>晴天</title><des>周杰伦</des><url>https://music.example.test/1</url><sourcedisplayname>QQ音乐</sourcedisplayname></appmsg>' }, false);
assert.equal(musicMsg.rich.kind, 'music');
assert.equal(musicMsg.rich.label, '音乐');
assert.equal(musicMsg.rich.title, '晴天');

const channelMsg = parseWechatMessage({ local_type: 49, content: '<appmsg><type>51</type><finderFeed><nickname>官方频道</nickname><desc>新品演示</desc></finderFeed></appmsg>' }, true);
assert.equal(channelMsg.rich.kind, 'channel');
assert.equal(channelMsg.rich.label, '视频号');
assert.equal(channelMsg.rich.publisher, '官方频道');

const imgQuote = parseWechatMessage({ local_type: 49, content: '<appmsg><type>57</type><title>这张好看</title><refermsg><type>3</type><svrid>9000123456789</svrid><displayname>Alice</displayname><content/></refermsg></appmsg>' }, false);
assert.equal(imgQuote.quoteMeta.type, 'image');
assert.equal(imgQuote.quoteMeta.serverId, '9000123456789');
assert.equal(imgQuote.quoteMeta.hasMedia, true);
assert.equal(imgQuote.quote.text, '[图片]');

const videoQuote = parseWechatMessage({ local_type: 49, content: '<appmsg><type>57</type><title>看这段</title><refermsg><type>43</type><svrid>9000123456790</svrid><displayname>Bob</displayname></refermsg></appmsg>' }, true);
assert.equal(videoQuote.quoteMeta.type, 'video');
assert.equal(videoQuote.quoteMeta.hasMedia, true);

const fileQuote = parseWechatMessage({ local_type: 49, content: '<appmsg><type>57</type><title>已查收</title><refermsg><type>49</type><svrid>9000123456791</svrid><displayname>Carol</displayname><content>&lt;appmsg&gt;&lt;type&gt;6&lt;/type&gt;&lt;title&gt;Q4预算.xlsx&lt;/title&gt;&lt;appattach&gt;&lt;totallen&gt;4096&lt;/totallen&gt;&lt;/appattach&gt;&lt;/appmsg&gt;</content></refermsg></appmsg>' }, true);
assert.equal(fileQuote.quoteMeta.type, 'document');
assert.equal(fileQuote.quoteMeta.title, 'Q4预算.xlsx');
assert.equal(fileQuote.quoteMeta.size, 4096);
assert.equal(fileQuote.quote.text, 'Q4预算.xlsx');

const notifyMsg = parseWechatMessage({
  local_type: 318767153,
  content: '<msg><appmsg><mmreader><publisher><nickname>微信支付</nickname></publisher><template_detail><topline><key><word>付款金额</word></key><value><word>￥68.00</word></value></topline><lines><line><key><word>收款方</word></key><value><word>咖啡店</word></value></line></lines></template_detail></mmreader></appmsg></msg>',
}, false);
assert.equal(notifyMsg.type, 49);
assert.equal(notifyMsg.rich.kind, 'notice');
assert.equal(notifyMsg.rich.label, '微信支付');
assert.equal(notifyMsg.rich.title, '付款金额：￥68.00');
assert.match(notifyMsg.rich.description, /收款方：咖啡店/);
