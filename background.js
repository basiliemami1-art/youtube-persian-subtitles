/**
 * background.js — سرویس‌ورکر (Manifest V3)
 *
 * وظیفه: ترجمه دسته‌ای متن‌ها برای content.js.
 * درخواست‌های خارجی از اینجا ارسال می‌شوند چون سرویس‌ورکر با داشتن
 * host_permissions محدودیت CORS صفحه را ندارد (برخلاف content script).
 *
 * موتورها:
 *   - google : endpoint رایگان و بدون کلید translate.googleapis.com (پیش‌فرض)
 *   - libre  : LibreTranslate (آدرس و کلید API از تنظیمات کاربر)
 *
 * کش: نگاشت LRU در حافظه بر اساس (موتور + زبان مبدأ + زبان مقصد + متن)
 * تا خط‌های تکراری دوباره ترجمه نشوند.
 *
 * کلیدهای API: فقط در chrome.storage.local و فقط همین سرویس‌ورکر آن‌ها را می‌خواند؛
 * content script (که روی صفحهٔ یوتیوب اجرا می‌شود) هیچ‌وقت کلید را نمی‌بیند.
 */
'use strict';

importScripts('lib/text-utils.js'); // PfsText.normalizePersian

// ---- کلیدهای API ----
const API_KEY_NAMES = ['libreApiKey', 'claudeApiKey', 'geminiApiKey', 'deepseekApiKey', 'openrouterApiKey'];
const ENGINE_KEY = {
  claude: 'claudeApiKey', gemini: 'geminiApiKey', deepseek: 'deepseekApiKey', openrouter: 'openrouterApiKey'
};

/**
 * انتقال یک‌بارهٔ کلیدها از storage.sync (نسخه‌های قبلی) به storage.local.
 * sync با حساب گوگل همگام می‌شود و به content script هم داده می‌شد؛ local نه همگام
 * می‌شود و نه content script آن را برای کلید می‌خواند.
 */
let migration = null;
function migrateKeysFromSync() {
  if (!migration) {
    migration = (async () => {
      try {
        const old = await chrome.storage.sync.get(API_KEY_NAMES);
        const present = Object.keys(old).filter((k) => typeof old[k] === 'string');
        if (!present.length) return;
        const local = await chrome.storage.local.get(present);
        const toMove = {};
        for (const k of present) {
          if (old[k] && !local[k]) toMove[k] = old[k];
        }
        if (Object.keys(toMove).length) await chrome.storage.local.set(toMove);
        await chrome.storage.sync.remove(present);
      } catch { /* انتقال در اجرای بعدی دوباره امتحان می‌شود */
        migration = null;
      }
    })();
  }
  return migration;
}

chrome.runtime.onInstalled.addListener(() => { migrateKeysFromSync(); });
chrome.runtime.onStartup.addListener(() => { migrateKeysFromSync(); });

/** کلیدها را از storage.local می‌خواند (هر بار، تا تغییرِ تازهٔ پاپ‌آپ فوراً اعمال شود). */
async function getApiKeys() {
  await migrateKeysFromSync();
  const stored = await chrome.storage.local.get(API_KEY_NAMES);
  const keys = {};
  for (const k of API_KEY_NAMES) keys[k] = typeof stored[k] === 'string' ? stored[k] : '';
  return keys;
}

/** پیام content script همیشه بی‌کلید است؛ کلیدها این‌جا از storage افزوده می‌شوند. */
async function withApiKeys(msg) {
  const clean = { ...msg };
  for (const k of API_KEY_NAMES) delete clean[k];
  return { ...clean, ...(await getApiKeys()) };
}

/** یکدست‌سازی نگارش فارسیِ خروجی هر موتور (فقط وقتی مقصد فارسی است). */
function normalizeOutput(text, targetLang) {
  if (typeof text !== 'string' || (targetLang && targetLang !== 'fa')) return text;
  return PfsText.normalizePersian(text);
}

const GOOGLE_BATCH_URL = 'https://translate.googleapis.com/translate_a/t?client=dict-chrome-ex';
const GOOGLE_SINGLE_URL = 'https://translate.googleapis.com/translate_a/single?client=gtx&dt=t';
const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_VERSION = '2023-06-01';
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/models/';
const DEEPSEEK_URL = 'https://api.deepseek.com/chat/completions';
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
// موتورهایی که از مدل زبانی استفاده می‌کنند (پرامپت و مسیر مشترک دارند)
const LLM_ENGINE_NAMES = ['gemini', 'claude', 'deepseek', 'openrouter'];
const MAX_CHARS_PER_REQUEST = 9000; // بودجه کاراکتر هر درخواست HTTP (گوگل/Libre)
const LLM_MAX_LINES = 40; // حداکثر خط در هر درخواست به مدل زبانی (Claude/Gemini)
const LLM_MAX_CHARS = 12000; // سقف کاراکتر ورودی هر درخواست مدل زبانی
const REQUEST_GAP_MS = 150; // فاصله بین درخواست‌ها برای فشار نیاوردن به سرویس
const MEM_CACHE_MAX = 6000; // حداکثر تعداد خط کش‌شده در حافظه

// ---- تلاش دوباره برای خطاهای گذرا (۴۲۹، ۵xx، قطعی شبکه) ----
const RETRY_STATUSES = new Set([408, 429, 500, 502, 503, 504, 529]);
const RETRY_MAX_ATTEMPTS = 4; // یک تلاش اصلی + سه تلاش دوباره
const RETRY_BASE_MS = 1000; // ۱، ۲، ۴ ثانیه (+ کمی تصادفی)
/*
 * سقف یک انتظار: محدودیتِ «در دقیقه»ی لایهٔ رایگان Gemini معمولاً تا ۶۰ ثانیه
 * انتظار می‌خواهد؛ صبرکردن ارزان‌تر از شکست‌خوردن و بازترجمهٔ کل دسته است.
 * انتظارِ طولانی‌تر (مثلاً سهمیهٔ روزانه) یعنی تلاش دوباره بی‌فایده است.
 */
const RETRY_MAX_WAIT_MS = 65000;
const RETRY_TOTAL_WAIT_MS = 130000; // سقف مجموع انتظارِ یک درخواست، با همهٔ تلاش‌ها
// بیشترین عمق نصف‌کردنِ یک دسته وقتی پاسخ مدل ناقص یا نامعتبر است
const LLM_MAX_SPLIT_DEPTH = 2;

/**
 * خطای «قطعی»: تلاش دوباره یا رفتن سراغ دستهٔ بعدی بی‌فایده است (کلید نامعتبر،
 * اعتبار تمام‌شده، کلید واردنشده). content.js با دیدن این پرچم کل ترجمه را متوقف می‌کند.
 */
function fatalError(message) {
  const e = new Error(message);
  e.fatal = true;
  return e;
}

/**
 * خطای «قابل جبران» در پاسخ مدل (JSON خراب، پاسخ خالی، بریده‌شدن در سقف توکن):
 * با نصف‌کردنِ دسته و ارسال دوباره معمولاً درست می‌شود.
 */
function recoverableError(message) {
  const e = new Error(message);
  e.recoverable = true;
  return e;
}

const memCache = new Map();

function cacheGet(key) {
  if (!memCache.has(key)) return undefined;
  const value = memCache.get(key);
  // تازه‌سازی جایگاه LRU
  memCache.delete(key);
  memCache.set(key, value);
  return value;
}

function cacheSet(key, value) {
  if (memCache.size >= MEM_CACHE_MAX) {
    memCache.delete(memCache.keys().next().value); // حذف قدیمی‌ترین
  }
  memCache.set(key, value);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function backoffMs(attempt) {
  return RETRY_BASE_MS * 2 ** attempt + Math.floor(Math.random() * 400);
}

/**
 * چند میلی‌ثانیه تا تلاش بعدی صبر کنیم؟ اول هدر Retry-After، بعد retryDelay در
 * بدنهٔ خطای Gemini (مثلاً "37s")، وگرنه عقب‌نشینی نمایی. اگر انتظارِ خواسته‌شده
 * از RETRY_MAX_WAIT_MS بیشتر باشد null برمی‌گردد (یعنی تلاش دوباره نکن).
 */
async function retryDelayMs(res, attempt) {
  let wanted = 0;
  const header = res.headers.get('retry-after');
  if (header) {
    const secs = Number(header);
    if (Number.isFinite(secs)) wanted = secs * 1000;
    else {
      const at = Date.parse(header);
      if (Number.isFinite(at)) wanted = at - Date.now();
    }
  }
  try {
    const body = await res.clone().json();
    // سهمیهٔ روزانه تا فردا پر است؛ هیچ مقدار صبری کمک نمی‌کند
    if (isDailyQuotaError(body)) return null;
    if (!wanted) {
      const details = (body && body.error && Array.isArray(body.error.details)) ? body.error.details : [];
      for (const d of details) {
        const m = d && typeof d.retryDelay === 'string' && /^([\d.]+)s$/.exec(d.retryDelay);
        if (m) wanted = parseFloat(m[1]) * 1000;
      }
    }
  } catch { /* بدنه JSON نبود */ }
  if (wanted > RETRY_MAX_WAIT_MS) return null;
  return Math.max(wanted, backoffMs(attempt));
}

/**
 * fetch با تلاش دوباره برای خطاهای گذرا. پاسخِ غیرگذرا (یا آخرین پاسخ) را
 * دست‌نخورده برمی‌گرداند تا تابعِ صدازننده پیام خطای مخصوص خودش را بسازد.
 * خطای شبکه پس از آخرین تلاش پرتاب می‌شود.
 */
/**
 * آیا خطای ۴۲۹ از نوع «سهمیهٔ روزانه» است؟ (Gemini جزئیات را در QuotaFailure با
 * quotaId مانند GenerateRequestsPerDayPerProjectPerModel-FreeTier می‌فرستد.)
 */
function isDailyQuotaError(body) {
  const details = body && body.error && Array.isArray(body.error.details) ? body.error.details : [];
  return details.some((d) => d && Array.isArray(d.violations) &&
    d.violations.some((v) => v && /PerDay/i.test(String(v.quotaId || ''))));
}

async function fetchWithRetry(url, options) {
  let waited = 0;
  for (let attempt = 0; ; attempt++) {
    const last = attempt >= RETRY_MAX_ATTEMPTS - 1;
    let res;
    try {
      res = await fetch(url, options);
    } catch (e) {
      if (last) throw e;
      await sleep(backoffMs(attempt));
      continue;
    }
    if (last || !RETRY_STATUSES.has(res.status)) return res;
    const wait = await retryDelayMs(res, attempt);
    if (wait === null || waited + wait > RETRY_TOTAL_WAIT_MS) return res;
    waited += wait;
    await sleep(wait);
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === 'TRANSLATE_BATCH') {
    handleTranslateBatch(msg)
      .then((translations) => sendResponse({ ok: true, translations }))
      .catch((err) => sendResponse({
        ok: false,
        error: (err && err.message) || String(err),
        fatal: !!(err && err.fatal)
      }));
    return true; // پاسخ ناهمگام
  }
  if (msg && msg.type === 'BUILD_GLOSSARY') {
    handleBuildGlossary(msg)
      .then((data) => sendResponse({ ok: true, ...data }))
      .catch((err) => sendResponse({ ok: false, error: (err && err.message) || String(err) }));
    return true; // پاسخ ناهمگام
  }
  // content script فقط می‌پرسد «کلید هست یا نه» — خودِ کلید را هرگز نمی‌گیرد
  if (msg && msg.type === 'KEY_STATUS') {
    getApiKeys()
      .then((keys) => {
        const name = ENGINE_KEY[msg.engine];
        sendResponse({ ok: true, hasKey: !name || !!keys[name].trim() });
      })
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  // پاپ‌آپ پیش از نمایش کلیدها انتقال از sync را تضمین می‌کند
  if (msg && msg.type === 'MIGRATE_KEYS') {
    migrateKeysFromSync().then(() => sendResponse({ ok: true }));
    return true;
  }
  return false;
});

async function handleTranslateBatch(msg) {
  msg = await withApiKeys(msg);
  const texts = Array.isArray(msg.texts) ? msg.texts : [];
  const targetLang = msg.targetLang || 'fa';
  const sourceLang = normalizeLang(msg.sourceLang);
  const engine = ['libre', 'claude', 'gemini', 'deepseek', 'openrouter'].includes(msg.engine)
    ? msg.engine : 'google';
  const isLLM = LLM_ENGINE_NAMES.includes(engine);
  let model = '';
  if (engine === 'claude') model = msg.claudeModel || 'claude-opus-4-8';
  else if (engine === 'gemini') model = msg.geminiModel || 'gemini-3.6-flash';
  else if (engine === 'deepseek') model = msg.deepseekModel || 'deepseek-v4-flash';
  else if (engine === 'openrouter') model = msg.openrouterModel || 'anthropic/claude-opus-5';
  // برچسب موتور در کلید کش تا خط‌های موتورهای مختلف قاطی نشوند
  const keyOf = (text) => `${engine}:${model}|${sourceLang}|${targetLang}|${text}`;

  const out = new Array(texts.length);
  const missing = [];
  texts.forEach((text, i) => {
    const hit = cacheGet(keyOf(text));
    if (hit !== undefined) out[i] = hit;
    else missing.push(i);
  });

  // بودجه هر تکه بسته به موتور: مدل زبانی با تعداد خط، بقیه با کاراکتر
  const maxLines = isLLM ? LLM_MAX_LINES : Infinity;
  const maxChars = isLLM ? LLM_MAX_CHARS : MAX_CHARS_PER_REQUEST;

  let cursor = 0;
  while (cursor < missing.length) {
    const chunk = [];
    let chars = 0;
    while (
      cursor < missing.length &&
      chunk.length < maxLines &&
      (chunk.length === 0 || chars + texts[missing[cursor]].length <= maxChars)
    ) {
      chars += texts[missing[cursor]].length;
      chunk.push(missing[cursor]);
      cursor++;
    }

    const chunkTexts = chunk.map((i) => texts[i]);
    let translated;
    if (isLLM) {
      translated = await translateLLM(chunkTexts, sourceLang, engine, model, msg);
    } else if (engine === 'libre') {
      translated = await translateLibre(chunkTexts, sourceLang, targetLang, msg.libreUrl, msg.libreApiKey);
    } else {
      translated = await translateGoogle(chunkTexts, sourceLang, targetLang);
    }

    translated.forEach((tr, k) => {
      tr = normalizeOutput(tr, targetLang);
      out[chunk[k]] = tr;
      // خط ترجمه‌نشده (null) کش نمی‌شود، وگرنه دفعهٔ بعد هم ترجمه نمی‌شود
      if (typeof tr === 'string' && tr) cacheSet(keyOf(chunkTexts[k]), tr);
    });

    if (cursor < missing.length) await sleep(REQUEST_GAP_MS);
  }

  return out;
}

/** «en-US» ← «en»؛ مقدار خالی یا auto دست‌نخورده می‌ماند. */
function normalizeLang(code) {
  if (!code || code === 'auto') return 'auto';
  return String(code).split('-')[0].toLowerCase();
}

// ---------------------------------------------------------------- Google

async function translateGoogle(texts, sl, tl) {
  try {
    return await googleBatch(texts, sl, tl);
  } catch (e) {
    /*
     * محدودیت نرخ (۴۲۹): رفتن سراغ endpoint تکی یعنی ده‌ها درخواستِ دیگر به سرویسی
     * که همین الان گفته «آهسته‌تر» — فقط محدودیت را بدتر می‌کند. پس همین‌جا متوقف شو.
     */
    if (e && e.status === 429) {
      throw new Error('محدودیت نرخ سرویس ترجمه گوگل (۴۲۹) — کمی بعد دوباره امتحان کنید');
    }
    // مسیر جایگزین: endpoint تکی (کندتر ولی پایدارتر)
    return await googleSingleAll(texts, sl, tl);
  }
}

function googleHttpError(status) {
  const e = new Error('سرویس ترجمه گوگل: HTTP ' + status);
  e.status = status;
  return e;
}

/**
 * endpoint دسته‌ای: با یک درخواست POST چند q ترجمه می‌شود.
 * شکل پاسخ:
 *   sl=auto  ← [["ترجمه","en"], ...]
 *   sl=en    ← ["ترجمه", ...]
 *   یک q    ← ممکن است آرایه یک‌عضوی یا رشته باشد
 */
async function googleBatch(texts, sl, tl) {
  const url = `${GOOGLE_BATCH_URL}&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(tl)}`;
  const body = texts.map((t) => 'q=' + encodeURIComponent(t)).join('&');

  const res = await fetchWithRetry(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
    body
  });
  if (!res.ok) throw googleHttpError(res.status);
  const data = await res.json();

  if (texts.length === 1) {
    if (typeof data === 'string') return [data];
    if (Array.isArray(data)) {
      const first = Array.isArray(data[0]) ? data[0][0] : data[0];
      if (typeof first === 'string') return [first];
    }
    throw new Error('پاسخ نامعتبر از سرویس ترجمه');
  }

  if (!Array.isArray(data)) throw new Error('پاسخ نامعتبر از سرویس ترجمه');
  const flat = data.map((el) => (Array.isArray(el) ? el[0] : el));
  if (flat.length !== texts.length || flat.some((t) => typeof t !== 'string')) {
    throw new Error('پاسخ ناقص از سرویس ترجمه');
  }
  return flat;
}

async function googleSingleAll(texts, sl, tl) {
  const out = new Array(texts.length);
  const CONCURRENCY = 4;
  let next = 0;
  let failed = false;

  // با اولین خطا همهٔ کارگرها دست می‌کشند تا سیلِ درخواست به سرویسِ خراب نرود
  async function worker() {
    while (!failed && next < texts.length) {
      const i = next++;
      try {
        out[i] = await googleSingle(texts[i], sl, tl);
      } catch (e) {
        failed = true;
        throw e;
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, texts.length) }, () => worker())
  );
  return out;
}

async function googleSingle(text, sl, tl) {
  const url =
    `${GOOGLE_SINGLE_URL}&sl=${encodeURIComponent(sl)}` +
    `&tl=${encodeURIComponent(tl)}&q=${encodeURIComponent(text)}`;
  // بدون تلاش دوباره: این مسیر خودش جایگزینِ درخواستِ دسته‌ایِ شکست‌خورده است
  const res = await fetch(url);
  if (!res.ok) throw googleHttpError(res.status);
  const data = await res.json();
  if (!Array.isArray(data) || !Array.isArray(data[0])) {
    throw new Error('پاسخ نامعتبر از سرویس ترجمه');
  }
  return data[0].map((seg) => (seg && seg[0]) || '').join('');
}

// ---------------------------------------------------------------- Claude (هوش مصنوعی)

const LANG_NAMES = {
  en: 'English', de: 'German', fr: 'French', es: 'Spanish', it: 'Italian',
  pt: 'Portuguese', ru: 'Russian', ar: 'Arabic', tr: 'Turkish', ja: 'Japanese',
  ko: 'Korean', zh: 'Chinese', hi: 'Hindi', nl: 'Dutch', sv: 'Swedish',
  pl: 'Polish', uk: 'Ukrainian', id: 'Indonesian', fa: 'Persian'
};

function langName(code) {
  if (!code || code === 'auto') return 'the source language';
  return LANG_NAMES[code] || code;
}

/**
 * پرامپت مشترکِ «مترجم حرفه‌ای» برای همهٔ موتورهای مدل‌زبانی (Claude/Gemini).
 * راز کیفیت: به‌جای ترجمهٔ خط‌به‌خط، چند خطِ پیوسته با درکِ زمینه با هم ترجمه
 * می‌شوند تا فارسیِ روان و طبیعی و محاوره‌ای تولید شود.
 */
function buildSubtitlePrompt(texts, sl, msg) {
  const srcName = (msg && msg.sourceLangName) || langName(sl);
  const title = ((msg && msg.videoTitle) || '').slice(0, 200);

  const system =
    'You are an elite subtitle translator localizing a YouTube video into fluent, ' +
    'natural Persian (Farsi). Translate as a professional human subtitler would — ' +
    'not literally, not word-for-word.\n\n' +
    'TRANSLATION RULES:\n' +
    '- Produce idiomatic, conversational Persian that a native speaker would actually say. ' +
    'Convey meaning, tone, humor, and intent — never a stiff literal gloss.\n' +
    '- Render idioms and slang with natural Persian equivalents, not literal translations.\n' +
    '- Keep each line concise and readable on screen; preserve the speaker\'s register ' +
    '(casual stays casual, formal stays formal).\n' +
    '- Use the surrounding lines as context so the dialogue flows coherently across lines.\n' +
    '- Keep proper nouns, brand names, and well-known technical terms sensible in Persian ' +
    '(transliterate names when that reads naturally).\n' +
    '- Do NOT add notes, explanations, or quotes. Do NOT merge or split lines.\n' +
    '- Lines are often fragments of a longer sentence (auto-captions break mid-sentence). ' +
    'Read the preceding and following context, understand the whole sentence, then give ' +
    'each line the Persian words that belong to ITS part of the sentence.\n' +
    '- Return exactly one Persian translation per input line, tagged with that line\'s id.\n\n' +
    /*
     * قواعد رسمی دستور خط فارسی (فرهنگستان). این بخش تضمین می‌کند خروجی
     * «فارسیِ درست‌نویس» باشد نه فارسیِ شکسته با حروف عربی و بدون نیم‌فاصله.
     */
    'PERSIAN ORTHOGRAPHY RULES (دستور خط فارسی) — follow these strictly:\n' +
    '- Use PERSIAN letters, never Arabic look-alikes: use "ک" (U+06A9) not "ك" (U+0643), ' +
    'and "ی" (U+06CC) not "ي" (U+064A) and not "ى".\n' +
    '- Use ZWNJ (نیم‌فاصله, U+200C) correctly — this is mandatory:\n' +
    '  • verb prefixes: می‌رود، نمی‌دانم، می‌خواهم (NOT "می رود" and NOT "میرود")\n' +
    '  • plural ها/های: کتاب‌ها، بچه‌های، آن‌ها (NOT "کتاب ها" and NOT "کتابها")\n' +
    '  • comparatives تر/ترین: بزرگ‌تر، مهم‌ترین\n' +
    '  • ای/ am attached endings: خانه‌ای، کننده‌ای\n' +
    '  • compounds: پیش‌فرض، هم‌زمان، به‌طور، به‌جای\n' +
    '- Use Persian punctuation: "،" (U+060C) for comma, "؛" for semicolon, "؟" for question ' +
    'mark, "«»" for quotes. Never use ASCII , ; ? " in Persian text.\n' +
    '- Use Persian digits ۰۱۲۳۴۵۶۷۸۹ for numbers written in the Persian text.\n' +
    '- Spacing: no space BEFORE ، . ؛ ؟ ! — exactly one space AFTER them. No space inside ZWNJ.\n' +
    '- Ezafe on words ending in ه: write "خانهٔ" (with U+0654) or "خانه‌ی" — be consistent.\n' +
    '- Prefer natural Persian verbs over bureaucratic forms: use "است" instead of "می‌باشد", ' +
    '"باید" instead of "بایستی".\n' +
    '- Write hamze correctly: مسئله، مسئول، رئیس.\n' +
    '- Do not use Arabic tanvin except in established Persian words (لطفاً، واقعاً، تقریباً).\n' +
    '- Avoid unnecessary Arabic plurals when a Persian plural is natural ' +
    '(prefer "پیشنهادها" over "پیشنهادات").';

  // هر خط شناسهٔ صریح دارد و پاسخ هم با همان شناسه برمی‌گردد؛ هم‌ترازی دیگر به
  // جایگاه در آرایه وابسته نیست و ادغام/حذف یک خط، خط‌های بعدی را جابه‌جا نمی‌کند.
  const numbered = texts.map((t, i) => `[${i + 1}] ${t}`).join('\n');

  /*
   * زمینهٔ ویدیو + واژه‌نامه (اگر ساخته شده باشد): مهم‌ترین عاملِ دقت.
   * موضوع، ابهامِ واژه‌های چندمعنایی را برطرف می‌کند و واژه‌نامه تضمین می‌کند هر
   * اصطلاح در سراسر ویدیو یکسان ترجمه شود.
   */
  let context = '';
  if (msg && msg.topic) {
    context += `Video subject domain: ${msg.topic}\n`;
    context += 'Translate all ambiguous words according to THIS domain.\n';
  }
  if (msg && msg.register) {
    context += msg.register === 'formal'
      ? 'Speaker register: formal — use formal Persian (فارسی رسمی).\n'
      : 'Speaker register: casual — use natural spoken Persian (محاوره‌ای اما نوشتاری‌درست).\n';
  }
  if (msg && Array.isArray(msg.glossary) && msg.glossary.length) {
    context +=
      '\nMANDATORY GLOSSARY — use exactly these Persian renderings every time ' +
      'the term appears; never vary them:\n' +
      msg.glossary.map((g) => `  • ${g.term} → ${g.fa}`).join('\n') + '\n';
  }
  /*
   * چند خطِ قبلی به‌عنوان زمینهٔ فقط-خواندنی: مرزِ بین دسته‌ها را هموار می‌کند تا
   * ضمیرها و ادامهٔ جمله‌ها در ابتدای هر دسته درست ترجمه شوند.
   */
  if (msg && msg.prevContext) {
    context +=
      '\nPreceding lines (already translated — for continuity only, do NOT translate ' +
      `or include them in your output):\n${msg.prevContext}\n`;
  }
  /*
   * چند خطِ بعدی هم فقط برای فهمِ زمینه: وقتی دسته وسط یک جمله تمام می‌شود، مدل
   * بدون دیدنِ ادامهٔ جمله، خط آخر را ناقص یا اشتباه ترجمه می‌کرد.
   */
  if (msg && msg.nextContext) {
    context +=
      '\nFollowing lines (context only — do NOT translate or include them in your output):\n' +
      `${msg.nextContext}\n`;
  }

  /*
   * نمونهٔ عینیِ خروجی عمداً آورده می‌شود: هم دقت هم‌ترازی را بالا می‌برد و هم
   * شرطِ حالتِ json در DeepSeek است (پرامپت باید واژهٔ json و یک نمونه داشته باشد).
   */
  const user =
    (title ? `Video title: ${title}\n` : '') +
    `Source language: ${srcName}\n` +
    context +
    `\nTranslate these ${texts.length} subtitle lines into natural Persian.\n` +
    `Respond with a single json object in exactly this shape — no markdown, no code fences:\n` +
    `{"translations": [{"id": 1, "fa": "ترجمهٔ خط ۱"}, {"id": 2, "fa": "ترجمهٔ خط ۲"}]}\n` +
    `Include exactly one item for every id from 1 to ${texts.length}; "id" is the number ` +
    `in brackets before the line.\n\n` +
    `Lines:\n${numbered}`;

  return { system, user };
}

/**
 * حذف حصار کد (```json … ```) در صورتی که مدل با وجود درخواستِ JSON خام، پاسخ را
 * داخل بلوک کد بپیچد. اگر حصاری نباشد، متن دست‌نخورده برمی‌گردد.
 */
function stripCodeFence(text) {
  const m = /^\s*```(?:json)?\s*\n?([\s\S]*?)\n?\s*```\s*$/i.exec(text);
  return m ? m[1].trim() : text;
}

/**
 * هم‌ترازی خروجی مدل با ورودی بر اساس **شناسه**، نه جایگاه در آرایه.
 *
 * خروجی: آرایه‌ای به طول n؛ هر خانه ترجمه یا null (برای خطِ جامانده). خطِ جامانده
 * عمداً null می‌ماند، نه متن اصلی، تا وسط زیرنویس فارسی خط انگلیسی ظاهر نشود.
 *
 * اگر مدل به‌جای اشیای {id, fa} فقط رشته برگرداند، فقط وقتی پذیرفته می‌شود که
 * تعدادش دقیقاً برابر ورودی باشد؛ در غیر این صورت معلوم نیست کدام خط جا افتاده و
 * نگاشتِ جایگاهی همهٔ خط‌های بعدی را جابه‌جا می‌کرد — پس خطای قابل‌جبران می‌دهیم
 * تا دسته نصف و دوباره فرستاده شود.
 */
function extractTranslations(parsed, n) {
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && Array.isArray(parsed.translations)
      ? parsed.translations
      : null;
  if (!list) throw recoverableError('ساختار پاسخ مدل نامعتبر بود');

  const out = new Array(n).fill(null);
  const hasIds = list.some((x) => x && typeof x === 'object' && !Array.isArray(x));

  if (hasIds) {
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const id = Number(item.id);
      const fa = typeof item.fa === 'string' ? item.fa
        : typeof item.text === 'string' ? item.text
          : typeof item.translation === 'string' ? item.translation : '';
      if (!Number.isInteger(id) || id < 1 || id > n || !fa.trim()) continue;
      if (out[id - 1] === null) out[id - 1] = fa.trim(); // شناسهٔ تکراری: اولی می‌ماند
    }
    return out;
  }

  if (list.length !== n) {
    throw recoverableError(`تعداد خط‌های پاسخ (${list.length}) با ورودی (${n}) نمی‌خواند`);
  }
  list.forEach((s, i) => {
    if (typeof s === 'string' && s.trim()) out[i] = s.trim();
  });
  return out;
}

/** خط‌های «مبدأ → ترجمه» برای زمینهٔ فقط-خواندنی. */
function formatContext(srcLines, faLines) {
  return srcLines
    .map((s, i) => (faLines && faLines[i] ? `${s}  →  ${faLines[i]}` : s))
    .join('\n');
}

/**
 * ترجمه با مدل زبانی Anthropic (Claude) — «مثل یک مترجم حرفه‌ای».
 * درخواست از سرویس‌ورکر ارسال می‌شود (host_permissions شامل api.anthropic.com)
 * و هدر anthropic-dangerous-direct-browser-access اجازهٔ دسترسی مرورگری می‌دهد.
 * خروجی با فرمت ساختاریافتهٔ JSON خواسته می‌شود تا ترتیب خط‌ها دقیق حفظ شود.
 */
async function callClaude(system, user, model, msg, schema) {
  const apiKey = (msg.claudeApiKey || '').trim();
  if (!apiKey) throw fatalError('کلید Anthropic API وارد نشده است');

  const outputConfig = { format: { type: 'json_schema', schema } };
  // پارامتر effort روی Haiku 4.5 خطا می‌دهد؛ فقط برای مدل‌هایی که پشتیبانی
  // می‌کنند (Opus/Sonnet) تعادل کیفیت/سرعت را روی «متوسط» می‌گذاریم.
  if (model !== 'claude-haiku-4-5') outputConfig.effort = 'medium';

  const body = {
    model,
    max_tokens: 8000,
    system,
    messages: [{ role: 'user', content: user }],
    output_config: outputConfig
  };

  let res;
  try {
    res = await fetchWithRetry(ANTHROPIC_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
        'anthropic-dangerous-direct-browser-access': 'true'
      },
      body: JSON.stringify(body)
    });
  } catch (e) {
    throw new Error('اتصال به Anthropic ناموفق بود (شبکه یا فیلترشکن). ' + (e && e.message ? e.message : ''));
  }

  if (!res.ok) {
    let detail = '';
    try {
      const err = await res.json();
      detail = (err && err.error && err.error.message) || '';
    } catch { /* بدنه JSON نبود */ }
    if (res.status === 401) throw fatalError('کلید Anthropic API نامعتبر است (۴۰۱)');
    if (res.status === 429) throw new Error('محدودیت نرخ Anthropic (۴۲۹) — کمی بعد دوباره امتحان کنید');
    if (res.status === 400) throw new Error('درخواست نامعتبر به Anthropic (۴۰۰)' + (detail ? ' — ' + detail : ''));
    throw new Error(`Anthropic: HTTP ${res.status}${detail ? ' — ' + detail : ''}`);
  }

  const data = await res.json();

  if (data.stop_reason === 'refusal') {
    throw recoverableError('مدل به‌دلیل سیاست ایمنی از ترجمهٔ این بخش خودداری کرد');
  }

  const textBlock = Array.isArray(data.content)
    ? data.content.find((b) => b.type === 'text')
    : null;
  if (!textBlock || typeof textBlock.text !== 'string') {
    throw recoverableError('پاسخ نامعتبر از Anthropic (بدون متن)');
  }

  try {
    return JSON.parse(stripCodeFence(textBlock.text));
  } catch {
    throw recoverableError('پاسخ Anthropic JSON معتبر نبود');
  }
}

// ---------------------------------------------------------------- Gemini (هوش مصنوعی رایگان)

/**
 * ترجمه با مدل زبانی Google (Gemini) — گزینهٔ **رایگان** با کیفیت مدل زبانی.
 *
 * چرا؟ لایهٔ رایگان Gemini (بدون کارت بانکی) مدل‌های Flash را در اختیار می‌گذارد
 * که مثل Claude زمینه‌محور ترجمه می‌کنند و برای فارسی بسیار قوی‌اند (گوگل حتی
 * خودِ Google Translate را از اواخر ۲۰۲۵ روی Gemini بازسازی کرد). پس کیفیت
 * به‌مراتب بالاتر از مترجم ماشینی کلاسیک گوگل است.
 *
 * درخواست از سرویس‌ورکر می‌رود (host_permissions شامل generativelanguage است، پس
 * محدودیت CORS اعمال نمی‌شود). خروجی با responseMimeType=application/json خواسته
 * می‌شود تا حتماً JSON معتبر برگردد.
 */
async function callGemini(system, user, model, msg) {
  const apiKey = (msg.geminiApiKey || '').trim();
  if (!apiKey) throw fatalError('کلید Gemini API وارد نشده است');

  const isGemini3 = /^gemini-3/.test(model);

  const generationConfig = {
    responseMimeType: 'application/json',
    /*
     * سقف بالا عمداً: در Gemini 3 توکن‌های «تفکر» هم از همین بودجه کم می‌شوند،
     * پس سقف کم باعث می‌شد پاسخ وسط JSON بریده شود و خط‌ها جا بیفتند.
     */
    maxOutputTokens: 16384
  };

  if (isGemini3) {
    /*
     * مدل‌های Gemini 3:
     *  - «تفکر» دارند و سطحش با thinkingLevel تنظیم می‌شود (نه thinkingBudget
     *    قدیمی؛ ارسال همزمانِ آن دو خطا می‌دهد). برای ترجمه «low» بهترین تعادلِ
     *    کیفیت/سرعت است و سهمیهٔ رایگان را هم کمتر مصرف می‌کند.
     *  - دما باید روی پیش‌فرض (۱.۰) بماند؛ گوگل صراحتاً هشدار داده پایین‌آوردنش
     *    روی Gemini 3 می‌تواند باعث حلقه‌زدن یا افت کیفیت شود. پس temperature
     *    را عمداً نمی‌فرستیم.
     */
    generationConfig.thinkingConfig = { thinkingLevel: 'low' };
  } else {
    // مدل‌های 2.5: دمای پایین ترجمه را باثبات‌تر می‌کند
    generationConfig.temperature = 0.3;
  }

  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: 'user', parts: [{ text: user }] }],
    generationConfig
  };

  const url = GEMINI_BASE + encodeURIComponent(model) + ':generateContent';
  let res;
  try {
    res = await fetchWithRetry(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify(body)
    });
  } catch (e) {
    throw new Error('اتصال به Gemini ناموفق بود (شبکه یا فیلترشکن). ' + (e && e.message ? e.message : ''));
  }

  if (!res.ok) {
    let detail = '';
    let reason = '';
    let dailyQuota = false;
    try {
      const err = await res.json();
      detail = (err && err.error && err.error.message) || '';
      reason = (err && err.error && Array.isArray(err.error.details) &&
        err.error.details.map((d) => d.reason).filter(Boolean)[0]) || '';
      dailyQuota = isDailyQuotaError(err);
    } catch { /* بدنه JSON نبود */ }
    // سهمیهٔ روزانه: دسته‌های بعدی هم همین خطا را می‌گیرند، پس کل ترجمه متوقف شود
    if (res.status === 429 && dailyQuota) {
      throw fatalError('سهمیهٔ روزانهٔ رایگان Gemini تمام شد (۴۲۹) — فردا دوباره امتحان کنید یا موتور دیگری انتخاب کنید');
    }
    // فقط وقتی واقعاً کلید ایراد دارد «کلید نامعتبر» بگو؛ هر ۴۰۰ دیگری (مثلاً
    // نام مدلِ اشتباه یا درخواستِ بیش از حد بلند) پیام خودش را دارد
    if (reason === 'API_KEY_INVALID') {
      throw fatalError('کلید Gemini API نامعتبر است' + (detail ? ' — ' + detail : ''));
    }
    if (res.status === 400) {
      throw new Error('درخواست نامعتبر به Gemini (۴۰۰)' + (detail ? ' — ' + detail : ''));
    }
    if (res.status === 429) {
      throw new Error('محدودیت نرخ رایگان Gemini (۴۲۹) — کمی بعد دوباره امتحان کنید');
    }
    if (res.status === 403) {
      throw fatalError('دسترسی Gemini رد شد (۴۰۳) — کلید یا فعال‌بودن سرویس را بررسی کنید');
    }
    throw new Error(`Gemini: HTTP ${res.status}${detail ? ' — ' + detail : ''}`);
  }

  const data = await res.json();

  // بلاک ایمنی روی خودِ درخواست
  if (data.promptFeedback && data.promptFeedback.blockReason) {
    throw recoverableError('Gemini این محتوا را به‌دلیل ایمنی رد کرد (' + data.promptFeedback.blockReason + ')');
  }

  const cand = Array.isArray(data.candidates) ? data.candidates[0] : null;
  const parts = cand && cand.content && Array.isArray(cand.content.parts) ? cand.content.parts : [];
  /*
   * مهم برای Gemini 3: وقتی «تفکر» فعال است، بخش‌های استدلالِ مدل با پرچم
   * thought:true در همین آرایه می‌آیند. اگر آن‌ها را هم بچسبانیم، رشتهٔ نهایی
   * دیگر JSON معتبر نیست. پس فقط بخش‌های پاسخِ واقعی را برمی‌داریم.
   */
  const raw = parts
    .filter((p) => p && p.thought !== true && typeof p.text === 'string')
    .map((p) => p.text)
    .join('');
  if (!raw) {
    const fr = cand && cand.finishReason ? String(cand.finishReason) : '';
    if (fr === 'MAX_TOKENS') {
      throw recoverableError('پاسخ Gemini ناقص ماند (سقف توکن) — دستهٔ کوچک‌تری امتحان می‌شود');
    }
    throw recoverableError('پاسخ خالی از Gemini' + (fr ? ` (${fr})` : ''));
  }

  try {
    return JSON.parse(stripCodeFence(raw));
  } catch {
    throw recoverableError('پاسخ Gemini JSON معتبر نبود');
  }
}

// ---------------------------------------------------------------- DeepSeek

/**
 * ترجمه با مدل زبانی DeepSeek — گزینهٔ ارزان و باکیفیت با API سازگار OpenAI.
 *
 * نکته‌های مهمِ این API:
 *  - حالت «تفکر» به‌صورت پیش‌فرض روشن است؛ برای ترجمهٔ زیرنویس آن را خاموش
 *    می‌کنیم (thinking.type = disabled) تا سریع، ارزان و بدون تأخیر باشد.
 *  - در حالت json، پرامپت باید واژهٔ json و یک نمونهٔ ساختار داشته باشد
 *    (buildSubtitlePrompt هر دو را دارد).
 *  - پاسخِ نهایی در choices[0].message.content است؛ اگر تفکر روشن باشد،
 *    استدلال جدا در reasoning_content می‌آید و ما آن را نمی‌خوانیم.
 */
async function callDeepSeek(system, user, model, msg) {
  const apiKey = (msg.deepseekApiKey || '').trim();
  if (!apiKey) throw fatalError('کلید DeepSeek API وارد نشده است');

  const body = {
    model,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user }
    ],
    response_format: { type: 'json_object' },
    thinking: { type: 'disabled' }, // ترجمه نیازی به زنجیرهٔ استدلال ندارد
    temperature: 0.3, // ترجمهٔ باثبات، نه خلاقانه
    max_tokens: 8000,
    stream: false
  };

  let res;
  try {
    res = await fetchWithRetry(DEEPSEEK_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + apiKey
      },
      body: JSON.stringify(body)
    });
  } catch (e) {
    throw new Error('اتصال به DeepSeek ناموفق بود (شبکه یا فیلترشکن). ' + (e && e.message ? e.message : ''));
  }

  if (!res.ok) {
    let detail = '';
    try {
      const err = await res.json();
      detail = (err && err.error && err.error.message) || '';
    } catch { /* بدنه JSON نبود */ }
    if (res.status === 401) throw fatalError('کلید DeepSeek API نامعتبر است (۴۰۱)');
    if (res.status === 402) throw fatalError('موجودی حساب DeepSeek کافی نیست (۴۰۲)');
    if (res.status === 429) throw new Error('محدودیت نرخ DeepSeek (۴۲۹) — کمی بعد دوباره امتحان کنید');
    throw new Error(`DeepSeek: HTTP ${res.status}${detail ? ' — ' + detail : ''}`);
  }

  const data = await res.json();
  const choice = Array.isArray(data.choices) ? data.choices[0] : null;
  const raw = choice && choice.message && typeof choice.message.content === 'string'
    ? choice.message.content.trim()
    : '';
  if (!raw) {
    // خودِ مستندات DeepSeek هشدار داده که گاهی محتوای خالی برمی‌گردد
    const fr = choice && choice.finish_reason ? ` (${choice.finish_reason})` : '';
    throw recoverableError('پاسخ خالی از DeepSeek' + fr);
  }

  try {
    return JSON.parse(stripCodeFence(raw));
  } catch {
    throw recoverableError('پاسخ DeepSeek JSON معتبر نبود');
  }
}

// ---------------------------------------------------------------- OpenRouter

/**
 * ترجمه با OpenRouter — یک توکن، دسترسی به قوی‌ترین مدل‌های همهٔ شرکت‌ها.
 *
 * چرا برای «ترجمهٔ تمیز و حرفه‌ای» مناسب است؟ به‌جای محدود بودن به یک شرکت،
 * می‌توان مدلِ پرچم‌دارِ هر لحظه (مثلاً Claude Opus 5) را انتخاب کرد و اگر مدلی
 * از دسترس خارج شد، فقط نامش عوض می‌شود بدون تغییر کد.
 *
 * API سازگار با OpenAI است. دو نکتهٔ اختصاصی:
 *  - هدرهای HTTP-Referer و X-Title برای معرفی برنامه در OpenRouter استفاده
 *    می‌شوند (اختیاری ولی توصیه‌شده).
 *  - همهٔ ۴۰۰+ مدل حالتِ json را پشتیبانی نمی‌کنند؛ اگر مدلی response_format را
 *    نپذیرد، همان درخواست یک‌بار بدون آن تکرار می‌شود (پرامپت خودش JSON خام
 *    می‌خواهد و stripCodeFence هم حصار احتمالی را پاک می‌کند).
 */
async function callOpenRouter(system, user, model, msg) {
  const apiKey = (msg.openrouterApiKey || '').trim();
  if (!apiKey) throw fatalError('توکن OpenRouter وارد نشده است');

  const headers = {
    'content-type': 'application/json',
    authorization: 'Bearer ' + apiKey,
    'HTTP-Referer': 'https://github.com/persian-youtube-subtitles',
    'X-Title': 'YouTube Persian Subtitles'
  };

  const baseBody = {
    model,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user }
    ],
    temperature: 0.3, // ترجمهٔ باثبات، نه خلاقانه
    max_tokens: 8000,
    stream: false
  };

  async function send(withJsonMode) {
    const body = withJsonMode
      ? { ...baseBody, response_format: { type: 'json_object' } }
      : baseBody;
    return fetchWithRetry(OPENROUTER_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify(body)
    });
  }

  let res;
  try {
    res = await send(true);
    // بعضی مدل‌ها حالت json را پشتیبانی نمی‌کنند → یک‌بار بدون آن تکرار کن
    // (۴۰۴ یعنی نام مدل اشتباه است؛ تکرارش بی‌فایده است)
    if (res.status === 400 || res.status === 422) {
      res = await send(false);
    }
  } catch (e) {
    throw new Error('اتصال به OpenRouter ناموفق بود (شبکه یا فیلترشکن). ' + (e && e.message ? e.message : ''));
  }

  if (!res.ok) {
    let detail = '';
    try {
      const err = await res.json();
      detail = (err && err.error && err.error.message) || '';
    } catch { /* بدنه JSON نبود */ }
    if (res.status === 401) throw fatalError('توکن OpenRouter نامعتبر است (۴۰۱)');
    if (res.status === 402) throw fatalError('اعتبار حساب OpenRouter کافی نیست (۴۰۲)');
    if (res.status === 429) throw new Error('محدودیت نرخ OpenRouter (۴۲۹) — کمی بعد دوباره امتحان کنید');
    throw new Error(`OpenRouter: HTTP ${res.status}${detail ? ' — ' + detail : ''}`);
  }

  const data = await res.json();
  // OpenRouter گاهی خطای ارائه‌دهنده را داخل پاسخ ۲۰۰ برمی‌گرداند
  if (data && data.error && data.error.message) {
    throw new Error('OpenRouter: ' + data.error.message);
  }

  const choice = Array.isArray(data.choices) ? data.choices[0] : null;
  const raw = choice && choice.message && typeof choice.message.content === 'string'
    ? choice.message.content.trim()
    : '';
  if (!raw) {
    const fr = choice && choice.finish_reason ? ` (${choice.finish_reason})` : '';
    throw recoverableError('پاسخ خالی از OpenRouter' + fr);
  }

  try {
    return JSON.parse(stripCodeFence(raw));
  } catch {
    throw recoverableError('پاسخ OpenRouter JSON معتبر نبود');
  }
}

// ------------------------------------------ لایهٔ مشترک موتورهای مدل‌زبانی

const TRANSLATION_SCHEMA = {
  type: 'object',
  properties: {
    translations: {
      type: 'array',
      items: {
        type: 'object',
        properties: { id: { type: 'integer' }, fa: { type: 'string' } },
        required: ['id', 'fa'],
        additionalProperties: false
      }
    }
  },
  required: ['translations'],
  additionalProperties: false
};

const GLOSSARY_SCHEMA = {
  type: 'object',
  properties: {
    topic: { type: 'string' },
    register: { type: 'string' },
    glossary: {
      type: 'array',
      items: {
        type: 'object',
        properties: { term: { type: 'string' }, fa: { type: 'string' } },
        required: ['term', 'fa'],
        additionalProperties: false
      }
    }
  },
  required: ['topic', 'register', 'glossary'],
  additionalProperties: false
};

/** ارسال یک درخواستِ JSON به موتور مدل‌زبانیِ انتخاب‌شده و برگرداندن شیء پارس‌شده. */
async function llmJson(engine, model, system, user, msg, schema) {
  if (engine === 'claude') return callClaude(system, user, model, msg, schema);
  if (engine === 'gemini') return callGemini(system, user, model, msg);
  if (engine === 'deepseek') return callDeepSeek(system, user, model, msg);
  if (engine === 'openrouter') return callOpenRouter(system, user, model, msg);
  throw new Error('موتور مدل‌زبانی نامعتبر: ' + engine);
}

/**
 * ترجمهٔ یک دسته خط با هر موتور مدل‌زبانی (Gemini / Claude / DeepSeek / OpenRouter).
 *
 * سه حالت:
 *  - پاسخ کامل: همان برمی‌گردد.
 *  - پاسخ نامعتبر (JSON خراب، بریده‌شده در سقف توکن، تعداد ناجور) یا بیش از یک‌چهارمِ
 *    خط‌ها جامانده: دسته نصف می‌شود و هر نیمه با زمینهٔ نیمهٔ دیگر دوباره ترجمه
 *    می‌شود (حداکثر LLM_MAX_SPLIT_DEPTH بار).
 *  - چند خطِ پراکندهٔ جامانده: فقط همان‌ها با خط‌های اطرافشان به‌عنوان زمینه دوباره
 *    فرستاده می‌شوند.
 * هرچه در نهایت بماند null است تا هرگز متن انگلیسی به‌جای ترجمه نمایش داده نشود.
 */
async function translateLLM(texts, sl, engine, model, msg, depth = 0) {
  let out;
  try {
    const { system, user } = buildSubtitlePrompt(texts, sl, msg);
    const parsed = await llmJson(engine, model, system, user, msg, TRANSLATION_SCHEMA);
    out = extractTranslations(parsed, texts.length);
  } catch (e) {
    if (!(e && e.recoverable) || texts.length < 2 || depth >= LLM_MAX_SPLIT_DEPTH) throw e;
    return translateHalves(texts, sl, engine, model, msg, depth);
  }

  const missing = [];
  out.forEach((v, i) => { if (v === null) missing.push(i); });
  if (!missing.length || depth >= LLM_MAX_SPLIT_DEPTH) return out;

  // جاافتادگیِ زیاد یعنی مدل احتمالاً خط‌ها را ادغام کرده؛ به نیمه‌ها اعتماد بیشتری است
  if (texts.length >= 4 && missing.length > texts.length / 4) {
    try {
      return await translateHalves(texts, sl, engine, model, msg, depth);
    } catch (e) {
      if (e && e.fatal) throw e;
      return out; // دست‌کم خط‌های ترجمه‌شدهٔ همین پاسخ از دست نروند
    }
  }

  // چند خطِ پراکنده: فقط همان‌ها، با زمینهٔ خط‌های پیش و پس از آن‌ها در همین دسته
  const first = missing[0];
  const last = missing[missing.length - 1];
  const before = Math.max(0, first - 3);
  const subMsg = {
    ...msg,
    prevContext: first > 0
      ? formatContext(texts.slice(before, first), out.slice(before, first))
      : msg.prevContext,
    nextContext: last < texts.length - 1
      ? formatContext(texts.slice(last + 1, last + 4), out.slice(last + 1, last + 4))
      : msg.nextContext
  };
  try {
    const again = await translateLLM(
      missing.map((i) => texts[i]), sl, engine, model, subMsg, LLM_MAX_SPLIT_DEPTH
    );
    again.forEach((v, k) => { if (v) out[missing[k]] = v; });
  } catch (e) {
    if (e && e.fatal) throw e;
    /* بازتلاش اختیاری است؛ خط‌های باقی‌مانده null می‌مانند (نه انگلیسی) */
  }
  return out;
}

/**
 * دسته را نصف می‌کند؛ هر نیمه زمینهٔ نیمهٔ دیگر را می‌بیند.
 * اگر فقط یک نیمه شکست بخورد، ترجمهٔ نیمهٔ دیگر نگه داشته می‌شود و خط‌های نیمهٔ
 * شکست‌خورده null می‌مانند (content.js آن‌ها را بعداً دوباره می‌فرستد). فقط اگر
 * هر دو نیمه شکست بخورند خطا پرتاب می‌شود.
 */
async function translateHalves(texts, sl, engine, model, msg, depth) {
  const mid = Math.ceil(texts.length / 2);
  const left = texts.slice(0, mid);
  const right = texts.slice(mid);
  let lastErr = null;
  const half = async (part, partMsg) => {
    try {
      return await translateLLM(part, sl, engine, model, partMsg, depth + 1);
    } catch (e) {
      if (e && e.fatal) throw e;
      lastErr = e;
      return null;
    }
  };
  const leftOut = await half(left, { ...msg, nextContext: right.slice(0, 3).join('\n') });
  const rightOut = await half(right, {
    ...msg,
    prevContext: formatContext(left.slice(-3), leftOut ? leftOut.slice(-3) : null)
  });
  if (!leftOut && !rightOut) throw lastErr;
  return (leftOut || new Array(left.length).fill(null))
    .concat(rightOut || new Array(right.length).fill(null));
}

// ------------------------------------------ واژه‌نامه و زمینهٔ ویدیو (دقت بالاتر)

/**
 * پیش از ترجمه، با **یک** درخواست، کل رونوشت ویدیو تحلیل می‌شود تا:
 *   ۱. موضوع ویدیو مشخص شود (برنامه‌نویسی؟ آشپزی؟ پزشکی؟) — این ابهامِ واژه‌های
 *      چندمعنایی را از بین می‌برد؛ مثلاً «shell» در برنامه‌نویسی «پوسته» است نه «صدف».
 *   ۲. لحن گفتار تعیین شود (رسمی/محاوره‌ای) تا کل زیرنویس یکدست بماند.
 *   ۳. واژه‌نامهٔ اصطلاحات و نام‌های تکرارشونده ساخته شود تا هر اصطلاح در سراسر
 *      ویدیو **یکسان** ترجمه شود — مهم‌ترین عاملِ دقت در ترجمهٔ حرفه‌ای.
 * این واژه‌نامه سپس در همهٔ دسته‌های ترجمه تزریق می‌شود.
 */
async function handleBuildGlossary(msg) {
  msg = await withApiKeys(msg);
  const engine = msg.engine;
  if (!LLM_ENGINE_NAMES.includes(engine)) {
    throw new Error('واژه‌نامه فقط با موتورهای هوش مصنوعی ساخته می‌شود');
  }
  let model = '';
  if (engine === 'claude') model = msg.claudeModel || 'claude-opus-4-8';
  else if (engine === 'gemini') model = msg.geminiModel || 'gemini-3.6-flash';
  else if (engine === 'openrouter') model = msg.openrouterModel || 'anthropic/claude-opus-5';
  else model = msg.deepseekModel || 'deepseek-v4-flash';

  const sample = String(msg.sample || '').slice(0, 12000);
  const title = String(msg.videoTitle || '').slice(0, 200);

  const system =
    'You are a professional translation project manager preparing a Persian (Farsi) ' +
    'localization of a video. You analyze the transcript and produce a terminology ' +
    'glossary so that the whole subtitle track stays consistent and accurate.';

  const user =
    (title ? `Video title: ${title}\n` : '') +
    'Below is the transcript (possibly sampled across the video).\n\n' +
    'Analyze it and respond with a single json object in exactly this shape:\n' +
    '{"topic":"...","register":"...","glossary":[{"term":"...","fa":"..."}]}\n\n' +
    '- "topic": one short English phrase naming the video\'s subject domain ' +
    '(e.g. "web development tutorial", "home cooking", "medical explainer").\n' +
    '- "register": either "formal" or "casual" — how the speaker actually talks.\n' +
    '- "glossary": up to 25 entries. Include recurring technical terms, jargon, ' +
    'product/brand names, and people\'s names. "term" is the source-language term, ' +
    '"fa" is the single Persian rendering that must be used consistently everywhere ' +
    '(transliterate names; keep well-known technical terms in Latin script if that is ' +
    'what Persian speakers actually use). Follow Persian orthography (ک/ی, نیم‌فاصله).\n' +
    '- If there is no meaningful terminology, return an empty glossary array.\n\n' +
    'Transcript:\n' + sample;

  const parsed = await llmJson(engine, model, system, user, msg, GLOSSARY_SCHEMA);
  const glossary = parsed && Array.isArray(parsed.glossary) ? parsed.glossary : [];
  return {
    topic: (parsed && typeof parsed.topic === 'string' ? parsed.topic : '').slice(0, 120),
    register: parsed && parsed.register === 'formal' ? 'formal' : 'casual',
    glossary: glossary
      .filter((g) => g && typeof g.term === 'string' && typeof g.fa === 'string')
      .slice(0, 25)
      .map((g) => ({ term: g.term.slice(0, 60), fa: normalizeOutput(g.fa.slice(0, 60), 'fa') }))
  };
}

// ---------------------------------------------------------------- LibreTranslate

/**
 * توجه: چون آدرس LibreTranslate را کاربر تعیین می‌کند و در host_permissions نیست،
 * سرور باید CORS باز داشته باشد (LibreTranslate به‌صورت پیش‌فرض دارد).
 */
async function translateLibre(texts, sl, tl, baseUrl, apiKey) {
  const root = (baseUrl || 'https://libretranslate.com').replace(/\/+$/, '');
  const payload = {
    q: texts,
    source: sl === 'auto' ? 'auto' : sl,
    target: tl,
    format: 'text'
  };
  if (apiKey) payload.api_key = apiKey;

  const res = await fetchWithRetry(root + '/translate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  if (!res.ok) {
    let detail = '';
    try {
      detail = (await res.json()).error || '';
    } catch { /* بدنه JSON نبود */ }
    throw new Error(`LibreTranslate: HTTP ${res.status}${detail ? ' — ' + detail : ''}`);
  }

  const data = await res.json();
  const tr = data.translatedText;
  if (Array.isArray(tr) && tr.length === texts.length) return tr;
  if (typeof tr === 'string' && texts.length === 1) return [tr];
  throw new Error('پاسخ نامعتبر از LibreTranslate');
}
