/**
 * تست یکپارچهٔ end-to-end با سرور محلی **واقعی**.
 *
 * برخلاف بقیهٔ تست‌ها اینجا هیچ mock ای در کار نیست: مدل واقعی quickmt
 * ترجمه می‌کند و امتیاز واقعی برمی‌گرداند. فقط مسیر Gemini جعلی است
 * (تا کلید API لازم نباشد و تست قطعی بماند).
 *
 * اگر سرور بالا نباشد، تست‌ها skip می‌شوند نه fail — تا CI بدون سرور نشکند.
 *
 * اجرا:  python local-server/server.py     (در ترمینال دیگر)
 *        node --test "tests/*.test.js"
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
const LOCAL_URL = process.env.PFS_LOCAL_URL || 'http://127.0.0.1:8765';

async function serverIsUp() {
  try {
    const res = await fetch(LOCAL_URL + '/health', {
      signal: AbortSignal.timeout(3000)
    });
    if (!res.ok) return false;
    return (await res.json()).ready === true;
  } catch {
    return false;
  }
}

/** سندباکس با fetch واقعی برای سرور محلی و Gemini جعلی. */
function loadReal() {
  const calls = { llm: 0, repaired: [] };
  const sandbox = {
    console, setTimeout, clearTimeout, AbortController,
    fetch: (url, opts) => {
      if (String(url).includes('127.0.0.1') || String(url).includes('localhost')) {
        return fetch(url, opts); // سرور واقعی
      }
      calls.llm++;
      const body = JSON.parse(opts.body);
      const userText = body.contents[0].parts[0].text;
      const ids = [...userText.matchAll(/^(\d+)\. SOURCE: (.+)$/gm)];
      ids.forEach((m) => calls.repaired.push(m[2]));
      return Promise.resolve({
        ok: true, status: 200,
        json: () => Promise.resolve({
          candidates: [{
            content: {
              parts: [{
                text: JSON.stringify({
                  translations: ids.map((m) => ({
                    id: Number(m[1]), text: '[بازبینی‌شده]'
                  }))
                })
              }]
            }
          }]
        })
      });
    },
    chrome: { runtime: { onMessage: { addListener() {} } } }
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'background.js' });
  return { sandbox, calls };
}

test('یکپارچه: سرور واقعی + دروازهٔ اطمینان', async (t) => {
  if (!await serverIsUp()) {
    t.skip('سرور محلی اجرا نیست — با python local-server/server.py بالا بیاورید');
    return;
  }

  const { sandbox, calls } = loadReal();

  // ترکیبی از جملات ساده (باید سالم ترجمه شوند) و اصطلاحات (باید flag شوند)
  const lines = [
    'Open the terminal and type the following command.',
    'This function returns a list of all active users.',
    "Let's play it by ear.",
    "That's sick!"
  ];

  const out = await sandbox.handleLocalBatch(
    lines, 'en', 'fa', 'hybrid',
    {
      localUrl: LOCAL_URL,
      confidenceGate: -0.09,
      geminiApiKey: 'fake-key-not-used-for-real',
      geminiModel: 'gemini-3.7-flash'
    }
  );

  // هر چهار خط باید خروجی داشته باشند
  assert.strictEqual(out.length, 4);
  out.forEach((v, i) => {
    assert.ok(typeof v === 'string' && v.trim(),
      `خط ${i} باید ترجمه داشته باشد، نه null`);
  });

  // دو جملهٔ ساده نباید به بازبینی رفته باشند
  assert.ok(!calls.repaired.includes(lines[0]),
    'جملهٔ فنی ساده نباید سهمیهٔ ابری مصرف کند');
  assert.ok(!calls.repaired.includes(lines[1]),
    'جملهٔ فنی ساده نباید سهمیهٔ ابری مصرف کند');

  // حداقل یکی از دو اصطلاح باید flag شده باشد
  const idiomsFlagged = calls.repaired.filter((s) => s.includes('ear') || s.includes('sick'));
  assert.ok(idiomsFlagged.length >= 1,
    'دروازه باید حداقل یکی از اصطلاحات را تشخیص دهد');
});

test('یکپارچه: خروجی فارسی نرمال‌شده است (ک/ی و نیم‌فاصله)', async (t) => {
  if (!await serverIsUp()) {
    t.skip('سرور محلی اجرا نیست');
    return;
  }

  const res = await fetch(LOCAL_URL + '/translate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      lines: ['This function returns a list of all active users.']
    })
  });
  const data = await res.json();
  const text = data.translations[0].text;

  // نویسهٔ عربی ي (U+064A) و ك (U+0643) نباید در خروجی باشد
  assert.ok(!text.includes('\u064A'), 'ي عربی نباید باقی بماند');
  assert.ok(!text.includes('\u0643'), 'ك عربی نباید باقی بماند');
  assert.ok(!/\d/.test(text) || /[\u06F0-\u06F9]/.test(text),
    'ارقام باید فارسی باشند');
});

test('یکپارچه: خط خالی حفظ می‌شود و مدل را صدا نمی‌زند', async (t) => {
  if (!await serverIsUp()) {
    t.skip('سرور محلی اجرا نیست');
    return;
  }

  const res = await fetch(LOCAL_URL + '/translate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ lines: ['hello', '', '   ', 'world'] })
  });
  const data = await res.json();

  assert.strictEqual(data.translations.length, 4);
  assert.strictEqual(data.translations[1].empty, true);
  assert.strictEqual(data.translations[2].empty, true);
  assert.strictEqual(data.translations[0].empty, false);
  assert.strictEqual(data.translations[3].empty, false);
});
