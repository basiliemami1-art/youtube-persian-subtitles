/**
 * کلیدهای API فقط در سرویس‌ورکر: content.js کلید را نه می‌خواند، نه می‌گیرد و نه
 * می‌فرستد. به‌علاوهٔ رفتارهایی که از نسخهٔ ۱٫۱٫۰ آمده‌اند.
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { loadContent, makeCues } = require('./content-harness.js');

const ROOT = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');
const SECRET = 'SECRET-KEY-VALUE';

function background({ local = {}, sync = {}, fetch = async () => { throw new Error('Unexpected network'); } } = {}) {
  const hooks = { access: [], tabs: [], installed: [], changed: [] };
  let listener;
  const area = store => ({
    async get(keys) {
      const names = keys === null ? Object.keys(store) : [keys].flat();
      return Object.fromEntries(names.filter(k => k in store).map(k => [k, structuredClone(store[k])]));
    },
    async set(data) { Object.assign(store, JSON.parse(JSON.stringify(data))); },
    async remove(keys) { for (const key of [keys].flat()) delete store[key]; }
  });
  const sandbox = {
    console, URL, AbortController, TextEncoder, clearTimeout, fetch,
    setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 5)),
    chrome: {
      runtime: { onMessage: { addListener(fn) { listener = fn; } }, onInstalled: { addListener(fn) { hooks.installed.push(fn); } } },
      storage: {
        onChanged: { addListener(fn) { hooks.changed.push(fn); } },
        sync: area(sync),
        local: { ...area(local), async setAccessLevel(level) { hooks.access.push(level.accessLevel); } }
      },
      tabs: { async query() { return [{ id: 7 }]; }, async sendMessage(id, msg) { hooks.tabs.push(JSON.parse(JSON.stringify(msg))); } }
    }
  };
  vm.createContext(sandbox);
  sandbox.importScripts = file => vm.runInContext(read(file), sandbox);
  vm.runInContext(read('background.js'), sandbox);
  const send = msg => new Promise(resolve => listener(msg, {}, res => resolve(JSON.parse(JSON.stringify(res)))));
  return { send, hooks, local, sync };
}
const geminiReply = text => async (url, options) => {
  const body = { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({ translations: [{ id: 1, text }] }) }] } }] };
  return { ok: true, status: 200, headers: { get: () => null }, json: async () => body, text: async () => JSON.stringify(body) };
};
const pause = () => new Promise(resolve => setTimeout(resolve, 20));

test('the browser itself closes storage.local to the page script', () => {
  assert.deepEqual(background().hooks.access, ['TRUSTED_CONTEXTS']);
});

test('a key inside a page message is ignored; only the stored key is used', async () => {
  const seen = [];
  const reply = geminiReply('سلام');
  const bg = background({ local: { geminiApiKey: SECRET }, fetch: (url, o) => { seen.push(o.headers['x-goog-api-key']); return reply(); } });
  const res = await bg.send({ type: 'TRANSLATE_BATCH', engine: 'gemini', geminiModel: 'gemini-3.8-flash',
    geminiApiKey: 'from-page', texts: ['Hello'], sourceLang: 'en', targetLang: 'fa' });
  assert.equal(res.ok, true, res.error);
  assert.deepEqual([...new Set(seen)], [SECRET]);
});

test('the page learns whether a key exists, never its value', async () => {
  const bg = background({ local: { geminiApiKey: SECRET, customGlossary: 'model = مدل' } });
  const res = await bg.send({ type: 'LOCAL_SETTINGS' });
  assert.equal(res.hasKey.gemini, true);
  assert.equal(res.hasKey.claude, false);
  assert.equal(res.customGlossary, 'model = مدل');
  bg.hooks.changed.forEach(fn => fn({ geminiApiKey: { newValue: SECRET } }, 'local'));
  await pause();
  assert.deepEqual(bg.hooks.tabs[0].engines, ['gemini']);
  assert.ok(!JSON.stringify([res, bg.hooks.tabs]).includes(SECRET));
});

test('cache writes do not message every YouTube tab', async () => {
  const bg = background();
  bg.hooks.changed.forEach(fn => fn({ 'pfsCache:v3:x': { newValue: {} } }, 'local'));
  await pause();
  assert.equal(bg.hooks.tabs.length, 0);
});

test('keys synced by old versions move to local; a newer local key wins', async () => {
  const bg = background({ sync: { claudeApiKey: 'old', geminiApiKey: 'old', engine: 'claude' }, local: { geminiApiKey: 'new' } });
  await bg.send({ type: 'LOCAL_SETTINGS' });
  assert.deepEqual(bg.sync, { engine: 'claude' });
  assert.equal(bg.local.claudeApiKey, 'old');
  assert.equal(bg.local.geminiApiKey, 'new');
});

test('an update removes only the unreadable old cache', async () => {
  const bg = background({ local: { pfsCacheIndex: ['a'], 'pfsCache:vid:.en:fa:gemini': {}, 'pfsCache:v3:abc': { rows: {} }, pfsCheckpointIndexV3: ['x'], geminiApiKey: SECRET } });
  bg.hooks.installed.forEach(fn => fn());
  await pause();
  assert.deepEqual(Object.keys(bg.local).sort(), ['geminiApiKey', 'pfsCache:v3:abc', 'pfsCheckpointIndexV3']);
});

test('content.js names no key field and never touches storage.local', () => {
  const source = read('content/content.js');
  assert.doesNotMatch(source, /\w+ApiKey\s*:/);
  assert.doesNotMatch(source, /storage\.(?:local|onChanged)\s*[.;(]/);
});

test('content.js uses the reported key status', () => {
  const app = loadContent({ expose: ['missingApiKey', 'onLocalSettingsChanged'] });
  app.state.settings.engine = 'gemini';
  assert.equal(app.missingApiKey(), false, 'unknown status must not block translation');
  app.state.hasKey = { gemini: false };
  assert.equal(app.missingApiKey(), true);
  app.state.settings.engine = 'google';
  assert.equal(app.missingApiKey(), false);
  // کلیدِ موتوری که فعال نیست ترجمه را از نو شروع نمی‌کند
  app.state.cues = makeCues([[0, 1000]]);
  const generation = app.state.generation;
  app.onLocalSettingsChanged({ engines: ['claude'], hasKey: { claude: true }, customGlossary: '' });
  assert.equal(app.state.generation, generation);
});

test('cloud output is normalized before it is checked and shown', async () => {
  let calls = 0;
  const reply = geminiReply('من نمي دانم , چرا ?');
  const bg = background({ local: { geminiApiKey: SECRET }, fetch: url => { if (String(url).includes(':generateContent')) calls++; return reply(); } });
  const res = await bg.send({ type: 'TRANSLATE_BATCH', engine: 'gemini', geminiModel: 'gemini-3.8-flash',
    texts: ["I don't know, why?"], sourceLang: 'en', targetLang: 'fa' });
  assert.deepEqual(res.translations, ['من نمی‌دانم، چرا؟']);
  assert.equal(calls, 1, 'Arabic letters must not look like a lost negation');
});

test('Google rate limit: waits and stops, without one request per line', async () => {
  const urls = [];
  const bg = background({ fetch: async url => { urls.push(url); return { ok: false, status: 429, headers: { get: () => null } }; } });
  const res = await bg.send({ type: 'TRANSLATE_BATCH', engine: 'google', texts: Array.from({ length: 40 }, (_, i) => 'line ' + i), sourceLang: 'en' });
  assert.equal(res.ok, false);
  assert.match(res.error, /۴۲۹/);
  assert.equal(urls.length, 3);
  assert.ok(urls.every(url => url.includes('/translate_a/t?')));
});

test('files the extension loads exist and are packed in the release ZIP', () => {
  const manifest = JSON.parse(read('manifest.json'));
  const files = manifest.content_scripts.flatMap(script => [...script.js, ...(script.css || [])])
    .concat([...read('background.js').matchAll(/importScripts\('([^']+)'\)/g)].map(match => match[1]));
  const packed = /cp -R (.+) "\$package_dir\/"/.exec(read('.github/workflows/release.yml'))[1].split(' ');
  for (const file of files) {
    assert.ok(fs.existsSync(path.join(ROOT, file)), file);
    assert.ok(packed.includes(file.split('/')[0]), file + ' is missing from the ZIP');
  }
});
