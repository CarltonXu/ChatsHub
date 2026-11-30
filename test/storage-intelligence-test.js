'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {safeFilters,sensitiveFile,createStorageIntelligence,fingerprint,visualDistance,parseAdvice}=require('../src/storage/intelligence');
test('text model output can only add recognized read-only filters',()=>{
  const f=safeFilters({kind:'video',minMB:100,olderDays:90,duplicates:true,q:'  测试  ',ids:['anything'],action:'trash',sql:'DELETE'});
  assert.deepEqual(Object.keys(f),['kind','q','min','before','duplicates']);assert.equal(f.min,104857600);assert.equal(f.q,'测试');
  assert.deepEqual(safeFilters({kind:'trash',minMB:-1,olderDays:'9',duplicates:'true'}),{});
  assert.equal(sensitiveFile('2024 年合同扫描'),true);assert.equal(sensitiveFile('Bank Statement.pdf'),true);assert.equal(sensitiveFile('假期照片'),false);
});
test('local visual fingerprint separates opposing gradients and rejects unsupported pixels',()=>{
  const pixels=Buffer.alloc(9*8*4),reversed=Buffer.alloc(9*8*4);
  for(let i=0;i<72;i++){pixels[i*4]=i%9;reversed[i*4]=8-i%9;}
  assert.equal(visualDistance(fingerprint(pixels),fingerprint(pixels)),0);
  assert.equal(visualDistance(fingerprint(pixels),fingerprint(reversed)),64);
  assert.equal(visualDistance(fingerprint(Buffer.alloc(8)),fingerprint(reversed)),null);
});
test('external filter model requires confirmation, and denied requests do not run the model',async()=>{
  let saved,confirms=0;
  const service=createStorageIntelligence({store:()=>({get:id=>id==='tested'?{tested:true,type:'compatible',base:'https://example.com/v1'}:null,credentials:()=>assert.fail('canceled request must not use credentials')}),vision:'unused',configGet:()=>saved,configSave:v=>{saved=v;},window:()=>null,dialog:{async showMessageBox(_w,opts){confirms++;assert.match(opts.detail,/只发送本次输入/);return {response:0};}}});
  assert.throws(()=>service.save({rules:'not-configured'}),{message:'model_unavailable'});
  assert.deepEqual(service.save({rules:'tested',images:'off',ocr:'vision'}),{rules:'tested',advice:'',images:'off',ocr:'vision'});
  assert.deepEqual(await service.rules('大于 100MB 的视频',()=>true),{canceled:true});assert.equal(confirms,1);
});
test('analysis validates model decisions; remote model receives confirmed metadata only',async()=>{
  const model={name:'测试模型',model:'test-1',type:'compatible',base:'https://example.test/v1',tested:true};
  let answer=0, networkCalls=0;
  const service=createStorageIntelligence({store:()=>({get:()=>model,credentials:()=>''}),configGet:()=>({advice:'model'}),
    dialog:{async showMessageBox(_w,options){assert.match(options.detail,/文件名可能含个人信息/);return {response:answer};}},window:()=>null,
    fetcher:async(url,request)=>{
      assert.equal(url,'https://example.test/v1/chat/completions');networkCalls++;
      const items=JSON.parse(JSON.parse(request.body).messages.at(-1).content);
      assert.deepEqual(items,[{ref:1,name:'报表.txt',kind:'document',bytes:25,modified:'2026-11-26',duplicate:false,protected:false}]);
      return Response.json({choices:[{message:{content:JSON.stringify({items:[
        {ref:1,decision:'delete',category:'工作资料',reason:'禁止的结论'},
        {ref:2,decision:'keep',category:'工作资料',reason:'未知 ID'},
        {ref:1,decision:'review',category:'工作资料',reason:'名称显示可能是报表，需要核对。'},
      ]})}}]});
    }});
  assert.equal(await service.authorizeAdvice(1,()=>true),null);assert.equal(networkCalls,0);
  answer=1;const target=await service.authorizeAdvice(1,()=>true);
  const found=await service.analyzeAdvice(target,[{ref:1,name:'报表.txt',kind:'document',bytes:25,modified:'2026-11-26',duplicate:false,protected:false,excerpt:'私密正文',path:'/private/path',chat:'私密会话'}],()=>true);
  assert.deepEqual([...found.entries()],[[1,{decision:'review',category:'工作资料',reason:'名称显示可能是报表，需要核对。'}]]);
  assert.equal(networkCalls,1);
  assert.throws(()=>parseAdvice('{"items":[{"ref":9}]}',new Set([1])),{message:'advice_response'});
});
test('local model can read an excerpt only after checking the installed GGUF catalog',async()=>{
  const model={name:'本机模型',model:'fixture',type:'ollama',base:'http://127.0.0.1:11434',tested:true};
  const requested=[];
  const service=createStorageIntelligence({store:()=>({get:()=>model,credentials:()=>''}),configGet:()=>({advice:'model'}),
    dialog:{showMessageBox:()=>assert.fail('local model does not need external confirmation')},
    fetcher:async(url,request)=>{
      requested.push(url);
      if(url.endsWith('/api/tags'))return Response.json({models:[{name:'fixture',size:20,details:{format:'gguf'}}]});
      assert.equal(JSON.parse(JSON.parse(request.body).messages.at(-1).content)[0].excerpt,'本机摘录');
      return Response.json({message:{content:'{"items":[{"ref":1,"decision":"keep","category":"工作资料","reason":"摘录表明是内部资料。"}]}'}});
    }});
  const target=await service.authorizeAdvice(1,()=>true);
  assert.equal((await service.analyzeAdvice(target,[{ref:1,name:'抽样.txt',excerpt:'本机摘录',excerptKind:'本机文本摘录'}],()=>true)).get(1).decision,'keep');
  assert.deepEqual(requested,['http://127.0.0.1:11434/api/tags','http://127.0.0.1:11434/api/chat']);
});
