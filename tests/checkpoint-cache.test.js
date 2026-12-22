'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source=fs.readFileSync(require('node:path').join(__dirname,'..','background.js'),'utf8');
function setup(store={}) {
  let listener, repairs=0, local=0;
  const s={ console,setTimeout,clearTimeout,AbortController,TextEncoder,
    chrome:{runtime:{onMessage:{addListener(fn){listener=fn;}}},storage:{local:{
      async get(key){return {[key]:structuredClone(store[key])};},
      async set(data){Object.assign(store,structuredClone(data));},
      async remove(keys){for(const key of [keys].flat())delete store[key];}
    }}},fetch(){throw new Error('Unexpected network');}};
  vm.createContext(s);vm.runInContext(source,s);
  s.translateLocal=async texts=>{local++;return texts.map(()=>({text:'زیر کاپوت',confidence:-.4}));};
  s.repairTranslations=async texts=>{repairs++;return texts.map(()=>'پشت صحنه');};
  return {s,counts:()=>({local,repairs}),message:msg=>new Promise(resolve=>listener(msg,{},resolve))};
}
const msg={repairEngine:'gemini',geminiModel:'gemini-3.8-flash',confidenceGate:-.09};
test('local -> hybrid reviews cached drafts, and hybrid -> local never returns repaired text',async()=>{
  const a=setup();
  await a.s.handleLocalBatch(['under the hood'],'en','fa','local',msg);
  assert.equal((await a.s.handleLocalBatch(['under the hood'],'en','fa','hybrid',msg))[0],'پشت صحنه');
  assert.equal((await a.s.handleLocalBatch(['under the hood'],'en','fa','local',msg))[0],'زیر کاپوت');
  assert.deepEqual(a.counts(),{local:1,repairs:1});
});
test('failed review stays retryable on the next request and preserves its confidence',async()=>{
  const a=setup();a.s.repairTranslations=async()=>{throw new Error('offline');};
  const first=await a.s.handleLocalBatch(['under the hood'],'en','fa','hybrid',msg);
  assert.deepEqual([...first.reviewPending],[0]);
  a.s.repairTranslations=async()=>['اصلاح شد'];
  const next=await a.s.handleLocalBatch(['under the hood'],'en','fa','hybrid',msg);
  assert.equal(next[0],'اصلاح شد');assert.equal(next.reviewPending.length,0);assert.equal(a.counts().local,1);
});
test('review model, gate and context changes invalidate only final translations',async()=>{
  const a=setup();
  // Use distinct supported selections: arbitrary names normalize to the same default.
  for(const patch of [{},{geminiModel:'gemini-3.7-flash'},{confidenceGate:-.04},{translationStyle:'formal'},{cacheScope:'another-video'}]) {
    await a.s.handleLocalBatch(['under the hood'],'en','fa','hybrid',{...msg,...patch});
  }
  assert.deepEqual(a.counts(),{local:1,repairs:5});
});
test('explicit retranslation bypasses both translation caches',async()=>{
  const a=setup();
  await a.s.handleLocalBatch(['under the hood'],'en','fa','hybrid',msg);
  await a.s.handleLocalBatch(['under the hood'],'en','fa','hybrid',{...msg,forceRefresh:true});
  assert.deepEqual(a.counts(),{local:2,repairs:2});
});
test('simultaneous checkpoints merge, survive a new worker and reject stale row writes',async()=>{
  const store={},a=setup(store),key='pfsCache:v3:'+'a'.repeat(64);
  const save=(updates)=>a.message({type:'CACHE_SAVE',key,total:3,updates});
  const replies=await Promise.all([save([{i:0,fa:'اول',at:1}]),save([{i:1,fa:'پیش‌نویس',at:2,reviewPending:true}])]);
  assert.ok(replies.every(r=>r.ok));
  await save([{i:0,fa:'اصلاح',at:5}]);await save([{i:0,fa:'کهنه',at:3}]);
  const b=setup(store);const result=await b.message({type:'CACHE_READ',key});
  assert.equal(result.entry.rows[0].fa,'اصلاح');assert.equal(result.entry.rows[1].reviewPending,true);
  assert.equal(result.entry.rows[2],undefined);
});
test('cache queue recovers after storage fails, and rejects arbitrary storage keys',async()=>{
  const a=setup(),key='pfsCache:v3:'+'b'.repeat(64);
  assert.equal((await a.message({type:'CACHE_SAVE',key:'settings',total:1,updates:[]})).ok,false);
  assert.equal((await a.message({type:'CACHE_SAVE',key,total:1,updates:[{i:0,fa:'سلام',at:1}]})).ok,true);
});
test('custom tone and matching manual terms trigger hybrid review even on confident drafts',async()=>{
  const a=setup();
  a.s.translateLocal=async texts=>texts.map(()=>({text:'این مدل به‌درستی کار می‌کند.',confidence:-.001}));
  await a.s.handleLocalBatch(['This model works correctly.'],'en','fa','hybrid',msg);
  assert.equal(a.counts().repairs,0);
  await a.s.handleLocalBatch(['This model works correctly.'],'en','fa','hybrid',{...msg,manualGlossary:[{term:'model',fa:'الگو'}]});
  await a.s.handleLocalBatch(['This model works correctly.'],'en','fa','hybrid',{...msg,translationStyle:'formal'});
  assert.equal(a.counts().repairs,2);
});
test('cloud prompt uses requested style and includes the manual rendering',()=>{
  const a=setup();
  const prompt=a.s.buildSubtitlePrompt(['A model.'],'en',{register:'casual',translationStyle:'formal',glossary:[{term:'model',fa:'الگو'}]});
  assert.match(prompt.user,/formal Persian/);assert.match(prompt.user,/model → الگو/);
});
test('production quality gate permits literal illness and known technical acronyms',()=>{
  const a=setup();
  assert.ok(a.s.qualityScore('She is sick today and cannot come to work.','او امروز بیمار است و نمی‌تواند سر کار بیاید.',-.001,-.09)<3);
  assert.ok(a.s.qualityScore('Use the HTTP API to send JSON to the server.','با رابط HTTP API دادهٔ JSON را به سرور بفرستید.',-.001,-.09)<3);
});
