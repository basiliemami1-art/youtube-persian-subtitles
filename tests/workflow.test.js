'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const w = require('../content/workflow.js');

test('manual terms override automatic terms and reject malformed lines', () => {
  const manual = w.parseGlossary('Model = مدل\nmodel = الگو\nAPI => رابط');
  assert.equal(manual.length, 2);
  assert.equal(w.mergeGlossary([{term:'MODEL',fa:'قدیمی'}],manual)[0].fa, 'الگو');
  assert.throws(() => w.parseGlossary('invalid line'), /هر خط/);
});
test('cache identity changes with reviewer model, terminology, text and timings', async () => {
  const settings = {engine:'hybrid',repairEngine:'gemini',geminiModel:'one',confidenceGate:-.09};
  const cues = [{start:0,end:1000,text:'model'}];
  const id = await w.fingerprint('video','en',cues,settings,'title');
  for (const patch of [{geminiModel:'two'},{customGlossary:'model = الگو'},{translationStyle:'formal'},{localUrl:'http://localhost:9999'}]) {
    assert.notEqual(await w.fingerprint('video','en',cues,{...settings,...patch},'title'),id);
  }
  assert.notEqual(await w.fingerprint('video','en',[{...cues[0],text:'other'}],settings,'title'),id);
  assert.notEqual(await w.fingerprint('video','en',[{...cues[0],end:1100}],settings,'title'),id);
  assert.equal(await w.fingerprint('video','en',cues,{...settings,fontSize:30,subtitleDelay:500,bilingual:true},'title'),id);
});
test('seeking moves the NEXT batch to the new playhead without duplicating in-flight work', () => {
  const cues=Array.from({length:100},(_,i)=>({start:i*5000,end:i*5000+4000,text:'sentence'}));
  const units=cues.map((c,i)=>({...c,members:[i]}));
  const q=new w.TranslationQueue(units,cues);
  assert.deepEqual(q.take(0,3),[0,1,2]);
  assert.deepEqual(q.take(300000,3),[60,61,62]);
  q.finish([0,1,2],[true,false,true]);
  assert.deepEqual(q.take(5000,1),[1]);
  q.finish([1],[false]);
  assert.ok(!q.take(5000,3).includes(1));
});
test('resuming skips completed units, includes drafts awaiting review, and bounds initial work by time', () => {
  const cues=Array.from({length:10000},(_,i)=>({start:i*5000,end:i*5000+4000,text:'sentence',fa:i===0?'فارسی':''}));
  cues[1].fa='پیش‌نویس';cues[1].reviewPending=true;
  const q=new w.TranslationQueue(cues.map((c,i)=>({...c,members:[i]})),cues);
  assert.deepEqual(q.take(0,80),[1,2,3]);
  assert.equal(q.remaining,9999);
});
test('SRT uses sequential indices, milliseconds, delayed timings and bilingual text', () => {
  const cues=[{start:1250,end:2500,text:'Hello',fa:'سلام'},{start:3000,end:4000,text:'pending'}, {start:3600500,end:3601900,text:'Bye',fa:'خداحافظ'}];
  assert.equal(w.toSrt(cues,250,true), '1\n00:00:01,500 --> 00:00:02,750\nسلام\nHello\n\n2\n01:00:00,750 --> 01:00:02,150\nخداحافظ\nBye\n');
  assert.equal(w.toSrt(cues,-3000).split('\n')[1], '00:59:57,500 --> 00:59:58,900');
});

test('SRT semantic units are deduplicated, paged and never exceed two Persian lines', () => {
  const long = 'این ترجمهٔ کامل یک واحد معنایی است که باید بدون شکستن ساختار جمله روی چند صفحهٔ خوانا نمایش داده شود و هیچ کلمه‌ای هم گم نشود';
  const cues = [0, 1, 2].map(i => ({
    start: i * 1500, end: (i + 1) * 1500, text: 'source ' + i,
    fa: long.split(' ').slice(i * 5, i * 5 + 5).join(' '),
    unitKey: '0:2', unitFa: long, unitSource: 'the complete source sentence',
    unitStart: 0, unitEnd: 4500, unitFirst: 0, unitLast: 2
  }));
  const srt = w.toSrt(cues);
  const blocks = srt.trim().split(/\n\n/);
  assert.ok(blocks.length >= 2, 'متن بلند باید صفحه‌بندی شود');
  const rendered = blocks.flatMap(block => block.split('\n').slice(2)).join(' ');
  assert.equal(rendered.replace(/\s+/g, ' ').trim(), long);
  for (const block of blocks) {
    assert.ok(block.split('\n').slice(2).length <= 2, 'هر cue حداکثر دو خط فارسی دارد');
  }
});
test('paging preserves every word, at most two lines per page and the measured width', () => {
  const text='این یک جملهٔ بلند است، که باید با اندازهٔ ثابت و بدون حذف کلمه روی صفحه نمایش داده شود.';
  const pages=w.layoutPages(text,65,t=>t.length*3,2);
  assert.ok(pages.length>1);
  assert.equal(pages.flatMap(p=>p.lines.flat()).join(' '),text);
  for(const p of pages){assert.ok(p.lines.length<=2);for(const l of p.lines)assert.ok(l.join(' ').length*3<=65);}
  assert.equal(w.searchText('مي‌تواند كد'), w.searchText('می تواند کد'));
});
