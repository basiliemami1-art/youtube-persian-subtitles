/**
 * محیط آزمایشی: background.js و content.js واقعی را در vm اجرا می‌کند، با
 * chrome.* ساختگی، صفحه و پخش‌کنندهٔ ساختگی یوتیوب و سرویس ترجمهٔ ساختگی.
 * همهٔ تایمرها SPEED برابر سریع‌تر اجرا می‌شوند تا تست‌های تلاش دوباره کند نباشند.
 */
'use strict';
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const SPEED = 200;
const realSetTimeout = setTimeout;
const fastTimeout = (f, ms = 0, ...a) => realSetTimeout(f, Math.max(0, ms / SPEED), ...a);
const delay = (ms) => new Promise((r) => realSetTimeout(r, ms));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/** پاسخ HTTP ساختگی با رابطِ کافی برای کد افزونه. */
function response(status, body, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => (k.toLowerCase() in lower ? lower[k.toLowerCase()] : null) },
    json: async () => JSON.parse(text),
    text: async () => text,
    clone() { return response(status, body, headers); }
  };
}

/** پاسخ موفق Gemini که متنش obj (به‌صورت JSON) است. */
const geminiOk = (obj) => response(200, { candidates: [{ content: { parts: [{ text: JSON.stringify(obj) }] } }] });

/** خط‌های «[n] متن» از پرامپت کاربرِ یک درخواست Gemini. */
function promptLines(opts) {
  const user = JSON.parse(opts.body).contents[0].parts[0].text;
  const part = user.split('Lines:\n')[1] || '';
  const lines = part.split('\n').filter(Boolean).map((l) => {
    const m = /^\[(\d+)\] (.*)$/.exec(l);
    return { id: +m[1], text: m[2] };
  });
  return { user, lines };
}

/** chrome.storage ساختگی (دو ناحیهٔ local و sync) با شنوندهٔ مخصوص هر ناحیه. */
function makeStorage(initial = {}) {
  const data = { local: { ...(initial.local || {}) }, sync: { ...(initial.sync || {}) } };
  const listeners = { local: [], sync: [] };
  const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
  const area = (name) => ({
    async get(k) {
      if (k && typeof k === 'object' && !Array.isArray(k)) {
        const o = {};
        for (const key of Object.keys(k)) o[key] = key in data[name] ? clone(data[name][key]) : k[key];
        return o;
      }
      const keys = k == null ? Object.keys(data[name]) : [].concat(k);
      const o = {};
      for (const key of keys) if (key in data[name]) o[key] = clone(data[name][key]);
      return o;
    },
    async set(o) {
      const changes = {};
      for (const [k, v] of Object.entries(o)) {
        changes[k] = { oldValue: data[name][k], newValue: clone(v) };
        data[name][k] = clone(v);
      }
      listeners[name].forEach((f) => f(changes));
    },
    async remove(ks) { for (const k of [].concat(ks)) delete data[name][k]; },
    onChanged: { addListener: (f) => listeners[name].push(f) }
  });
  return { data, local: area('local'), sync: area('sync') };
}

/** background.js را بار می‌کند؛ send(msg) پاسخِ شنوندهٔ پیام را برمی‌گرداند. */
function loadBackground({ fetch, storage = makeStorage() }) {
  let listener = null;
  const ctx = vm.createContext({
    console, URL, URLSearchParams, setTimeout: fastTimeout, clearTimeout, fetch,
    chrome: {
      runtime: {
        onMessage: { addListener: (f) => { listener = f; } },
        onInstalled: { addListener() {} },
        onStartup: { addListener() {} }
      },
      storage: { local: storage.local, sync: storage.sync }
    }
  });
  ctx.self = ctx;
  ctx.importScripts = (...files) => files.forEach((f) => vm.runInContext(read(f), ctx, { filename: f }));
  vm.runInContext(read('background.js'), ctx, { filename: 'background.js' });
  // پاسخ از راه JSON کپی می‌شود: مثل پیام‌رسانی واقعیِ کروم، و اشیای vm هم به قلمروی تست می‌آیند
  const send = (msg) => new Promise((resolve) => {
    const done = (res) => resolve(res === undefined ? res : JSON.parse(JSON.stringify(res)));
    if (!listener(JSON.parse(JSON.stringify(msg)), {}, done)) resolve(undefined);
  });
  return { send, ctx, storage };
}

/** رویدادهای json3 ساختگی: هر دو رویداد یک جمله (پایان با نقطه) → یک خط گروه‌بندی‌شده. */
function makeJson3(nEvents) {
  return {
    events: Array.from({ length: nEvents }, (_, i) => ({
      tStartMs: i * 1000,
      dDurMs: 1000,
      segs: [{ utf8: `s${i} w` + (i % 2 ? ' .' : '') }]
    }))
  };
}

/**
 * content.js را با یک صفحهٔ ساختگیِ یوتیوب اجرا می‌کند و به background.js واقعی وصل
 * می‌کند. منتظر می‌ماند تا وضعیت به ready/error برسد.
 */
async function runContent({ fetch, storage, json3 = makeJson3(120), track, timeoutMs = 20000 }) {
  const bg = loadBackground({ fetch, storage });
  const listeners = {};
  const document = {
    title: 'Test video - YouTube',
    addEventListener: (t, f) => { (listeners[t] = listeners[t] || []).push(f); },
    removeEventListener: (t, f) => { listeners[t] = (listeners[t] || []).filter((x) => x !== f); },
    dispatchEvent(ev) {
      if (ev.type === 'PFS_GET_PLAYER_DATA') {
        const payload = {
          requestId: ev.detail,
          videoId: 'vid1',
          tracks: [track || { baseUrl: '/api/timedtext?v=vid1&lang=en', languageCode: 'en', vssId: '.en', kind: '', isTranslatable: true, name: 'English' }]
        };
        fastTimeout(() => (listeners.PFS_PLAYER_DATA || []).slice()
          .forEach((f) => f({ detail: JSON.stringify(payload) })), 5);
      }
      return true;
    },
    getElementById: () => null,
    querySelector: () => null
  };
  let contentListener = null;
  const sentMessages = []; // هر پیامی که content.js به background می‌فرستد
  const ctx = vm.createContext({
    console, URL, URLSearchParams,
    setTimeout: fastTimeout, clearTimeout, setInterval: () => 0,
    CustomEvent: class { constructor(type, o) { this.type = type; this.detail = o && o.detail; } },
    document,
    location: { href: 'https://www.youtube.com/watch?v=vid1', pathname: '/watch', search: '?v=vid1', origin: 'https://www.youtube.com' },
    getComputedStyle: () => ({ fontSize: '22px', lineHeight: '30px' }),
    fetch: async () => ({ ok: true, text: async () => JSON.stringify(json3) }),
    chrome: {
      runtime: {
        sendMessage: (msg) => { sentMessages.push(JSON.parse(JSON.stringify(msg))); return bg.send(msg); },
        onMessage: { addListener: (f) => { contentListener = f; } }
      },
      storage: {
        local: bg.storage.local,
        sync: bg.storage.sync,
        // content.js باید فقط به sync.onChanged گوش دهد؛ رویداد کلی ساختگی خطا می‌دهد
        get onChanged() { throw new Error('content.js must not use chrome.storage.onChanged'); }
      }
    }
  });
  ctx.self = ctx;
  ctx.window = ctx;
  vm.runInContext(read('lib/text-utils.js'), ctx, { filename: 'lib/text-utils.js' });
  vm.runInContext(read('content/content.js'), ctx, { filename: 'content/content.js' });

  const getState = () => new Promise((r) => contentListener({ type: 'GET_STATE' }, {}, r));
  const started = Date.now();
  let state;
  for (;;) {
    await delay(20);
    state = await getState();
    if (['ready', 'error', 'no_captions'].includes(state.status)) break;
    if (Date.now() - started > timeoutMs) throw new Error('timeout; last status ' + JSON.stringify(state));
  }
  await delay(50); // نوشتن‌های پایانیِ کش
  const cacheKey = Object.keys(bg.storage.data.local).find((k) => k.startsWith('pfsCache:'));
  return {
    state,
    cache: cacheKey ? bg.storage.data.local[cacheKey].fa : [],
    storage: bg.storage,
    sentMessages,
    message: (msg) => new Promise((r) => contentListener(msg, {}, r))
  };
}

module.exports = { ROOT, response, geminiOk, promptLines, makeStorage, loadBackground, runContent, makeJson3, delay, read };
