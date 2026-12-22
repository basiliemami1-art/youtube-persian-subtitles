/* Synthetic browser environment for exercising the unmodified extension scripts. */
'use strict';
const realFetch=window.fetch.bind(window);
let fixtureStore={},fixtureMessages=[],fixtureChanges=[],fixtureSync=[],fixtureCalls=0,fixtureNoCC=false;
const fixtureReady=realFetch('/fixture-store').then(r=>r.json()).then(data=>{fixtureStore=data;(fixtureStore.local||={}).geminiApiKey||='fixture-only';});
const fixtureDefaults={engine:'local',bilingual:true,dubEnabled:false};
function dispatch(message){return new Promise(resolve=>{
  for(const fn of fixtureMessages){let replied=false;const async=fn(message,{},value=>{replied=true;resolve(value);});if(async||replied)return;}
  resolve(null);
});}
function area(name){return {
  async get(keys){await fixtureReady;const data=fixtureStore[name]||{};if(keys===null)return {...data};if(typeof keys==='string')return {[keys]:data[keys]};if(Array.isArray(keys))return Object.fromEntries(keys.map(k=>[k,data[k]]));return {...keys,...(name==='sync'?fixtureDefaults:{}),...data};},
  async set(patch){await fixtureReady;fixtureStore[name]||={};const changes={};for(const [key,value]of Object.entries(patch)){changes[key]={oldValue:fixtureStore[name][key],newValue:value};fixtureStore[name][key]=value;}await realFetch('/fixture-store',{method:'POST',body:JSON.stringify(fixtureStore)});fixtureChanges.forEach(fn=>fn(changes,name));if(name==='sync')fixtureSync.forEach(fn=>fn(changes));},
  onChanged:{addListener:fn=>fixtureSync.push(fn)},
  async remove(keys){for(const key of [keys].flat())delete fixtureStore[name]?.[key];await realFetch('/fixture-store',{method:'POST',body:JSON.stringify(fixtureStore)});}
};}
window.chrome={storage:{sync:area('sync'),local:area('local'),onChanged:{addListener:fn=>fixtureChanges.push(fn)}},runtime:{onMessage:{addListener:fn=>fixtureMessages.push(fn)},sendMessage:dispatch},tabs:{query:async()=>[{id:1,url:'https://www.youtube.com/watch?v=fixture'}],sendMessage:async(id,msg)=>dispatch(msg)}};
const sources=Array.from({length:120},(_,i)=>`Sentence ${i+1}. We deploy the model and check the results.`);
const translated=i=>i%3===0?'برای انتشار مدل باید نخست نتیجه‌های آزمایش را با دقت بررسی کنیم، سپس تغییرها را ثبت کنیم تا همهٔ اعضای گروه بتوانند روند کار را به‌درستی دنبال کنند.':i%3===1?'این مدل به ما کمک می‌کند نتیجهٔ بهتری بگیریم.':'پس از بررسی نتیجه‌ها، نسخهٔ تازه را منتشر می‌کنیم.';
window.fetch=async(input,options={})=>{
  const url=String(input);
  if(url.includes('/api/timedtext'))return new Response(JSON.stringify({events:sources.map((text,i)=>({tStartMs:i*5000,dDurationMs:4500,segs:[{utf8:text}]}))}),{status:200});
  if(url.includes('/translate')||url.includes('generativelanguage.googleapis.com')){
    fixtureCalls++;await new Promise(r=>setTimeout(r,350));
    if(document.getElementById('offline').checked)throw new Error('Fixture offline');
    const body=JSON.parse(options.body);
    if(body.lines)return new Response(JSON.stringify({translations:body.lines.map(text=>({text:translated(Number(text.match(/Sentence (\d+)/)?.[1]||1)),confidence:-.01}))}));
    const user=body.contents[0].parts[0].text;
    const lines=[...user.matchAll(/^(\d+)\. (.+)$/gm)];
    const result=lines.length?{translations:lines.map((m,i)=>user.includes('DRAFT:')?{id:Number(m[1]),text:'ترجمهٔ بازبینی‌شدهٔ جمله.'}:'ترجمهٔ تازه و روان این جمله.')}: {topic:'software',register:'formal',glossary:[{term:'model',fa:'مدل'}]};
    return new Response(JSON.stringify({candidates:[{content:{parts:[{text:JSON.stringify(result)}]}}]}));
  }
  throw new Error('Fixture blocks external network: '+url);
};
document.addEventListener('PFS_GET_PLAYER_DATA',ev=>document.dispatchEvent(new CustomEvent('PFS_PLAYER_DATA',{detail:JSON.stringify({requestId:ev.detail,videoId:new URLSearchParams(location.search).get('v'),tracks:fixtureNoCC?[]:[{baseUrl:location.origin+'/api/timedtext',languageCode:'en',name:'English',vssId:'.en',isTranslatable:true}]})})));
const fixtureVideo=document.querySelector('video');
fixtureVideo.currentTime=1;
document.getElementById('seek').oninput=e=>{fixtureVideo.currentTime=Number(e.target.value);document.getElementById('clock').textContent=e.target.value;};
document.getElementById('narrow').onclick=()=>{document.getElementById('movie_player').style.width='360px';};
document.getElementById('wide').onclick=()=>{document.getElementById('movie_player').style.width='800px';};
document.getElementById('fullscreen').onclick=()=>{const p=document.getElementById('movie_player');p.classList.add('ytp-fullscreen');p.requestFullscreen();};
document.addEventListener('fullscreenchange',()=>{if(!document.fullscreenElement)document.getElementById('movie_player').classList.remove('ytp-fullscreen');});
document.getElementById('ad').onclick=()=>document.getElementById('movie_player').classList.toggle('ad-showing');
document.getElementById('clear').onclick=async()=>{await realFetch('/fixture-store',{method:'POST',body:'{}'});location.reload();};
document.getElementById('no-cc').onclick=()=>{fixtureNoCC=true;history.pushState({},'', '/watch?v=no-cc');document.dispatchEvent(new Event('yt-navigate-finish'));};
document.getElementById('other').onclick=()=>{fixtureNoCC=false;history.pushState({},'', '/watch?v=other');document.dispatchEvent(new Event('yt-navigate-finish'));};
setInterval(async()=>{const s=await dispatch({type:'GET_STATE'});document.getElementById('result').textContent=JSON.stringify({calls:fixtureCalls,status:s?.status,ready:s?.readyCount,total:s?.totalCount,time:fixtureVideo.currentTime});},400);
fixtureReady.then(()=>{document.getElementById('popup').src='/popup/popup.html';});
document.addEventListener('click',async event=>{
  const link=event.target.closest?.('a[download]');
  if(!link)return;
  const text=await realFetch(link.href).then(r=>r.text());
  document.getElementById('download-result').textContent=JSON.stringify({filename:link.download,characters:text.length,preview:text.slice(0,220)});
});
