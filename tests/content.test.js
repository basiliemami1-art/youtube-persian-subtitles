'use strict';
/*
 * تست‌های سرتاسری: content.js و background.js واقعی با صفحهٔ ساختگیِ یوتیوب و
 * Gemini ساختگی. ۱۲۰ رویداد json3 به ۶۰ خطِ گروه‌بندی‌شده تبدیل می‌شوند؛ ترجمهٔ
 * ساختگیِ هر خط «FA(متن)» است، پس هر جابه‌جایی در هم‌ترازی فوراً دیده می‌شود.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { response, geminiOk, promptLines, makeStorage, runContent } = require('./helpers/harness.js');

const N = 60;
const expected = (i) => `FA(s${2 * i} w s${2 * i + 1} w .)`;
const storageWithKey = (local = {}) => makeStorage({ sync: { engine: 'gemini' }, local: { geminiApiKey: 'k', ...local } });

/** Gemini ساختگی؛ hook(lines, call) می‌تواند پاسخ را عوض کند. */
function fakeGemini(hook = () => null) {
  const log = { calls: [], glossaryAt: null, firstBatchAt: null };
  let call = 0;
  const fetch = async (url, opts) => {
    const { user, lines } = promptLines(opts);
    if (user.includes('"glossary"')) {
      log.glossaryAt = Date.now();
      return geminiOk({ topic: 'test', register: 'casual', glossary: [{ term: 's1', fa: 'اس‌یک' }] });
    }
    call++;
    if (log.firstBatchAt === null) log.firstBatchAt = Date.now();
    log.calls.push({ n: lines.length, user });
    const custom = hook(lines, call);
    if (custom) return custom;
    return geminiOk({ translations: lines.map((l) => ({ id: l.id, fa: `FA(${l.text})` })) });
  };
  return { fetch, log };
}

function assertAligned(cache) {
  cache.forEach((fa, i) => { if (fa) assert.equal(fa, expected(i), `line ${i} misaligned`); });
}

test('happy path: small first batch with glossary in parallel, context on both sides', async () => {
  const { fetch, log } = fakeGemini();
  const { state, cache } = await runContent({ fetch, storage: storageWithKey() });
  assert.equal(state.status, 'ready');
  assert.equal(cache.length, N);
  assert.equal(cache.filter(Boolean).length, N);
  assertAligned(cache);
  assert.deepEqual(log.calls.map((c) => c.n), [8, 25, 25, 2]);
  assert.ok(Math.abs(log.glossaryAt - log.firstBatchAt) < 100, 'glossary should run alongside the first batch');
  assert.ok(log.calls.slice(1).every((c) => c.user.includes('MANDATORY GLOSSARY')));
  assert.ok(log.calls[1].user.includes('Following lines'));
});

test('model drops a line: only that line is re-sent, nothing shifts', async () => {
  let dropped = false;
  const { fetch } = fakeGemini((lines) => {
    if (dropped || lines.length < 4) return null;
    dropped = true;
    return geminiOk({ translations: lines.filter((l) => l.id !== 3).map((l) => ({ id: l.id, fa: `FA(${l.text})` })) });
  });
  const { state, cache } = await runContent({ fetch, storage: storageWithKey() });
  assert.equal(state.status, 'ready');
  assert.equal(cache.filter(Boolean).length, N);
  assertAligned(cache);
});

test('transient 429s are retried and the whole video is translated', async () => {
  const { fetch } = fakeGemini((lines, call) => (call <= 2 ? response(429, { error: { message: 'slow' } }, { 'retry-after': '1' }) : null));
  const { state, cache } = await runContent({ fetch, storage: storageWithKey() });
  assert.equal(state.status, 'ready');
  assert.equal(cache.filter(Boolean).length, N);
});

test('service down for part of the video: partial result is shown and cached', async () => {
  const { fetch } = fakeGemini((lines) => (lines.some((l) => /^s(4|5)\d /.test(l.text)) ? response(503, { error: { message: 'down' } }) : null));
  const { state, cache } = await runContent({ fetch, storage: storageWithKey() });
  assert.equal(state.status, 'ready');
  const done = cache.filter(Boolean).length;
  assert.ok(done > 0 && done < N, `translated ${done}`);
  assert.match(state.statusDetail, /از/);
  assertAligned(cache);
});

test('half of a split batch fails: its lines are re-sent at the end', async () => {
  const { fetch, log } = fakeGemini((lines, call) => {
    if (call === 1) return response(200, { candidates: [{ content: { parts: [{ text: '{"transl' }] } }] });
    if (call >= 3 && call <= 6) return response(503, { error: { message: 'down' } });
    return null;
  });
  const { state, cache } = await runContent({ fetch, storage: storageWithKey() });
  assert.equal(state.status, 'ready');
  assert.equal(cache.filter(Boolean).length, N);
  assertAligned(cache);
  assert.equal(log.calls[log.calls.length - 1].n, 4);
});

test('resume: only lines missing from a partial cache are translated', async () => {
  const partial = Array.from({ length: N }, (_, i) => (i < 30 ? expected(i) : null));
  const { fetch, log } = fakeGemini();
  const storage = storageWithKey({ 'pfsCache:vid1:.en:fa:gemini:gemini-3.6-flash': { t: 1, fa: partial } });
  const { state, cache } = await runContent({ fetch, storage });
  assert.equal(state.status, 'ready');
  assert.equal(cache.filter(Boolean).length, N);
  assert.equal(log.calls.reduce((s, c) => s + c.n, 0), 30);
});

test('invalid key stops after one request with a clear error', async () => {
  const { fetch, log } = fakeGemini(() => response(400, { error: { message: 'API key not valid', details: [{ reason: 'API_KEY_INVALID' }] } }));
  const { state } = await runContent({ fetch, storage: storageWithKey() });
  assert.equal(state.status, 'error');
  assert.match(state.statusDetail, /کلید/);
  assert.equal(log.calls.length, 1);
});

test('missing key: asks for one without sending any translation request', async () => {
  const { fetch, log } = fakeGemini();
  const { state, message, storage } = await runContent({ fetch, storage: makeStorage({ sync: { engine: 'gemini' } }) });
  assert.equal(state.status, 'error');
  assert.match(state.statusDetail, /کلید/);
  assert.equal(log.calls.length, 0);
  // the popup saves a key and notifies the tab: translation starts by itself
  await storage.local.set({ geminiApiKey: 'k' });
  await message({ type: 'KEYS_CHANGED' });
  for (let i = 0; i < 200 && !(await message({ type: 'GET_STATE' })).status.startsWith('ready'); i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal((await message({ type: 'GET_STATE' })).status, 'ready');
});

test('content script never sends API keys in its messages', async () => {
  const { fetch } = fakeGemini();
  const { state, sentMessages } = await runContent({ fetch, storage: storageWithKey() });
  assert.equal(state.status, 'ready'); // translation still works without keys in messages
  assert.ok(sentMessages.length > 0);
  for (const m of sentMessages) {
    assert.deepEqual(Object.keys(m).filter((k) => /ApiKey$/i.test(k)), [], `message ${m.type} carries a key field`);
    assert.ok(!JSON.stringify(m).includes('"k"'), `message ${m.type} carries the key value`);
  }
});

test('a Persian source track is used as-is, with no translation request', async () => {
  const json3 = { events: [{ tStartMs: 0, dDurMs: 2000, segs: [{ utf8: 'او مي رود .' }] }] };
  const { fetch, log } = fakeGemini();
  const run = await runContent({
    fetch,
    storage: storageWithKey(),
    json3,
    track: { baseUrl: '/api/timedtext?v=vid1&lang=fa', languageCode: 'fa', vssId: '.fa', kind: '', isTranslatable: false, name: 'Persian' }
  });
  assert.equal(run.state.status, 'ready');
  assert.equal(log.calls.length, 0);
});
