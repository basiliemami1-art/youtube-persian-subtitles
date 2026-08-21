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
 */
'use strict';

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

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === 'TRANSLATE_BATCH') {
    handleTranslateBatch(msg)
      .then((translations) => sendResponse({ ok: true, translations }))
      .catch((err) => sendResponse({ ok: false, error: (err && err.message) || String(err) }));
    return true; // پاسخ ناهمگام
  }
  if (msg && msg.type === 'BUILD_GLOSSARY') {
    handleBuildGlossary(msg)
      .then((data) => sendResponse({ ok: true, ...data }))
      .catch((err) => sendResponse({ ok: false, error: (err && err.message) || String(err) }));
    return true; // پاسخ ناهمگام
  }
  return false;
});

async function handleTranslateBatch(msg) {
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
  } catch {
    // مسیر جایگزین: endpoint تکی (کندتر ولی پایدارتر)
    return await googleSingleAll(texts, sl, tl);
  }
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

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
    body
  });
  if (!res.ok) throw new Error('سرویس ترجمه گوگل: HTTP ' + res.status);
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

  async function worker() {
    while (next < texts.length) {
      const i = next++;
      out[i] = await googleSingle(texts[i], sl, tl);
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
  const res = await fetch(url);
  if (!res.ok) throw new Error('سرویس ترجمه گوگل: HTTP ' + res.status);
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
    '- Do NOT add notes, explanations, quotes, or numbering. Do NOT merge or split lines.\n' +
    '- Return exactly one Persian translation per input line, in the same order.\n\n' +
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

  const numbered = texts.map((t, i) => `${i + 1}. ${t}`).join('\n');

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
   * نمونهٔ عینیِ خروجی عمداً آورده می‌شود: هم دقت هم‌ترازی را بالا می‌برد و هم
   * شرطِ حالتِ json در DeepSeek است (پرامپت باید واژهٔ json و یک نمونه داشته باشد).
   */
  const user =
    (title ? `Video title: ${title}\n` : '') +
    `Source language: ${srcName}\n` +
    context +
    `\nTranslate these ${texts.length} subtitle lines into natural Persian.\n` +
    `Respond with a single json object in exactly this shape — no markdown, no code fences:\n` +
    `{"translations": ["ترجمهٔ خط ۱", "ترجمهٔ خط ۲"]}\n` +
    `The "translations" array must contain exactly ${texts.length} strings, ` +
    `one per input line, in the same order.\n\n` +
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
 * هم‌ترازی امن خروجی JSON مدل با ورودی: اگر تعداد کم/زیاد شد، تا حد ممکن نگاشت
 * و خط‌های جامانده با متن اصلی پر می‌شوند تا هیچ خطی حذف نشود.
 */
function alignTranslations(texts, list) {
  return texts.map((_orig, i) => {
    const tr = Array.isArray(list) ? list[i] : undefined;
    /*
     * برای خطِ جامانده عمداً null برمی‌گردانیم، نه متن اصلی.
     * (پیش‌تر متن مبدأ جایگزین می‌شد و نتیجه‌اش این بود که وسط زیرنویس فارسی،
     *  ناگهان چند خط انگلیسی ظاهر می‌شد.) خط‌های null بعداً بازترجمه می‌شوند.
     */
    return typeof tr === 'string' && tr.trim() ? tr : null;
  });
}

/**
 * ترجمه با مدل زبانی Anthropic (Claude) — «مثل یک مترجم حرفه‌ای».
 * درخواست از سرویس‌ورکر ارسال می‌شود (host_permissions شامل api.anthropic.com)
 * و هدر anthropic-dangerous-direct-browser-access اجازهٔ دسترسی مرورگری می‌دهد.
 * خروجی با فرمت ساختاریافتهٔ JSON خواسته می‌شود تا ترتیب خط‌ها دقیق حفظ شود.
 */
async function callClaude(system, user, model, msg, schema) {
  const apiKey = (msg.claudeApiKey || '').trim();
  if (!apiKey) throw new Error('کلید Anthropic API وارد نشده است');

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
    res = await fetch(ANTHROPIC_URL, {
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
    if (res.status === 401) throw new Error('کلید Anthropic API نامعتبر است (۴۰۱)');
    if (res.status === 429) throw new Error('محدودیت نرخ Anthropic (۴۲۹) — کمی بعد دوباره امتحان کنید');
    if (res.status === 400) throw new Error('درخواست نامعتبر به Anthropic (۴۰۰)' + (detail ? ' — ' + detail : ''));
    throw new Error(`Anthropic: HTTP ${res.status}${detail ? ' — ' + detail : ''}`);
  }

  const data = await res.json();

  if (data.stop_reason === 'refusal') {
    throw new Error('مدل به‌دلیل سیاست ایمنی از ترجمهٔ این بخش خودداری کرد');
  }

  const textBlock = Array.isArray(data.content)
    ? data.content.find((b) => b.type === 'text')
    : null;
  if (!textBlock || typeof textBlock.text !== 'string') {
    throw new Error('پاسخ نامعتبر از Anthropic (بدون متن)');
  }

  try {
    return JSON.parse(stripCodeFence(textBlock.text));
  } catch {
    throw new Error('پاسخ Anthropic JSON معتبر نبود');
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
  if (!apiKey) throw new Error('کلید Gemini API وارد نشده است');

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
    res = await fetch(url, {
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
    try {
      const err = await res.json();
      detail = (err && err.error && err.error.message) || '';
      reason = (err && err.error && Array.isArray(err.error.details) &&
        err.error.details.map((d) => d.reason).filter(Boolean)[0]) || '';
    } catch { /* بدنه JSON نبود */ }
    if (reason === 'API_KEY_INVALID' || res.status === 400) {
      throw new Error('کلید Gemini API نامعتبر است' + (detail ? ' — ' + detail : ''));
    }
    if (res.status === 429) {
      throw new Error('محدودیت رایگان Gemini پر شد (۴۲۹) — کمی بعد یا فردا دوباره امتحان کنید');
    }
    if (res.status === 403) {
      throw new Error('دسترسی Gemini رد شد (۴۰۳) — کلید یا فعال‌بودن سرویس را بررسی کنید');
    }
    throw new Error(`Gemini: HTTP ${res.status}${detail ? ' — ' + detail : ''}`);
  }

  const data = await res.json();

  // بلاک ایمنی روی خودِ درخواست
  if (data.promptFeedback && data.promptFeedback.blockReason) {
    throw new Error('Gemini این محتوا را به‌دلیل ایمنی رد کرد (' + data.promptFeedback.blockReason + ')');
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
      throw new Error('پاسخ Gemini ناقص ماند (سقف توکن) — دستهٔ کوچک‌تری امتحان می‌شود');
    }
    throw new Error('پاسخ خالی از Gemini' + (fr ? ` (${fr})` : ''));
  }

  try {
    return JSON.parse(stripCodeFence(raw));
  } catch {
    throw new Error('پاسخ Gemini JSON معتبر نبود');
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
  if (!apiKey) throw new Error('کلید DeepSeek API وارد نشده است');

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
    res = await fetch(DEEPSEEK_URL, {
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
    if (res.status === 401) throw new Error('کلید DeepSeek API نامعتبر است (۴۰۱)');
    if (res.status === 402) throw new Error('موجودی حساب DeepSeek کافی نیست (۴۰۲)');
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
    throw new Error('پاسخ خالی از DeepSeek' + fr);
  }

  try {
    return JSON.parse(stripCodeFence(raw));
  } catch {
    throw new Error('پاسخ DeepSeek JSON معتبر نبود');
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
  if (!apiKey) throw new Error('توکن OpenRouter وارد نشده است');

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
    return fetch(OPENROUTER_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify(body)
    });
  }

  let res;
  try {
    res = await send(true);
    // بعضی مدل‌ها حالت json را پشتیبانی نمی‌کنند → یک‌بار بدون آن تکرار کن
    if (res.status === 400 || res.status === 404 || res.status === 422) {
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
    if (res.status === 401) throw new Error('توکن OpenRouter نامعتبر است (۴۰۱)');
    if (res.status === 402) throw new Error('اعتبار حساب OpenRouter کافی نیست (۴۰۲)');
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
    throw new Error('پاسخ خالی از OpenRouter' + fr);
  }

  try {
    return JSON.parse(stripCodeFence(raw));
  } catch {
    throw new Error('پاسخ OpenRouter JSON معتبر نبود');
  }
}

// ------------------------------------------ لایهٔ مشترک موتورهای مدل‌زبانی

const TRANSLATION_SCHEMA = {
  type: 'object',
  properties: { translations: { type: 'array', items: { type: 'string' } } },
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
 * ترجمهٔ یک دسته خط با هر موتور مدل‌زبانی (Gemini / Claude / DeepSeek).
 *
 * اگر مدل تعداد خط کمتری برگرداند (هم‌ترازی به‌هم بخورد)، خط‌های جامانده در یک
 * درخواستِ کوچکِ دوم دوباره ترجمه می‌شوند. هرچه بماند null باقی می‌ماند تا
 * هرگز متن انگلیسی به‌جای ترجمه نمایش داده نشود.
 */
async function translateLLM(texts, sl, engine, model, msg, isRetry) {
  const { system, user } = buildSubtitlePrompt(texts, sl, msg);
  const parsed = await llmJson(engine, model, system, user, msg, TRANSLATION_SCHEMA);
  // بعضی مدل‌ها مستقیم آرایه برمی‌گردانند و بعضی داخل کلید translations
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && Array.isArray(parsed.translations)
      ? parsed.translations
      : null;
  if (!list) throw new Error('ساختار پاسخ مدل نامعتبر بود');

  const out = alignTranslations(texts, list);

  const missing = [];
  out.forEach((v, i) => { if (v === null) missing.push(i); });

  if (missing.length && !isRetry) {
    try {
      const again = await translateLLM(
        missing.map((i) => texts[i]), sl, engine, model, msg, true
      );
      again.forEach((v, k) => { if (v) out[missing[k]] = v; });
    } catch {
      /* بازتلاش اختیاری است؛ خط‌های باقی‌مانده null می‌مانند (نه انگلیسی) */
    }
  }
  return out;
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
      .map((g) => ({ term: g.term.slice(0, 60), fa: g.fa.slice(0, 60) }))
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

  const res = await fetch(root + '/translate', {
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
