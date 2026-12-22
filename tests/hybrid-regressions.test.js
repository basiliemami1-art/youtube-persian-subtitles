'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { loadContent } = require('./content-harness');

function background(fetchImpl) {
  let listener;
  const s = { console, AbortController, clearTimeout,
    setTimeout: (fn, ms) => setTimeout(fn, ms === 1000 || ms === 150 ? 0 : ms),
    fetch: fetchImpl || (() => { throw new Error('Unexpected network'); }),
    chrome: { runtime: { onMessage: { addListener(fn) { listener = fn; } } } }
  };
  vm.createContext(s);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8'), s);
  return { s, message: msg => new Promise(resolve => listener(msg, {}, resolve)) };
}
const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
const msg = { repairEngine: 'gemini', confidenceGate: -.09 };

test('low confidence alone triggers review, while the chosen threshold is respected', async () => {
  const { s } = background();
  let count = 0;
  s.translateLocal = async () => [{ text: 'ترجمهٔ این جمله آماده است.', confidence: -.2 }];
  s.repairTranslations = async () => { count++; return ['این جمله اصلاح شده است.']; };
  await s.handleLocalBatch(['This sentence is ready.'], 'en', 'fa', 'hybrid', { ...msg, confidenceGate: -.3 });
  assert.equal(count, 0);
  await s.handleLocalBatch(['This sentence is ready.'], 'en', 'fa', 'hybrid', msg);
  assert.equal(count, 1);
});

test('empty and truncated local drafts remain eligible for repair', async () => {
  const { s } = background();
  s.translateLocal = async () => [{ text: '', confidence: null }, { text: 'متن ناتمام', confidence: 0, truncated: true }];
  s.repairTranslations = async texts => texts.map(() => 'متن کامل');
  const result = await s.handleLocalBatch(['one', 'two'], 'en', 'fa', 'hybrid', msg);
  assert.deepEqual([...result], ['متن کامل', 'متن کامل']);
  assert.equal(result.reviewPending.length, 0);
});

test('duplicate lines use one inference and one review and keep pending IDs', async () => {
  const { s } = background();
  let localLines, reviewLines;
  s.translateLocal = async texts => { localLines = [...texts]; return texts.map(() => ({ text: 'پیش‌نویس', confidence: -.4 })); };
  s.repairTranslations = async texts => { reviewLines = [...texts]; throw new Error('Invalid API key'); };
  const result = await s.handleLocalBatch(['same', '', 'same'], 'en', 'fa', 'hybrid', msg);
  assert.deepEqual(localLines, ['same']);
  assert.deepEqual(reviewLines, ['same']);
  assert.deepEqual([...result], ['پیش‌نویس', '', 'پیش‌نویس']);
  assert.deepEqual([...result.reviewPending], [0, 2]);
  assert.match(result.reviewError, /Invalid API key/);
});

test('runtime response includes the actual review failure', async () => {
  const b = background();
  b.s.translateLocal = async () => [{ text: 'پیش‌نویس', confidence: -.4 }];
  b.s.repairTranslations = async () => { throw new Error('quota exhausted'); };
  const result = await b.message({ ...msg, type: 'TRANSLATE_BATCH', engine: 'hybrid', texts: ['hello'], sourceLang: 'en' });
  assert.equal(result.ok, true);
  assert.match(result.reviewError, /quota exhausted/);
});

test('unsupported language is rejected before model inference', async () => {
  const { s } = background();
  await assert.rejects(s.handleLocalBatch(['Bonjour'], 'fr', 'fa', 'local', msg), /فقط انگلیسی/);
  await assert.rejects(s.handleLocalBatch(['Hello'], 'en', 'de', 'local', msg), /فقط انگلیسی/);
});

test('normalized scores do not vary with output length; legacy token scores convert correctly', async () => {
  const response = { confidenceScale: 'ct2-length-normalized-v1', translations: [
    { text: 'کوتاه', confidence: -.8, tokens: 2 }, { text: 'بلند', confidence: -.8, tokens: 20 }
  ] };
  const { s } = background(async () => json(response));
  assert.deepEqual((await s.translateLocal(['a', 'b'])).map(x => x.confidence), [-.08, -.08]);
  delete response.confidenceScale;
  response.translations.forEach(x => { x.confidence = -.8 / x.tokens; });
  assert.deepEqual((await s.translateLocal(['a', 'b'])).map(x => x.confidence), [-.08, -.08]);
});

test('cold start polls health and retries translation after readiness', async () => {
  const calls = [];
  const responses = [json({ loading: true }, 202), json({ ready: false }), json({ ready: true }), json({ translations: [{ text: 'سلام' }] })];
  const { s } = background(async url => { calls.push(url); return responses.shift(); });
  assert.equal((await s.translateLocal(['hello']))[0].text, 'سلام');
  assert.deepEqual(calls.map(x => x.split('/').pop()), ['translate', 'health', 'health', 'translate']);
});

test('model loading failures retain the diagnostic detail', async () => {
  let count = 0;
  const { s } = background(async () => ++count === 1 ? json({ loading: true }, 202) : json({ ready: false, error: 'model.bin missing' }));
  await assert.rejects(s.translateLocal(['hello']), /model.bin missing/);
});

test('invalid local items and server errors are not accepted as translations', async () => {
  const { s } = background(async () => json({ translations: [null] }));
  await assert.rejects(s.translateLocal(['hello']), /نامعتبر/);
  s.fetch = async () => json({ ok: false, error: 'missing dependency' }, 500);
  await assert.rejects(s.translateLocal(['hello']), /missing dependency/);
});

test('review prompts include surrounding context and preserve facts', async () => {
  const { s } = background();
  let prompt;
  s.llmJson = async (engine, model, system, user) => { prompt = user; return { translations: [{ id: 1, text: 'متن' }] }; };
  await s.repairTranslations(['He agreed.'], ['او قبول کرد.'], 'en', 'gemini', 'test', { prevContext: 'Ali arrived.', videoTitle: 'A story' });
  assert.match(prompt, /Ali arrived/);
  assert.match(prompt, /A story/);
  assert.match(prompt, /negation, number, name/);
});

test('number changes trigger review, while Persian digits and separators are equivalent', () => {
  const { s } = background();
  assert.ok(s.qualityScore('Load 25 files in 3 seconds.', '۲۵ فایل را در ۴ ثانیه بارگذاری کنید.', 0, -.09) >= 3);
  assert.ok(s.qualityScore('Load 1,000 files in 3.5 seconds.', '۱٬۰۰۰ فایل را در ۳٫۵ ثانیه بارگذاری کنید.', 0, -.09) < 3);
});

test('large review requests respect both the character and line budget', async () => {
  const { s } = background();
  const batches = [];
  s.translateLocal = async texts => texts.map(() => ({ text: 'متن '.repeat(200), confidence: -.4 }));
  s.repairTranslations = async (sources, drafts) => {
    batches.push(sources.reduce((sum, text, i) => sum + text.length + drafts[i].length, 0));
    return sources.map(() => 'بازبینی شد');
  };
  const sources = Array.from({ length: 30 }, (_, i) => i + ' source'.repeat(120));
  await s.handleLocalBatch(sources, 'en', 'fa', 'hybrid', msg);
  assert.ok(batches.length > 1);
  assert.ok(batches.every(size => size <= 12000));
});

test('switching reviewer shows its own settings without changing translation engine', () => {
  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, { value: '', hidden: false, disabled: false, textContent: '' });
    return nodes.get(id);
  };
  const s = { document: { getElementById: node, addEventListener() {} }, chrome: {}, console, setTimeout, clearTimeout };
  const code = fs.readFileSync(path.join(__dirname, '..', 'popup/popup.js'), 'utf8');
  vm.createContext(s);
  vm.runInContext(code.slice(0, code.lastIndexOf('(async function init()')), s);
  for (const name of ['gemini', 'deepseek', 'claude', 'openrouter', 'huggingface', 'aihubmix', 'bai']) {
    node('repairEngineSelect').value = name;
    s.applyEnginePanels('hybrid');
    assert.equal(node(name + 'Config').hidden, false);
    assert.equal(node('localConfig').hidden, false);
    assert.equal(node('hybridOnly').hidden, false);
  }
  s.applyEnginePanels('local');
  assert.equal(node('baiConfig').hidden, true);
  assert.equal(node('hybridOnly').hidden, true);
});

test('local drafts are visible and checkpointed while the reviewer is still pending', async () => {
  let release, reached;
  const waiting = new Promise(resolve => { reached = resolve; });
  const a = loadContent({ expose: ['translateCues'], onTranslate: msg => {
    if (msg.engine === 'local') return { ok: true, translations: ['پیش‌نویس محلی'] };
    return new Promise(resolve => { release = resolve; reached(); });
  } });
  a.state.settings.engine = 'hybrid';
  a.state.cues = [{ start: 0, end: 3000, text: 'A complete sentence.' }];
  const work = a.translateCues(0);
  await waiting;
  assert.equal(a.state.cues[0].fa, 'پیش‌نویس محلی');
  assert.equal(a.state.cues[0].reviewPending, true);
  assert.ok(a.checkpoints.length > 0);
  release({ ok: true, translations: ['نسخهٔ بازبینی‌شده'] });
  assert.equal(await work, true);
  assert.equal(a.state.cues[0].fa, 'نسخهٔ بازبینی‌شده');
  assert.equal(a.state.cues[0].reviewPending, false);
});
