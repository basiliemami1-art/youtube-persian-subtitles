'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
const segmenter=require('../content/segmenter.js'),workflow=require('../content/workflow.js');
function setup(onTranslate) {
  const video={currentTime:0},checkpoints=[],requests=[];
  const document={title:'Demo',addEventListener(){},querySelector(){return null;},
    getElementById(){return {querySelector(){return video;}};},
    createElement(){return {getContext(){return {measureText:t=>({width:t.length*10})};}};}};
  const s={document,window:{addEventListener(){}},location:{href:'https://www.youtube.com/watch?v=test'},
    PFSSegmenter:segmenter,PFSWorkflow:workflow,setTimeout:(fn,ms)=>setTimeout(fn,ms===800?0:ms),clearTimeout,setInterval(){},console,
    chrome:{storage:{sync:{onChanged:{addListener(){}}}},runtime:{onMessage:{addListener(){}},async sendMessage(msg){
      if(msg.type==='TRANSLATE_BATCH'){requests.push(msg);return onTranslate(msg,s.hooks,requests.length);}
      if(msg.type==='CACHE_SAVE'){checkpoints.push(structuredClone(msg));return {ok:true};}
      return {ok:true};
    }}}};
  let code=fs.readFileSync(path.join(__dirname,'..','content','content.js'),'utf8');
  code=code.slice(0,code.lastIndexOf('  (async function init() {'))+`tick=()=>{};showToast=()=>{};clearRender=()=>{};dubReset=()=>{};
    globalThis.hooks={state,translateCues,retranslateCue,loadCheckpoint,translationUnits,applyUnit,displayShape};})();`;
  vm.createContext(s);vm.runInContext(code,s);
  const state=s.hooks.state;state.settings.engine='local';state.cacheId='pfsCache:v3:'+'c'.repeat(64);
  state.cues=Array.from({length:12},(_,i)=>({start:i*5000,end:i*5000+4500,text:'Sentence '+i+'.'}));
  return {...s.hooks,video,requests,checkpoints};
}
test('first usable batch becomes visible immediately; missing outputs alone are retried and checkpointed',async()=>{
  const a=setup((msg,hooks,n)=>{
    if(n===2)assert.equal(hooks.state.partialDisplayReady,true);
    return {ok:true,translations:msg.texts.map((t,i)=>n===1&&i===1?null:'ترجمه '+t)};
  });
  assert.equal(await a.translateCues(0),true);
  assert.ok(a.requests[0].texts.length<=3);
  assert.equal(a.requests.flatMap(r=>r.texts).filter(t=>t==='Sentence 0.').length,1);
  assert.equal(a.requests.flatMap(r=>r.texts).filter(t=>t==='Sentence 1.').length,2);
  assert.equal(a.checkpoints.flatMap(c=>c.updates).length,12);
});
test('navigation while a request is pending cannot change the new video or its status',async()=>{
  let resolveRequest;
  const a=setup(()=>new Promise(resolve=>{resolveRequest=resolve;}));
  const work=a.translateCues(0);
  await Promise.resolve();
  a.state.generation=1;a.state.cues=[{start:0,end:1000,text:'New video.'}];a.state.status='waiting';
  resolveRequest({ok:true,translations:['پاسخ قدیمی']});
  assert.equal(await work,false);assert.equal(a.state.cues[0].fa,undefined);assert.equal(a.state.status,'waiting');assert.equal(a.checkpoints.length,0);
});
test('persistent errors stop after bounded attempts without losing completed subtitles',async()=>{
  const a=setup(()=>({ok:false,error:'offline'}));
  a.state.cues[0].fa='ترجمهٔ آماده';
  assert.equal(await a.translateCues(0),false);
  assert.equal(a.state.status,'partial');assert.equal(a.state.cues[0].fa,'ترجمهٔ آماده');
  assert.ok(a.requests.length<=3);assert.ok(a.requests.every(r=>!r.texts.includes('Sentence 0.')));
});
test('manual retranslation preserves old text on failure and replaces the complete sentence on success',async()=>{
  let fail=true;
  const a=setup(()=>fail?{ok:false,error:'offline'}:{ok:true,translations:['ترجمهٔ بهتر']});
  a.state.cues[0].fa='ترجمهٔ قبلی';
  await assert.rejects(()=>a.retranslateCue(0),/offline/);assert.equal(a.state.cues[0].fa,'ترجمهٔ قبلی');
  fail=false;await a.retranslateCue(0);assert.equal(a.state.cues[0].fa,'ترجمهٔ بهتر');assert.equal(a.requests[1].forceRefresh,true);
  assert.equal(a.checkpoints.length,1);assert.equal(a.state.retranslating.size,0);
});
test('semantic unit keeps the complete Persian sentence for rendering across all source cues',()=>{
  const a=setup(()=>({ok:true,translations:[]}));
  a.state.cues=[
    {start:0,end:1400,text:'so the thing that I really want to'},
    {start:1400,end:3000,text:'talk about today is this model'}
  ];
  const unit=a.translationUnits()[0];
  const fa='چیزی که امروز واقعاً می‌خواهم درباره‌اش صحبت کنم، همین مدل است.';
  a.applyUnit(unit,fa,false);
  assert.equal(a.state.cues[0].unitFa,fa);
  assert.equal(a.state.cues[1].unitFa,fa);
  assert.equal(a.displayShape(1).fa,fa);
  assert.equal(a.displayShape(1).start,0);
  assert.equal(a.displayShape(1).end,3000);
});
