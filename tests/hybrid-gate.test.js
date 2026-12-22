/**
 * تست‌های دروازهٔ اطمینان و بازبینی انتخابی (قلبِ حالت hybrid).
 *
 * این تست‌ها مهم‌ترین ادعای معماری را می‌سنجند: فقط خط‌های کم‌اطمینان به
 * مدل بزرگ می‌روند، نه همهٔ خط‌ها. هیچ درخواست شبکه‌ای واقعی زده نمی‌شود.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(
  path.join(__dirname, '..', 'background.js'), 'utf8'
);

/**
 * سندباکسی که دو مسیر شبکه را از هم جدا می‌کند:
 *   • /translate  → سرور محلی جعلی (از roster امتیاز می‌گیرد)
 *   • Gemini      → مدل بزرگ جعلی که فقط «[اصلاح‌شده]» جلوی متن می‌گذارد
 * هر دو مسیر شمارش می‌شوند تا بتوانیم تعداد فراخوانی را assert کنیم.
 */
function loadWithRoster(roster) {
  const calls = { local: 0, llm: 0, llmLineCounts: [] };

  const fetchImpl = (url, opts) => {
    const body = JSON.parse(opts.body);

    if (String(url).includes('/translate')) {
      calls.local++;
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({
          ok: true,
          translations: body.lines.map((line) => {
            const entry = roster[line] || { text: 'ترجمه ' + line, confidence: -0.02 };
            return { text: entry.text, confidence: entry.confidence };
          })
        })
      });
    }

    // مسیر Gemini
    calls.llm++;
    const userText = body.contents[0].parts[0].text;
    // شماره‌های «N. SOURCE:» را می‌شماریم تا بدانیم چند خط فرستاده شد
    const ids = [...userText.matchAll(/^(\d+)\. SOURCE: (.+)$/gm)];
    calls.llmLineCounts.push(ids.length);

    const translations = ids.map((m) => ({
      id: Number(m[1]),
      text: '[اصلاح‌شده] ' + m[2]
    }));
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({
        candidates: [{
          content: { parts: [{ text: JSON.stringify({ translations }) }] }
        }]
      })
    });
  };

  const sandbox = {
    console, setTimeout, clearTimeout, AbortController,
    fetch: fetchImpl,
    chrome: { runtime: { onMessage: { addListener() {} } } }
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'background.js' });
  return { sandbox, calls };
}

const BASE_MSG = {
  geminiApiKey: 'test-key',
  geminiModel: 'gemini-3.7-flash',
  localUrl: 'http://127.0.0.1:8765'
};

// ------------------------------------------------------------------ حالت local

test('حالت local هرگز به مدل بزرگ درخواست نمی‌زند', async () => {
  const { sandbox, calls } = loadWithRoster({
    'good line': { text: 'خط خوب', confidence: -0.02 },
    'bad idiom': { text: 'اصطلاح تحت‌اللفظی', confidence: -0.40 }
  });

  const out = await sandbox.handleLocalBatch(
    ['good line', 'bad idiom'], 'en', 'fa', 'local', { ...BASE_MSG }
  );

  assert.strictEqual(calls.local, 1);
  assert.strictEqual(calls.llm, 0, 'حالت local نباید سهمیهٔ ابری مصرف کند');
  // حتی خط بد هم دست‌نخورده برمی‌گردد (بازبینی خاموش است)
  assert.deepStrictEqual([...out], ['خط خوب', 'اصطلاح تحت‌اللفظی']);
});

// ----------------------------------------------------------------- حالت hybrid

/*
 * توجه دربارهٔ داده‌های آزمون:
 * دروازه دو لایه است و لایهٔ دوم به **خودِ متن فارسی** نگاه می‌کند. پس
 * نمونه‌ها باید فارسیِ واقعی باشند، نه برچسب یک‌کلمه‌ای؛ وگرنه آزمون چیزی
 * را می‌سنجد که در دنیای واقعی وجود ندارد.
 */

// ترجمه‌های سالم: فارسی روان، بدون نشانهٔ خرابی
const CLEAN = {
  'open the terminal and type this command': {
    text: 'ترمینال را باز کنید و این دستور را تایپ کنید.', confidence: -0.03
  },
  'this function returns a list of users': {
    text: 'این تابع فهرستی از کاربران را برمی‌گرداند.', confidence: -0.05
  },
  'we will discuss the results later': {
    text: 'نتایج را بعداً بررسی خواهیم کرد.', confidence: -0.03
  }
};

// ترجمهٔ خراب: اصطلاح تحت‌اللفظی («زیر کاپوت» برای under the hood)
const BROKEN_IDIOM = {
  en: 'how these models work under the hood',
  text: 'چگونه این مدل‌ها در زیر کاپوت کار می‌کنند',
  confidence: -0.25
};

test('حالت hybrid فقط خط‌های مشکوک را بازبینی می‌کند', async () => {
  const { sandbox, calls } = loadWithRoster({
    ...CLEAN,
    [BROKEN_IDIOM.en]: { text: BROKEN_IDIOM.text, confidence: BROKEN_IDIOM.confidence }
  });

  const lines = [
    'open the terminal and type this command',
    'this function returns a list of users',
    BROKEN_IDIOM.en,
    'we will discuss the results later'
  ];
  const out = await sandbox.handleLocalBatch(lines, 'en', 'fa', 'hybrid',
    { ...BASE_MSG, confidenceGate: -0.09 });

  assert.strictEqual(calls.llm, 1, 'باید دقیقاً یک درخواست بازبینی زده شود');
  assert.deepStrictEqual(calls.llmLineCounts, [1],
    'فقط خط دارای اصطلاح تحت‌اللفظی باید فرستاده شود، نه هر چهار خط');

  // خط‌های سالم دست‌نخورده می‌مانند
  assert.strictEqual(out[0], CLEAN[lines[0]].text);
  assert.strictEqual(out[1], CLEAN[lines[1]].text);
  assert.strictEqual(out[3], CLEAN[lines[3]].text);
  // خط مشکوک بازنویسی شده
  assert.strictEqual(out[2], '[اصلاح‌شده] ' + BROKEN_IDIOM.en);
});

test('اگر همهٔ خط‌ها سالم باشند هیچ درخواست ابری زده نمی‌شود', async () => {
  const { sandbox, calls } = loadWithRoster(CLEAN);
  await sandbox.handleLocalBatch(Object.keys(CLEAN), 'en', 'fa', 'hybrid',
    { ...BASE_MSG, confidenceGate: -0.09 });
  assert.strictEqual(calls.llm, 0, 'ویدیوی تمیز = صفر مصرف سهمیه');
});

test('ترجمهٔ پراطمینان ولی خراب هم گرفته می‌شود', async () => {
  /*
   * مهم‌ترین آزمون این فایل.
   * این خروجی واقعیِ مدل با conf = -0.011 بود — یعنی مدل «خیلی مطمئن» بود
   * و دروازهٔ تک‌لایهٔ قدیمی آن را رد می‌کرد. لایهٔ دوم باید بگیردش.
   */
  const en = 'now if you have ever wondered why your code keeps breaking every ' +
    'single time you deploy it then this video is going to save you a lot of pain';
  const fa = 'در حال حاضر اگر شما تا به حال تعجب که چرا کد خود را نگه می‌دارد ' +
    'شکستن هر بار که شما آن را راه اندازی و سپس این ویدیو به شما مقدار زیادی از ' +
    'درد را نجات دهد';

  const { sandbox, calls } = loadWithRoster({ [en]: { text: fa, confidence: -0.011 } });
  await sandbox.handleLocalBatch([en], 'en', 'fa', 'hybrid',
    { ...BASE_MSG, confidenceGate: -0.09 });

  assert.strictEqual(calls.llm, 1,
    'دروازه باید آشغالِ پراطمینان را بگیرد، حتی وقتی conf عالی است');
});

test('خط‌های مشکوک در دسته‌های حداکثر ۴۰تایی فرستاده می‌شوند', async () => {
  // ۹۵ خط که همه اصطلاح تحت‌اللفظی دارند → باید ۴۰ + ۴۰ + ۱۵ شود
  const roster = {};
  const lines = [];
  for (let i = 0; i < 95; i++) {
    const key = `sentence ${i} under the hood`;
    lines.push(key);
    roster[key] = { text: `جملهٔ ${i} در زیر کاپوت کار می‌کند`, confidence: -0.5 };
  }

  const { sandbox, calls } = loadWithRoster(roster);
  await sandbox.handleLocalBatch(lines, 'en', 'fa', 'hybrid',
    { ...BASE_MSG, confidenceGate: -0.09 });

  assert.deepStrictEqual(calls.llmLineCounts, [40, 40, 15]);
});

test('شکست بازبینی ترجمهٔ محلی را از بین نمی‌برد', async () => {
  const { sandbox } = loadWithRoster({
    bad: { text: 'ترجمهٔ محلی', confidence: -0.5 }
  });
  // کلید API نداریم → callGemini خطا می‌دهد
  const out = await sandbox.handleLocalBatch(
    ['bad'], 'en', 'fa', 'hybrid',
    { localUrl: 'http://127.0.0.1:8765', confidenceGate: -0.09 }
  );
  // مهم: نتیجه null نمی‌شود؛ ترجمهٔ محلی باقی می‌ماند
  assert.strictEqual(out[0], 'ترجمهٔ محلی');
});

// -------------------------------------------------------------------- کش حافظه

test('خط تکراری بار دوم از کش می‌آید و سرور دوباره صدا زده نمی‌شود', async () => {
  const { sandbox, calls } = loadWithRoster({
    repeated: { text: 'تکراری', confidence: -0.02 }
  });

  await sandbox.handleLocalBatch(['repeated'], 'en', 'fa', 'local', { ...BASE_MSG });
  assert.strictEqual(calls.local, 1);

  const second = await sandbox.handleLocalBatch(
    ['repeated'], 'en', 'fa', 'local', { ...BASE_MSG }
  );
  assert.strictEqual(calls.local, 1, 'بار دوم نباید سرور صدا زده شود');
  assert.strictEqual(second[0], 'تکراری');
});

test('خط‌های کش‌شده دوباره برای بازبینی فرستاده نمی‌شوند', async () => {
  const en = 'they work under the hood';
  const { sandbox, calls } = loadWithRoster({
    [en]: { text: 'آنها در زیر کاپوت کار می‌کنند', confidence: -0.4 }
  });

  // بار اول: ترجمه + بازبینی
  await sandbox.handleLocalBatch([en], 'en', 'fa', 'hybrid',
    { ...BASE_MSG, confidenceGate: -0.09 });
  assert.strictEqual(calls.llm, 1);

  // بار دوم: نتیجهٔ اصلاح‌شده در کش است، پس نه ترجمه نه بازبینی
  await sandbox.handleLocalBatch([en], 'en', 'fa', 'hybrid',
    { ...BASE_MSG, confidenceGate: -0.09 });
  assert.strictEqual(calls.llm, 1, 'بازبینی نباید تکرار شود');
  assert.strictEqual(calls.local, 1);
});

// ------------------------------------------------------- هم‌ترازی مبتنی بر id

test('اگر مدل خطی را جا بیندازد بقیه جابه‌جا نمی‌شوند', async () => {
  const sandbox = {
    console, setTimeout, clearTimeout, AbortController,
    // مدل عمداً فقط خط دوم را برمی‌گرداند
    fetch: () => Promise.resolve({
      ok: true, status: 200,
      json: () => Promise.resolve({
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify({ translations: [{ id: 2, text: 'دومی درست' }] })
            }]
          }
        }]
      })
    }),
    chrome: { runtime: { onMessage: { addListener() {} } } }
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'background.js' });

  const out = await sandbox.repairTranslations(
    ['one', 'two', 'three'],
    ['یک', 'دو', 'سه'],
    'en', 'gemini', 'gemini-3.7-flash',
    { geminiApiKey: 'k', geminiModel: 'gemini-3.7-flash' }
  );

  // فقط خانهٔ دوم پر می‌شود؛ بقیه null می‌مانند تا draft محلی حفظ شود
  assert.strictEqual(out[0], null);
  assert.strictEqual(out[1], 'دومی درست');
  assert.strictEqual(out[2], null);
});
