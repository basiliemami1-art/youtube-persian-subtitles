/**
 * بارگذاری content.js در یک sandbox، برای تست توابع داخلی‌اش.
 *
 * content.js یک IIFE است و چیزی صادر نمی‌کند، پس نمی‌شود require‌اش کرد.
 * ترفند: متن فایل را درست پیش از تابع init می‌بُریم (که سراغ DOM و شبکه
 * می‌رود)، چند تابعِ وابسته به DOM را خنثی می‌کنیم، و به‌جای init یک شیء
 * قلاب می‌گذاریم که توابع خواسته‌شده را بیرون می‌دهد.
 *
 * این الگو از tests/content-workflow.test.js آمده؛ اینجا مشترک شده تا
 * فایل‌های تست تازه مجبور نباشند دوباره بنویسندش.
 */
'use strict';

const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const segmenter = require('../content/segmenter.js');
const workflow = require('../content/workflow.js');

const SOURCE = fs.readFileSync(
  path.join(__dirname, '..', 'content', 'content.js'), 'utf8'
);
const INIT_MARKER = '  (async function init() {';

/**
 * @param expose نام توابع داخلیِ content.js که می‌خواهید در دسترس باشند.
 *               نامِ ناموجود باعث ReferenceError می‌شود — که خودش مفید است:
 *               اگر تابعی حذف یا تغییرنام داد، تست بی‌صدا رد نمی‌شود.
 * @param onTranslate پاسخ به پیام TRANSLATE_BATCH.
 */
function loadContent({ expose = [], onTranslate, onMessage } = {}) {
  const docListeners = [];
  const video = { currentTime: 0 };
  const requests = [];
  const checkpoints = [];

  const doc = {
    title: 'Demo',
    addEventListener(type, fn, capture) { docListeners.push({ type, fn, capture }); },
    querySelector() { return null; },
    getElementById() { return { querySelector() { return video; } }; },
    createElement() {
      return {
        getContext() {
          return { measureText: (t) => ({ width: t.length * 10 }) };
        }
      };
    }
  };

  const sandbox = {
    document: doc,
    window: { addEventListener() {} },
    location: { href: 'https://www.youtube.com/watch?v=test' },
    PFSSegmenter: segmenter,
    PFSWorkflow: workflow,
    PFSTranscript: { create: () => ({ refresh() {}, highlight() {}, toggle() {} }) },
    setTimeout: (fn, ms) => setTimeout(fn, ms === 800 ? 0 : ms),
    clearTimeout,
    setInterval() {},
    console,
    chrome: {
      storage: { sync: { onChanged: { addListener() {} } } },
      runtime: {
        onMessage: { addListener() {} },
        async sendMessage(msg) {
          if (onMessage) {
            const result = onMessage(msg);
            if (result !== undefined) return result;
          }
          if (msg.type === 'TRANSLATE_BATCH') {
            requests.push(msg);
            return onTranslate
              ? onTranslate(msg, sandbox.hooks, requests.length)
              : { ok: true, translations: msg.texts.map((t) => 'ترجمه ' + t) };
          }
          if (msg.type === 'CACHE_SAVE') {
            checkpoints.push(structuredClone(msg));
            return { ok: true };
          }
          return { ok: true };
        }
      }
    }
  };

  const names = ['state'].concat(expose);
  let code = SOURCE.slice(0, SOURCE.lastIndexOf(INIT_MARKER));
  code += 'tick=()=>{globalThis.__tickCalls=(globalThis.__tickCalls||0)+1;};showToast=()=>{};clearRender=()=>{};dubReset=()=>{};'
    + 'globalThis.hooks={' + names.join(',') + '};})();';

  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'content.js' });

  const hooks = sandbox.hooks;
  hooks.state.cacheId = 'pfsCache:v3:' + 'c'.repeat(64);
  return Object.assign(hooks, {
    video, requests, checkpoints, sandbox, docListeners,
    tickCalls: () => sandbox.__tickCalls || 0
  });
}

/** ساخت سریع چند خط زیرنویس با فاصلهٔ دلخواه. */
function makeCues(specs) {
  return specs.map(([start, end, fa]) => ({
    start, end, text: 'source ' + start, fa: fa === undefined ? 'متن فارسی' : fa
  }));
}

module.exports = { loadContent, makeCues };
