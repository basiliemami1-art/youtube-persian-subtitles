'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { response, geminiOk, promptLines, makeStorage, loadBackground } = require('./helpers/harness.js');

const KEY = 'test-gemini-key';
const withKey = () => makeStorage({ local: { geminiApiKey: KEY } });
const lines = (n, p = 'line') => Array.from({ length: n }, (_, i) => `${p} ${i}`);
const batch = (texts, extra = {}) => ({ type: 'TRANSLATE_BATCH', engine: 'gemini', texts, sourceLang: 'en', targetLang: 'fa', ...extra });
const echo = (opts) => geminiOk({ translations: promptLines(opts).lines.map((l) => ({ id: l.id, fa: `ترجمه ${l.text}` })) });

test('translations are matched by id, even when the model reorders them', async () => {
  const { send } = loadBackground({
    storage: withKey(),
    fetch: async (url, opts) => {
      const items = promptLines(opts).lines.map((l) => ({ id: l.id, fa: `ترجمه ${l.text}` }));
      return geminiOk({ translations: items.reverse() });
    }
  });
  const r = await send(batch(lines(6)));
  assert.equal(r.ok, true);
  assert.deepEqual(r.translations, lines(6).map((t) => `ترجمه ${t}`));
});

test('a dropped id is re-requested alone; no line shifts', async () => {
  let calls = 0;
  const { send } = loadBackground({
    storage: withKey(),
    fetch: async (url, opts) => {
      calls++;
      const items = promptLines(opts).lines.map((l) => ({ id: l.id, fa: `ترجمه ${l.text}` }));
      return geminiOk({ translations: calls === 1 ? items.filter((x) => x.id !== 3) : items });
    }
  });
  const r = await send(batch(lines(8)));
  assert.deepEqual(r.translations, lines(8).map((t) => `ترجمه ${t}`));
  assert.equal(calls, 2);
});

test('plain-string answers with a wrong count are rejected and the batch is split', async () => {
  let calls = 0;
  const { send } = loadBackground({
    storage: withKey(),
    fetch: async (url, opts) => {
      calls++;
      const ls = promptLines(opts).lines;
      if (calls === 1) return geminiOk({ translations: ls.slice(1).map((l) => `ترجمه ${l.text}`) });
      return echo(opts);
    }
  });
  const r = await send(batch(lines(8)));
  assert.deepEqual(r.translations, lines(8).map((t) => `ترجمه ${t}`));
  assert.equal(calls, 3); // broken answer, then two halves
});

test('truncated JSON is recovered by splitting the batch', async () => {
  let calls = 0;
  const { send } = loadBackground({
    storage: withKey(),
    fetch: async (url, opts) => {
      calls++;
      if (calls === 1) return response(200, { candidates: [{ content: { parts: [{ text: '{"translations":[{"id":1' }] }, finishReason: 'MAX_TOKENS' }] });
      return echo(opts);
    }
  });
  const r = await send(batch(lines(8)));
  assert.equal(r.ok, true);
  assert.equal(r.translations.filter(Boolean).length, 8);
});

test('when one half of a split batch fails, the other half is kept', async () => {
  let calls = 0;
  const { send } = loadBackground({
    storage: withKey(),
    fetch: async (url, opts) => {
      calls++;
      if (calls === 1) return response(200, { candidates: [{ content: { parts: [{ text: '{"transl' }] } }] });
      if (calls === 2) return echo(opts);
      return response(503, { error: { message: 'down' } });
    }
  });
  const r = await send(batch(lines(10)));
  assert.equal(r.ok, true);
  assert.deepEqual(r.translations.slice(0, 5), lines(5).map((t) => `ترجمه ${t}`));
  assert.deepEqual(r.translations.slice(5), [null, null, null, null, null]);
});

test('next-line context is sent to the model', async () => {
  let user = '';
  const { send } = loadBackground({
    storage: withKey(),
    fetch: async (url, opts) => { user = promptLines(opts).user; return echo(opts); }
  });
  await send(batch(lines(2), { prevContext: 'before line', nextContext: 'after line' }));
  assert.match(user, /Preceding lines[\s\S]*before line/);
  assert.match(user, /Following lines[\s\S]*after line/);
});

test('Gemini per-minute limit: waits for retryDelay, then succeeds', async () => {
  let calls = 0;
  const { send } = loadBackground({
    storage: withKey(),
    fetch: async (url, opts) => (++calls === 1
      ? response(429, { error: { message: 'rpm', details: [{ retryDelay: '45s' }] } })
      : echo(opts))
  });
  const r = await send(batch(lines(3)));
  assert.equal(r.ok, true);
  assert.equal(calls, 2);
});

test('Gemini daily quota stops at once with a fatal error', async () => {
  let calls = 0;
  const { send } = loadBackground({
    storage: withKey(),
    fetch: async () => {
      calls++;
      return response(429, { error: { message: 'quota', details: [
        { violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] },
        { retryDelay: '20s' }
      ] } });
    }
  });
  const r = await send(batch(lines(3)));
  assert.equal(r.ok, false);
  assert.equal(r.fatal, true);
  assert.equal(calls, 1);
});

test('invalid key is fatal; any other 400 is not reported as a bad key', async () => {
  const bad = loadBackground({
    storage: withKey(),
    fetch: async () => response(400, { error: { message: 'API key not valid', details: [{ reason: 'API_KEY_INVALID' }] } })
  });
  const r1 = await bad.send(batch(lines(2)));
  assert.equal(r1.fatal, true);

  const other = loadBackground({
    storage: withKey(),
    fetch: async () => response(400, { error: { message: 'model not found' } })
  });
  const r2 = await other.send(batch(lines(2)));
  assert.equal(r2.ok, false);
  assert.equal(r2.fatal, false);
  assert.doesNotMatch(r2.error, /کلید/);
});

test('Google 429 does not fall back to one request per line', async () => {
  let calls = 0;
  const { send } = loadBackground({ fetch: async () => { calls++; return response(429, {}, { 'retry-after': '0' }); } });
  const r = await send({ type: 'TRANSLATE_BATCH', engine: 'google', texts: lines(80), sourceLang: 'en' });
  assert.equal(r.ok, false);
  assert.equal(calls, 4); // one request + three retries, then stop
});

test('Google 503 single-line fallback stops at the first failure', async () => {
  let calls = 0;
  const { send } = loadBackground({ fetch: async () => { calls++; return response(503, {}, { 'retry-after': '0' }); } });
  await send({ type: 'TRANSLATE_BATCH', engine: 'google', texts: lines(80), sourceLang: 'en' });
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(calls <= 8, `sent ${calls} requests`);
});

test('translations are normalized to Persian orthography', async () => {
  const { send } = loadBackground({
    storage: withKey(),
    fetch: async () => geminiOk({ translations: [{ id: 1, fa: 'او مي رود , چرا ?' }] })
  });
  const r = await send(batch(['he goes, why?']));
  assert.equal(r.translations[0], 'او می‌رود، چرا؟');
});

test('API keys come only from storage.local, never from the message', async () => {
  const seen = [];
  const { send } = loadBackground({
    storage: withKey(),
    fetch: async (url, opts) => { seen.push(opts.headers['x-goog-api-key']); return echo(opts); }
  });
  await send(batch(lines(1), { geminiApiKey: 'key-from-page' }));
  assert.deepEqual(seen, [KEY]);
});

test('missing key is fatal, and KEY_STATUS reports it without revealing the key', async () => {
  const storage = makeStorage();
  const { send } = loadBackground({ storage, fetch: async () => { throw new Error('no request expected'); } });
  const r = await send(batch(lines(1)));
  assert.equal(r.fatal, true);
  assert.deepEqual(await send({ type: 'KEY_STATUS', engine: 'gemini' }), { ok: true, hasKey: false });
  await storage.local.set({ geminiApiKey: KEY });
  const status = await send({ type: 'KEY_STATUS', engine: 'gemini' });
  assert.deepEqual(status, { ok: true, hasKey: true });
  assert.ok(!JSON.stringify(status).includes(KEY));
});

test('keys saved by older versions in storage.sync move to storage.local', async () => {
  const storage = makeStorage({ sync: { claudeApiKey: 'old-claude', engine: 'claude' } });
  const { send } = loadBackground({ storage, fetch: async () => response(500, {}) });
  await send({ type: 'MIGRATE_KEYS' });
  assert.equal(storage.data.local.claudeApiKey, 'old-claude');
  assert.equal('claudeApiKey' in storage.data.sync, false);
  assert.equal(storage.data.sync.engine, 'claude'); // other settings stay in sync
});
