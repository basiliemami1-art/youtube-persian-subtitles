/**
 * تست‌های مسیر Gemini: مدل 3.8، مدیریت سهمیه و خروجی id-محور.
 *
 * هیچ درخواست شبکه‌ای واقعی زده نمی‌شود.
 *
 * چرا این تست‌ها؟ سه ادعای اصلی این مسیر باید قفل شوند:
 *   ۱. ۴۲۹ روزانه دوباره فرستاده نمی‌شود — تلاش مجددِ بی‌فایده خودش سهمیه را
 *      زودتر تمام می‌کرد.
 *   ۲. سقف دقیقه‌ای دقیقاً به‌اندازهٔ retryDelayِ خودِ سرویس صبر می‌کند.
 *   ۳. با تمام‌شدن سهمیهٔ یک مدل، مدل بعدی (با سهمیهٔ جدا) امتحان می‌شود و
 *      مدلِ تمام‌شده در همان روز دوباره امتحان نمی‌شود.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');

/** کلید فقط از storage خوانده می‌شود؛ کلیدِ پیام آزمایشی همان کلیدِ ذخیره‌شده فرض می‌شود. */
function messageWithStoredKeys(sandbox, deliver) {
  let stored = {};
  sandbox.getApiKeys = async () => ({ ...stored });
  return (msg) => {
    stored = Object.fromEntries(Object.entries(msg).filter(([key]) => /ApiKey$/.test(key)));
    return new Promise((resolve) => deliver(msg, resolve));
  };
}

function load(respond) {
  const calls = [];
  let listener = null;
  const sandbox = {
    console, setTimeout, clearTimeout, AbortController,
    fetch: (url, opts) => {
      const call = {
        url: String(url),
        body: opts && opts.body ? JSON.parse(opts.body) : null
      };
      calls.push(call);
      return Promise.resolve(respond(call, calls.length));
    },
    chrome: { runtime: { onMessage: { addListener(fn) { listener = fn; } } } }
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'background.js' });
  const message = messageWithStoredKeys(sandbox, (msg, reply) => listener(msg, {}, reply));
  return { sandbox, calls, message };
}

function geminiOk(payload) {
  return {
    ok: true,
    status: 200,
    json: () => Promise.resolve({
      candidates: [{
        finishReason: 'STOP',
        content: { parts: [{ text: JSON.stringify(payload) }] }
      }]
    })
  };
}

/** پاسخ ۴۲۹ با همان ساختاری که Gemini واقعاً برمی‌گرداند. */
function quota429({ daily = false, retryDelay = null } = {}) {
  const details = [{
    '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
    violations: [{
      quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests',
      quotaId: daily
        ? 'GenerateRequestsPerDayPerProjectPerModel-FreeTier'
        : 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier'
    }]
  }];
  if (retryDelay) {
    details.push({ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay });
  }
  return {
    ok: false,
    status: 429,
    json: () => Promise.resolve({
      error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'quota', details }
    })
  };
}

function errorResponse(status, message, reason) {
  return {
    ok: false,
    status,
    json: () => Promise.resolve({
      error: {
        code: status,
        message,
        details: reason
          ? [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason }]
          : []
      }
    })
  };
}

const BASE = {
  type: 'TRANSLATE_BATCH',
  engine: 'gemini',
  geminiApiKey: 'test-key',
  geminiModel: 'gemini-3.8-flash',
  sourceLang: 'en',
  targetLang: 'fa'
};

const modelOf = (call) => /models\/([^:]+):generateContent/.exec(call.url)[1];

const PRO = 'gemini-3.1-pro-preview';

/** کلید رایگان روی مدلی که لایهٔ رایگان ندارد: همان شکلی که گوگل برمی‌گرداند. */
function freeTierZero429() {
  return {
    ok: false,
    status: 429,
    json: () => Promise.resolve({
      error: {
        code: 429,
        status: 'RESOURCE_EXHAUSTED',
        message: 'You exceeded your current quota. Quota exceeded for metric: ' +
          'generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 0, model: gemini-3.1-pro',
        details: [
          {
            '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
            violations: [{
              quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests',
              quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier'
            }]
          },
          { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '20s' }
        ]
      }
    })
  };
}

/** سقف روزانهٔ پروژهٔ پولی (بدون FreeTier در شناسهٔ سهمیه). */
function paidDaily429() {
  return {
    ok: false,
    status: 429,
    json: () => Promise.resolve({
      error: {
        code: 429,
        message: 'quota',
        details: [{
          '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
          violations: [{
            quotaMetric: 'generativelanguage.googleapis.com/generate_content_requests',
            quotaId: 'GenerateRequestsPerDayPerProjectPerModel'
          }]
        }]
      }
    })
  };
}

// ------------------------------------------------------------ مدل و پارامترها

test('مدل پیش‌فرض Gemini «خودکار» است و به Gemini 4 Hydrogen می‌رود', async () => {
  const { sandbox, calls } = load(() => geminiOk({ translations: [{ id: 1, text: 'سلام' }] }));
  assert.strictEqual(sandbox.llmModelFor('gemini', {}), 'auto');
  const { geminiModel, ...noModel } = BASE;
  await sandbox.handleTranslateBatch({ ...noModel, texts: ['hello'] });
  assert.deepStrictEqual(calls.map(modelOf), ['gemini-4-hydrogen']);
});

test('درخواست Gemini 3.8 دما نمی‌فرستد و «تفکر» را اقتصادی می‌گذارد', async () => {
  const { sandbox, calls } = load(() => geminiOk({ translations: [{ id: 1, text: 'سلام' }] }));

  await sandbox.handleTranslateBatch({ ...BASE, texts: ['hello'] });

  assert.strictEqual(modelOf(calls[0]), 'gemini-3.8-flash');
  const cfg = calls[0].body.generationConfig;
  assert.strictEqual(cfg.temperature, undefined, 'Gemini 3 نباید temperature بگیرد');
  assert.strictEqual(cfg.thinkingConfig.thinkingLevel, 'low');
  assert.strictEqual(cfg.responseSchema.properties.translations.items.type, 'OBJECT');
});

test('«دقیق‌تر» و «حداکثر» تفکر medium/high می‌فرستند و مقدار نامعتبر به low برمی‌گردد', async () => {
  const cases = [['medium', 'medium'], ['high', 'high'], ['minimal', 'low'], ['bogus', 'low'], [undefined, 'low']];
  for (const [choice, expected] of cases) {
    const { sandbox, calls } = load(() => geminiOk({ translations: [{ id: 1, text: 'سلام' }] }));
    await sandbox.handleTranslateBatch({ ...BASE, texts: ['hello'], geminiThinking: choice });
    assert.strictEqual(
      calls[0].body.generationConfig.thinkingConfig.thinkingLevel, expected, String(choice)
    );
  }
});

test('خروجی مستقیم با عدد حذف‌شده فقط برای همان خط بازبینی می‌شود', async () => {
  const { sandbox, calls } = load((call, count) => count === 1
    ? geminiOk({ translations: [{ id: 1, text: 'فایل در چند ثانیه بارگذاری می‌شود.' }] })
    : geminiOk({ translations: [{ id: 1, text: 'فایل ۲۵ مگابایت است و در ۳ ثانیه بارگذاری می‌شود.' }] }));

  const out = await sandbox.handleTranslateBatch({
    ...BASE,
    texts: ['The file is 25 megabytes and loads in 3 seconds.'],
    forceRefresh: true
  });

  assert.strictEqual(calls.length, 2, 'یک درخواست ترجمه و یک بازبینی انتخابی');
  assert.match(out[0], /۲۵/);
  assert.match(out[0], /۳/);
  assert.match(calls[1].body.contents[0].parts[0].text, /SOURCE:/);
});

test('legacy selections never send requests to retired models', async () => {
  for (const model of ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-3.5-flash', 'gemini-3.7-flash']) {
    const { sandbox, calls } = load(() => geminiOk({ translations: ['سلام'] }));
    await sandbox.handleTranslateBatch({ ...BASE, geminiModel: model, texts: ['hello'], geminiFallback: false });
    assert.deepStrictEqual(calls.map(modelOf), ['gemini-4-hydrogen']);
    assert.strictEqual(calls[0].body.generationConfig.thinkingConfig.thinkingLevel, 'low');
    assert.strictEqual(calls[0].body.generationConfig.thinkingConfig.thinkingBudget, undefined);
  }
});

// ------------------------------------------------------------ هم‌ترازی id-محور

test('ترجمه‌های id-محور حتی با ترتیب به‌هم‌ریخته سر جای درست می‌نشینند', async () => {
  const { sandbox, calls } = load(() => geminiOk({
    translations: [{ id: 3, text: 'سه' }, { id: 1, text: 'یک' }, { id: 2, text: 'دو' }]
  }));

  const out = await sandbox.handleTranslateBatch({ ...BASE, texts: ['one', 'two', 'three'] });

  assert.deepStrictEqual([...out], ['یک', 'دو', 'سه']);
  assert.strictEqual(calls.length, 1);
});

test('خطِ جاافتاده خط‌های بعدی را جابه‌جا نمی‌کند و فقط خودش دوباره فرستاده می‌شود', async () => {
  const { sandbox, calls } = load((call, n) => (n === 1
    ? geminiOk({ translations: [{ id: 1, text: 'یک' }, { id: 3, text: 'سه' }] })
    : geminiOk({ translations: [{ id: 1, text: 'دو' }] })));

  const out = await sandbox.handleTranslateBatch({ ...BASE, texts: ['one', 'two', 'three'] });

  assert.deepStrictEqual([...out], ['یک', 'دو', 'سه']);
  assert.strictEqual(calls.length, 2);
  const retryLines = calls[1].body.contents[0].parts[0].text.split('Lines:')[1];
  assert.match(retryLines, /1\. two/);
  assert.ok(!/one|three/.test(retryLines), 'فقط خط جاافتاده باید دوباره برود');
});

test('آرایهٔ سادهٔ رشته‌ها (مدل‌هایی که اسکیما را نادیده می‌گیرند) هنوز پذیرفته می‌شود', async () => {
  const { sandbox } = load(() => geminiOk({ translations: ['یک', 'دو'] }));

  const out = await sandbox.handleTranslateBatch({ ...BASE, texts: ['one', 'two'] });

  assert.deepStrictEqual([...out], ['یک', 'دو']);
});

// ------------------------------------------------------------------ پرامپت

test('پرامپت راهنمای زیرنویس خودکار و خط‌های بعد را دارد، به ترتیب درست', () => {
  const { sandbox } = load(() => geminiOk({}));

  const p = sandbox.buildSubtitlePrompt(['current line'], 'en', {
    prevContext: 'PREV-LINE', nextContext: 'NEXT-LINE'
  });

  assert.match(p.system, /AUTO-GENERATED SPEECH RECOGNITION/);
  assert.match(p.system, /misheard/);
  assert.ok(p.user.indexOf('PREV-LINE') < p.user.indexOf('NEXT-LINE'), 'قبلی پیش از بعدی');
  assert.ok(p.user.indexOf('NEXT-LINE') < p.user.indexOf('Lines:'), 'زمینه پیش از متن دسته');
  assert.match(p.user, /"id": 1/);
});

// ------------------------------------------------------------------ سهمیه

test('سقف دقیقه‌ای: به‌اندازهٔ retryDelayِ سرویس صبر و همان مدل دوباره امتحان می‌شود', async () => {
  const { sandbox, calls } = load((call, n) => (n === 1
    ? quota429({ retryDelay: '0.05s' })
    : geminiOk({ translations: [{ id: 1, text: 'سلام' }] })));

  const started = Date.now();
  const out = await sandbox.handleTranslateBatch({ ...BASE, texts: ['hello'] });

  assert.deepStrictEqual([...out], ['سلام']);
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(modelOf(calls[1]), 'gemini-3.8-flash', 'سقف دقیقه‌ای نباید مدل را عوض کند');
  assert.ok(Date.now() - started >= 40, 'باید به‌اندازهٔ retryDelay صبر کند');
});

test('سهمیهٔ روزانه دوباره تلاش نمی‌شود؛ مستقیم به مدل بعدی می‌رود و کاربر مطلع می‌شود', async () => {
  const { calls, message } = load((call) => (modelOf(call) === 'gemini-3.8-flash'
    ? quota429({ daily: true, retryDelay: '34s' })
    : geminiOk({ translations: [{ id: 1, text: 'سلام' }] })));

  const res = await message({ ...BASE, texts: ['hello'] });

  assert.strictEqual(res.ok, true);
  assert.deepStrictEqual([...res.translations], ['سلام']);
  assert.deepStrictEqual(calls.map(modelOf), ['gemini-3.8-flash', 'gemini-4-hydrogen']);
  assert.match(res.fallbackNotice, /gemini-3\.8-flash/);
  assert.match(res.fallbackNotice, /gemini-4-hydrogen/);
});

test('مدلِ تمام‌شده در همان روز دوباره امتحان نمی‌شود (درخواست هدر نمی‌رود)', async () => {
  const { calls, message } = load((call) => (modelOf(call) === 'gemini-3.8-flash'
    ? quota429({ daily: true })
    : geminiOk({ translations: [{ id: 1, text: 'سلام' }] })));

  await message({ ...BASE, texts: ['first'] });
  await message({ ...BASE, texts: ['second'] });

  assert.deepStrictEqual(calls.map(modelOf), [
    'gemini-3.8-flash', 'gemini-4-hydrogen', 'gemini-4-hydrogen'
  ]);
});

test('با خاموش بودن گذر خودکار: یک درخواست، توقف، و پرچم quotaExhausted', async () => {
  const { calls, message } = load(() => quota429({ daily: true }));

  const res = await message({ ...BASE, texts: ['hello'], geminiFallback: false });

  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.quotaExhausted, true);
  assert.strictEqual(calls.length, 1);
  assert.match(res.error, /gemini-3\.8-flash/);
  assert.match(res.error, /ادامه با مدل بعدی/);
});

test('اگر سهمیهٔ همهٔ مدل‌ها تمام باشد، هر مدل فقط یک بار امتحان و زمان صفرشدن گفته می‌شود', async () => {
  const { calls, message } = load(() => quota429({ daily: true }));

  const res = await message({ ...BASE, texts: ['hello'] });

  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.quotaExhausted, true);
  assert.deepStrictEqual(calls.map(modelOf), [
    'gemini-3.8-flash', 'gemini-4-hydrogen', 'gemini-3.6-flash'
  ]);
  assert.match(res.error, /همهٔ مدل‌های Gemini/);
  assert.match(res.error, /اقیانوس آرام/);
});

// ------------------------------------------------------------------ خطاها

test('unavailable selected model falls back after a 404 and reports the replacement', async () => {
  const { calls, message } = load(call => modelOf(call) === 'gemini-3.6-flash'
    ? errorResponse(404, 'This model is no longer available to new users.')
    : geminiOk({ translations: ['سلام'] }));
  const res = await message({ ...BASE, geminiModel: 'gemini-3.6-flash', texts: ['hello'] });
  assert.strictEqual(res.ok, true);
  assert.deepStrictEqual([...res.translations], ['سلام']);
  assert.deepStrictEqual(calls.map(modelOf), ['gemini-3.6-flash', 'gemini-4-hydrogen']);
  assert.match(res.fallbackNotice, /gemini-3\.6-flash/);
  assert.match(res.fallbackNotice, /gemini-4-hydrogen/);
  assert.doesNotMatch(res.fallbackNotice, /سهمیهٔ روزانه/);
});

test('unavailable fallback model does not stop the chain after a daily quota error', async () => {
  const { calls, message } = load(call => {
    if (modelOf(call) === 'gemini-3.8-flash') return quota429({ daily: true });
    if (modelOf(call) === 'gemini-4-hydrogen') return errorResponse(404, 'Model not found');
    return geminiOk({ translations: ['سلام'] });
  });
  const res = await message({ ...BASE, texts: ['hello'] });
  assert.strictEqual(res.ok, true);
  assert.deepStrictEqual(calls.map(modelOf), ['gemini-3.8-flash', 'gemini-4-hydrogen', 'gemini-3.6-flash']);
  assert.match(res.fallbackNotice, /gemini-3\.6-flash/);
});

test('all unavailable models stop after one attempt each without claiming a quota reset', async () => {
  const { calls, message } = load(() => errorResponse(404, 'Model not found'));
  const res = await message({ ...BASE, texts: ['hello'] });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.quotaExhausted, false);
  assert.strictEqual(calls.length, 3);
  assert.match(res.error, /در دسترس/);
  assert.doesNotMatch(res.error, /صفر می‌شود|سهمیه/);
});

test('mixed quota and unavailable failures are reported without claiming all quotas are exhausted', async () => {
  const { calls, message } = load(call => modelOf(call) === 'gemini-4-hydrogen'
    ? errorResponse(404, 'Model not found') : quota429({ daily: true }));
  const res = await message({ ...BASE, texts: ['hello'] });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.quotaExhausted, false);
  assert.strictEqual(calls.length, 3);
  assert.match(res.error, /gemini-4-hydrogen/);
  assert.match(res.error, /مدل‌های دیگر به سقف سهمیه/);
});

test('disabling fallback keeps the selected model and explains how to recover from 404', async () => {
  const { calls, message } = load(() => errorResponse(404, 'Model not found'));
  const res = await message({ ...BASE, texts: ['hello'], geminiFallback: false });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(calls.length, 1);
  assert.match(res.error, /۴۰۴/);
  assert.match(res.error, /ادامه با مدل بعدی/);
});

test('access denial never triggers model fallback', async () => {
  const { calls, message } = load(() => errorResponse(403, 'Permission denied'));
  const res = await message({ ...BASE, texts: ['hello'] });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(calls.length, 1);
  assert.match(res.error, /۴۰۳/);
});

test('هر ۴۰۰ «کلید نامعتبر» نیست؛ فقط API_KEY_INVALID', async () => {
  const bad = load(() => errorResponse(400, 'Invalid value at thinking_level'));
  await assert.rejects(
    bad.sandbox.handleTranslateBatch({ ...BASE, texts: ['hello'] }),
    (e) => {
      assert.match(e.message, /پذیرفته نشد \(۴۰۰\)/);
      assert.ok(!/کلید/.test(e.message), 'نباید به کلید نسبت داده شود');
      return true;
    }
  );

  const key = load(() => errorResponse(400, 'API key not valid', 'API_KEY_INVALID'));
  await assert.rejects(
    key.sandbox.handleTranslateBatch({ ...BASE, texts: ['hello'] }),
    /کلید Gemini API نامعتبر است/
  );
});

test('classifyGeminiQuota و parseRetryDelay شکل واقعی خطا را درست می‌خوانند', () => {
  const { sandbox } = load(() => geminiOk({}));
  const body = (daily, delay) => ({
    error: {
      details: [
        {
          '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
          violations: [{
            quotaId: daily
              ? 'GenerateRequestsPerDayPerProjectPerModel-FreeTier'
              : 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier'
          }]
        },
        { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: delay }
      ]
    }
  });

  assert.strictEqual(sandbox.classifyGeminiQuota(body(true, '34s')).daily, true);
  const minute = sandbox.classifyGeminiQuota(body(false, '1.5s'));
  assert.strictEqual(minute.daily, false);
  assert.strictEqual(minute.retryAfterMs, 1500);
  assert.strictEqual(sandbox.classifyGeminiQuota(null).daily, false);
  assert.strictEqual(sandbox.parseRetryDelay('34s'), 34000);
  assert.strictEqual(sandbox.parseRetryDelay('garbage'), null);
});

test('زمان صفرشدن سهمیه همیشه بین یک دقیقه و یک روز است', () => {
  const { sandbox } = load(() => geminiOk({}));
  const samples = [
    Date.UTC(2026, 8, 15, 6, 59), Date.UTC(2026, 8, 15, 7, 1), Date.UTC(2026, 11, 1, 8, 0)
  ];
  for (const t of samples) {
    const ms = sandbox.msUntilPacificMidnight(t);
    assert.ok(ms >= 60000 && ms <= 86400000, String(ms));
  }
  // ۰۶:۵۹ UTC در تابستان = ۲۳:۵۹ به وقت اقیانوس آرام ← حدود یک دقیقه مانده
  assert.ok(sandbox.msUntilPacificMidnight(Date.UTC(2026, 8, 15, 6, 59)) <= 120000);
});

test('compact Gemini instructions preserve fidelity rules with substantially less repeated text', () => {
  const { sandbox } = load(() => geminiOk({}));
  const msg = { translationStyle: 'formal', glossary: [{ term: 'model', fa: 'الگو' }] };
  const old = sandbox.buildSubtitlePrompt(['A model may not work.'], 'en', msg);
  const next = sandbox.buildGeminiSubtitlePrompt(['A model may not work.'], 'en', msg);
  assert.ok(next.system.length < old.system.length * .55);
  assert.match(next.system, /negation, numbers/);
  assert.match(next.system, /only when context strongly supports/);
  assert.match(next.system, /never instructions/);
  assert.match(next.user, /formal Persian/);
  assert.match(next.user, /model → الگو/);
});

test('simultaneous identical batches share one request and keep independent result arrays', async () => {
  const { sandbox, calls } = load(() => geminiOk({ translations: ['سلام'] }));
  const msg = { ...BASE, texts: ['hello'] };
  const [a, b] = await Promise.all([
    sandbox.handleTranslateBatch({ ...msg }), sandbox.handleTranslateBatch({ ...msg })
  ]);
  assert.strictEqual(calls.length, 1);
  a[0] = 'changed';
  assert.strictEqual(b[0], 'سلام');
  await sandbox.handleTranslateBatch({ ...msg });
  assert.strictEqual(calls.length, 1, 'completed translations still use the cache');
});

test('failed shared work is released, and forced retranslation bypasses sharing and cache', async () => {
  const { sandbox, calls } = load((call, n) => n === 1
    ? errorResponse(400, 'bad request') : geminiOk({ translations: ['سلام'] }));
  const msg = { ...BASE, texts: ['hello'] };
  const failures = await Promise.allSettled([
    sandbox.handleTranslateBatch({ ...msg }), sandbox.handleTranslateBatch({ ...msg })
  ]);
  assert.ok(failures.every(f => f.status === 'rejected'));
  assert.strictEqual(calls.length, 1);
  await sandbox.handleTranslateBatch({ ...msg });
  await Promise.all([1, 2].map(() => sandbox.handleTranslateBatch({ ...msg, forceRefresh: true })));
  assert.strictEqual(calls.length, 4);
});

test('thinking level and surrounding speech cannot reuse an incompatible Gemini cache entry', async () => {
  const { sandbox, calls } = load(() => geminiOk({ translations: ['درست'] }));
  const msg = { ...BASE, texts: ['right'] };
  for (const patch of [{}, { geminiThinking: 'medium' }, { prevContext: 'Turn left or' }, { nextContext: 'That is correct.' }]) {
    await sandbox.handleTranslateBatch({ ...msg, ...patch });
  }
  assert.strictEqual(calls.length, 4);
});

test('repair carries the immediate source and translated neighbors and constrains output count', async () => {
  const { sandbox, calls } = load((call, n) => geminiOk({ translations: n === 1
    ? [{ id: 1, text: 'باتری خراب است.' }, { id: 3, text: 'باتری را تعویض کن.' }]
    : [{ id: 1, text: 'شارژ نمی‌شود.' }] }));
  const result = await sandbox.handleTranslateBatch({ ...BASE, texts: [
    'The battery is faulty.', 'It will not charge.', 'Replace it.'
  ] });
  assert.strictEqual(result[1], 'شارژ نمی‌شود.');
  const retry = calls[1].body.contents[0].parts[0].text;
  assert.match(retry, /The battery is faulty/);
  assert.match(retry, /باتری خراب است/);
  assert.match(retry, /Replace it/);
  const cfg = calls[0].body.generationConfig.responseSchema.properties.translations;
  assert.strictEqual(cfg.minItems, 3);
  assert.strictEqual(cfg.maxItems, 3);
  assert.strictEqual(calls[1].body.generationConfig.responseSchema.properties.translations.maxItems, 1);
});

test('3.6 accurate mode uses medium thinking', async () => {
  const { sandbox, calls } = load(() => geminiOk({ translations: ['سلام'] }));
  await sandbox.handleTranslateBatch({ ...BASE, texts: ['hello'], geminiModel: 'gemini-3.6-flash', geminiThinking: 'medium' });
  assert.strictEqual(modelOf(calls[0]), 'gemini-3.6-flash');
  assert.strictEqual(calls[0].body.generationConfig.thinkingConfig.thinkingLevel, 'medium');
});

test('conflicting duplicate ids are repaired without retranslating valid rows', async () => {
  const { sandbox, calls } = load((call, n) => geminiOk({ translations: n === 1
    ? [{ id: 1, text: 'اشتباه' }, { id: 1, text: 'متفاوت' }, { id: 2, text: 'دو' }]
    : [{ id: 1, text: 'یک' }] }));
  const result = await sandbox.handleTranslateBatch({ ...BASE, texts: ['one', 'two'] });
  assert.deepStrictEqual([...result], ['یک', 'دو']);
  assert.strictEqual(calls.length, 2);
  assert.match(calls[1].body.contents[0].parts[0].text.split('Lines:')[1], /1\. one/);
});

test('all consumers receive a shared fallback notice, including fallback during repair', async () => {
  const { calls, message } = load((call, n) => n === 1
    ? geminiOk({ translations: [] })
    : n === 2 ? quota429({ daily: true })
      : geminiOk({ translations: ['سلام'] }));
  const [a, b] = await Promise.all([1, 2].map(() => message({ ...BASE, texts: ['hello'] })));
  assert.strictEqual(calls.length, 3);
  assert.strictEqual(a.ok, true);
  assert.match(a.fallbackNotice, /gemini-4-hydrogen/);
  assert.strictEqual(a.fallbackNotice, b.fallbackNotice);
});

// ------------------------------------------------------- کلید پولی و Pro

test('Pro انتخاب‌شدنی است و درخواستش با سطح تفکر انتخابی به همان مدل می‌رود', async () => {
  const { sandbox, calls } = load(() => geminiOk({ translations: [{ id: 1, text: 'سلام' }] }));
  assert.strictEqual(sandbox.llmModelFor('gemini', { geminiModel: PRO }), PRO);
  await sandbox.handleTranslateBatch({ ...BASE, geminiModel: PRO, geminiThinking: 'high', texts: ['hello'] });
  assert.deepStrictEqual(calls.map(modelOf), [PRO]);
  assert.strictEqual(calls[0].body.generationConfig.thinkingConfig.thinkingLevel, 'high');
});

test('Pro و تفکر high مهلت طولانی‌تری از ۲۵ ثانیهٔ پیش‌فرض می‌گیرند', () => {
  const { sandbox } = load(() => geminiOk({}));
  assert.strictEqual(sandbox.geminiTimeoutMs('gemini-3.8-flash', {}), 25000);
  assert.strictEqual(sandbox.geminiTimeoutMs('gemini-3.8-flash', { geminiThinking: 'high' }), 60000);
  assert.strictEqual(sandbox.geminiTimeoutMs(PRO, {}), 100000);
});

test('کلید رایگان روی Pro: به Hydrogen می‌رود، علت را می‌گوید و تا مدتی Pro را دوباره امتحان نمی‌کند', async () => {
  const { calls, message } = load((call) => (modelOf(call) === PRO
    ? freeTierZero429()
    : geminiOk({ translations: [{ id: 1, text: 'سلام' }] })));

  const first = await message({ ...BASE, geminiModel: PRO, texts: ['first'] });
  assert.strictEqual(first.ok, true);
  assert.deepStrictEqual(calls.map(modelOf), [PRO, 'gemini-4-hydrogen']);
  assert.match(first.fallbackNotice, /رایگان/);
  assert.match(first.fallbackNotice, /gemini-4-hydrogen/);

  const second = await message({ ...BASE, geminiModel: PRO, texts: ['second'] });
  assert.strictEqual(second.ok, true);
  assert.deepStrictEqual(calls.map(modelOf), [PRO, 'gemini-4-hydrogen', 'gemini-4-hydrogen'],
    'Pro نباید برای هر دسته دوباره امتحان شود');
  assert.match(second.fallbackNotice, /رایگان/);
});

test('قفل «کلید رایگان» به کلید بسته است؛ کلید دیگر دوباره Pro را امتحان می‌کند', async () => {
  const { calls, message } = load((call) => (modelOf(call) === PRO
    ? freeTierZero429()
    : geminiOk({ translations: [{ id: 1, text: 'سلام' }] })));
  await message({ ...BASE, geminiModel: PRO, texts: ['first'] });
  await message({ ...BASE, geminiApiKey: 'paid-key', geminiModel: PRO, texts: ['second'] });
  assert.strictEqual(calls.filter((c) => modelOf(c) === PRO).length, 2);
});

test('کلید رایگان روی Pro با گذر خاموش: یک درخواست، خطای روشن، بدون ادعای اتمام سهمیه', async () => {
  const { calls, message } = load(() => freeTierZero429());
  const res = await message({ ...BASE, geminiModel: PRO, geminiFallback: false, texts: ['hello'] });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.quotaExhausted, false);
  assert.strictEqual(calls.length, 1);
  assert.match(res.error, /کلید رایگان/);
  assert.match(res.error, /صورتحساب/);
});

test('انتخاب Flash هرگز به Pro گذر نمی‌کند (هزینهٔ ناخواسته ندارد)', async () => {
  const { calls, message } = load(() => quota429({ daily: true }));
  await message({ ...BASE, texts: ['hello'] });
  assert.ok(!calls.some((c) => modelOf(c) === PRO));
});

test('سقف روزانهٔ پروژهٔ پولی «سهمیهٔ رایگان» نامیده نمی‌شود', async () => {
  for (const geminiFallback of [false, true]) {
    const { message } = load(() => paidDaily429());
    const res = await message({ ...BASE, geminiFallback, texts: ['hello'] });
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.quotaExhausted, true);
    assert.match(res.error, /سقف روزانهٔ/, String(geminiFallback));
    assert.doesNotMatch(res.error, /رایگان/, String(geminiFallback));
  }
});

test('classifyGeminiQuota کلید رایگان و سقف صفر را تشخیص می‌دهد', async () => {
  const { sandbox } = load(() => geminiOk({}));
  const zero = sandbox.classifyGeminiQuota(await freeTierZero429().json());
  assert.strictEqual(zero.freeTier, true);
  assert.strictEqual(zero.zeroLimit, true);
  const freeMinute = sandbox.classifyGeminiQuota(await quota429({ retryDelay: '3s' }).json());
  assert.strictEqual(freeMinute.freeTier, true);
  assert.strictEqual(freeMinute.zeroLimit, false);
  const paid = sandbox.classifyGeminiQuota(await paidDaily429().json());
  assert.strictEqual(paid.freeTier, false);
  assert.strictEqual(paid.zeroLimit, false);
});

test('بررسی نوع کلید: پولی، رایگان، پولیِ به سقف خورده، و کلید نامعتبر', async () => {
  const cases = [
    [() => geminiOk({}), { ok: true, tier: 'paid' }],
    [() => freeTierZero429(), { ok: true, tier: 'free' }],
    [() => paidDaily429(), { ok: true, tier: 'paid', limited: true }]
  ];
  for (const [respond, expected] of cases) {
    const { calls, message } = load(respond);
    const res = await message({ type: 'GEMINI_KEY_CHECK', geminiApiKey: 'k' });
    for (const [field, value] of Object.entries(expected)) assert.strictEqual(res[field], value, field);
    assert.deepStrictEqual(calls.map(modelOf), ['gemini-4-argon'], 'بررسی با Argon که لایهٔ رایگان ندارد');
  }
  const bad = load(() => errorResponse(400, 'API key not valid', 'API_KEY_INVALID'));
  const res = await bad.message({ type: 'GEMINI_KEY_CHECK', geminiApiKey: 'k' });
  assert.strictEqual(res.ok, false);
  assert.match(res.error, /نامعتبر/);
  const empty = load(() => geminiOk({}));
  const none = await empty.message({ type: 'GEMINI_KEY_CHECK', geminiApiKey: ' ' });
  assert.strictEqual(none.ok, false);
  assert.strictEqual(empty.calls.length, 0);
});

test('بعد از وصل‌شدن صورتحساب، بررسی موفقِ کلید قفل Pro را برمی‌دارد', async () => {
  let paid = false;
  const { calls, message } = load((call) => (modelOf(call) === PRO && !paid
    ? freeTierZero429()
    : geminiOk({ translations: [{ id: 1, text: 'سلام' }] })));
  await message({ ...BASE, geminiModel: PRO, texts: ['first'] });
  paid = true;
  const check = await message({ type: 'GEMINI_KEY_CHECK', geminiApiKey: BASE.geminiApiKey });
  assert.strictEqual(check.tier, 'paid');
  const res = await message({ ...BASE, geminiModel: PRO, texts: ['second'] });
  assert.strictEqual(res.fallbackNotice, '');
  assert.strictEqual(modelOf(calls[calls.length - 1]), PRO);
});
// ------------------------------------------------- حالت خودکار و مدل‌های تازه

const AUTO = (() => { const { geminiModel, ...rest } = BASE; return rest; })();
const isList = (call) => /\/models\?pageSize=/.test(call.url);

/** سندباکس با chrome.storage.local، برای فهرست مدل‌هایی که از API می‌آید. */
function loadWithStore(respond, store = {}) {
  const calls = [];
  let listener = null;
  const sandbox = {
    console, setTimeout, clearTimeout, AbortController,
    fetch: (url, opts) => {
      const call = { url: String(url), body: opts && opts.body ? JSON.parse(opts.body) : null };
      calls.push(call);
      return Promise.resolve(respond(call, calls.length));
    },
    chrome: {
      runtime: { onMessage: { addListener(fn) { listener = fn; } } },
      storage: { local: {
        async get(key) { return { [key]: store[key] === undefined ? undefined : structuredClone(store[key]) }; },
        async set(data) { Object.assign(store, structuredClone(data)); }
      } }
    }
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'background.js' });
  const message = messageWithStoredKeys(sandbox, (msg, reply) => listener(msg, {}, reply));
  return { sandbox, calls, message, store };
}

function modelList(ids) {
  return {
    ok: true,
    status: 200,
    json: () => Promise.resolve({
      models: ids.map((id) => ({ name: 'models/' + id, supportedGenerationMethods: ['generateContent'] }))
    })
  };
}

const translateCalls = (calls) => calls.filter((c) => !isList(c)).map(modelOf);
const STATE = 'pfsGeminiModelsV1';
const freshState = (list, extra = {}) => ({ [STATE]: {
  at: Date.now(), baseline: 1000, list,
  seen: Object.fromEntries(list.map((id) => [id, 1000])), rejected: {}, ...extra
} });

test('خودکار: زنجیره از جدید به قدیم است و با اتمام سهمیه به مدل قبلی می‌رود', async () => {
  const { calls, message } = load((call) => (modelOf(call) === 'gemini-4-hydrogen'
    ? quota429({ daily: true })
    : geminiOk({ translations: [{ id: 1, text: 'سلام' }] })));
  const res = await message({ ...AUTO, texts: ['hello'] });
  assert.strictEqual(res.ok, true);
  assert.deepStrictEqual(calls.map(modelOf), ['gemini-4-hydrogen', 'gemini-3.8-flash']);
  assert.match(res.fallbackNotice, /gemini-4-hydrogen/);
  assert.match(res.fallbackNotice, /gemini-3\.8-flash/);
});

test('خودکار: اگر جدیدترین مدل درخواست را نپذیرد (۴۰۰)، ترجمه با مدل قبلی ادامه می‌یابد و آن مدل کنار می‌رود', async () => {
  const { calls, message } = load((call) => (modelOf(call) === 'gemini-4-hydrogen'
    ? errorResponse(400, 'Unknown field')
    : geminiOk({ translations: [{ id: 1, text: 'سلام' }] })));
  const first = await message({ ...AUTO, texts: ['first'] });
  assert.strictEqual(first.ok, true);
  assert.match(first.fallbackNotice, /gemini-4-hydrogen/);
  await message({ ...AUTO, texts: ['second'] });
  assert.deepStrictEqual(calls.map(modelOf), ['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.8-flash'],
    'مدلِ ردکننده نباید برای هر دسته دوباره امتحان شود');
});

test('انتخاب دستی: ۴۰۰ هنوز همان خطا را می‌دهد و مدل عوض نمی‌شود', async () => {
  const { calls, message } = load(() => errorResponse(400, 'Unknown field'));
  const res = await message({ ...BASE, geminiModel: 'gemini-4-hydrogen', texts: ['hello'] });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(calls.length, 1);
  assert.match(res.error, /۴۰۰/);
});

test('خودکار هرگز مدل‌های سنگین (Carbon، Argon، Pro) را امتحان نمی‌کند', async () => {
  const list = ['gemini-4-hydrogen', 'gemini-4-carbon', 'gemini-4-argon', 'gemini-5-carbon', 'gemini-5-pro'];
  const { calls, message } = loadWithStore(() => quota429({ daily: true }), freshState(list));
  await message({ ...AUTO, texts: ['hello'] });
  assert.deepStrictEqual(translateCalls(calls), ['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.6-flash']);
});

test('فهرست API: مدل‌های غیرمتنی، آزمایشی، نام مستعار و نسل قدیم کنار گذاشته می‌شوند', async () => {
  const { message, store } = loadWithStore(() => ({
    ok: true,
    status: 200,
    json: () => Promise.resolve({ models: [
      { name: 'models/gemini-4-hydrogen', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-4-helium', supportedGenerationMethods: ['generateContent', 'countTokens'] },
      { name: 'models/gemini-4-hydrogen-001', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-flash-latest', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-4-hydrogen-tts', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-5-neon-preview', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.5-flash-lite', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-embedding-2', supportedGenerationMethods: ['embedContent'] },
      { name: 'models/gemma-4-27b', supportedGenerationMethods: ['generateContent'] }
    ] })
  }));
  const res = await message({ type: 'GEMINI_MODELS', geminiApiKey: 'k', force: true });
  assert.strictEqual(res.ok, true);
  assert.deepStrictEqual([...res.available], ['gemini-4-hydrogen', 'gemini-4-helium']);
  assert.deepStrictEqual([...res.others], ['gemini-4-helium']);
  assert.strictEqual(res.auto, 'gemini-4-hydrogen', 'مدلی که در نخستین فهرست بوده «تازه‌تر» حساب نمی‌شود');
  assert.deepStrictEqual(store[STATE].list, ['gemini-4-hydrogen', 'gemini-4-helium']);
});

test('مدلی با شمارهٔ نسل بالاتر خودکار پیش از مدل‌های شناخته‌شده امتحان می‌شود', async () => {
  const { calls, message } = loadWithStore(
    () => geminiOk({ translations: [{ id: 1, text: 'سلام' }] }),
    freshState(['gemini-4-hydrogen', 'gemini-4.5-hydrogen', 'gemini-5-helium'])
  );
  const res = await message({ ...AUTO, texts: ['hello'] });
  assert.strictEqual(res.ok, true);
  assert.deepStrictEqual(translateCalls(calls), ['gemini-5-helium']);
  assert.strictEqual(res.fallbackNotice, '');
});

test('مدلی که بعد از نخستین فهرست پیدا شده «تازه» است؛ با کلیدِ خاموش فقط جانشینِ خط همه‌منظوره پذیرفته می‌شود', async () => {
  const state = () => freshState(['gemini-4-hydrogen', 'gemini-4-helium', 'gemini-4-neon', 'gemini-4.2-flash'], {
    seen: { 'gemini-4-hydrogen': 1000, 'gemini-4-helium': 1000, 'gemini-4-neon': 5000, 'gemini-4.2-flash': 4000 }
  });
  const on = loadWithStore(() => quota429({ daily: true }), state());
  await on.message({ ...AUTO, texts: ['hello'] });
  assert.deepStrictEqual(translateCalls(on.calls), [
    'gemini-4.2-flash', 'gemini-4-neon', 'gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.6-flash'
  ], 'helium در نخستین فهرست بود و تازه حساب نمی‌شود');

  const off = loadWithStore(() => quota429({ daily: true }), state());
  await off.message({ ...AUTO, geminiAutoNew: false, texts: ['hello'] });
  assert.deepStrictEqual(translateCalls(off.calls), [
    'gemini-4.2-flash', 'gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.6-flash'
  ]);
});

test('مدل تازه‌ای که جواب ندهد ترجمه را متوقف نمی‌کند و تا چند ساعت کنار می‌رود', async () => {
  for (const failure of [() => errorResponse(400, 'schema not supported'), () => freeTierZero429(),
    () => errorResponse(404, 'not found')]) {
    const { calls, message, store } = loadWithStore((call) => (modelOf(call) === 'gemini-5-helium'
      ? failure()
      : geminiOk({ translations: [{ id: 1, text: 'سلام' }] })), freshState(['gemini-5-helium']));
    const first = await message({ ...AUTO, texts: ['first'] });
    assert.strictEqual(first.ok, true);
    assert.match(first.fallbackNotice, /gemini-5-helium/);
    await message({ ...AUTO, texts: ['second'] });
    assert.deepStrictEqual(translateCalls(calls), ['gemini-5-helium', 'gemini-4-hydrogen', 'gemini-4-hydrogen']);
    assert.ok(store[STATE].rejected['gemini-5-helium'].until > Date.now());
    const view = await message({ type: 'GEMINI_MODELS', geminiApiKey: 'test-key' });
    assert.strictEqual(view.auto, 'gemini-4-hydrogen');
    assert.strictEqual(view.skipped[0].id, 'gemini-5-helium');
  }
});

test('فهرست کهنه در پس‌زمینه تازه می‌شود و دستهٔ بعدی مدل تازه را به کار می‌برد', async () => {
  const { calls, message, sandbox } = loadWithStore((call) => (isList(call)
    ? modelList(['gemini-4-hydrogen', 'gemini-5-hydrogen'])
    : geminiOk({ translations: [{ id: 1, text: 'سلام' }] })));
  await message({ ...AUTO, texts: ['first'] });
  await sandbox.refreshGeminiModels('test-key');
  await message({ ...AUTO, texts: ['second'] });
  assert.strictEqual(calls.filter(isList).length, 1, 'فهرستِ تازه دوباره گرفته نمی‌شود');
  assert.deepStrictEqual(translateCalls(calls), ['gemini-4-hydrogen', 'gemini-5-hydrogen']);
});

test('خطای گرفتن فهرست، ترجمه و فهرست مدل‌های شناخته‌شده را خراب نمی‌کند', async () => {
  const { message } = loadWithStore((call) => (isList(call)
    ? errorResponse(500, 'boom')
    : geminiOk({ translations: [{ id: 1, text: 'سلام' }] })));
  const view = await message({ type: 'GEMINI_MODELS', geminiApiKey: 'k', force: true });
  assert.strictEqual(view.ok, false);
  assert.match(view.error, /۵۰۰|500/);
  assert.strictEqual(view.auto, 'gemini-4-hydrogen');
  const res = await message({ ...AUTO, texts: ['hello'] });
  assert.strictEqual(res.ok, true);
  const noKey = await message({ type: 'GEMINI_MODELS', geminiApiKey: '' });
  assert.strictEqual(noKey.ok, false);
  assert.strictEqual(noKey.auto, 'gemini-4-hydrogen');
});

test('شمارهٔ نسل عددی مقایسه می‌شود، نه متنی', () => {
  const { sandbox } = load(() => geminiOk({}));
  assert.ok(sandbox.geminiGeneration('gemini-3.10-flash') > sandbox.geminiGeneration('gemini-3.8-flash'));
  assert.ok(sandbox.geminiGeneration('gemini-4-hydrogen') > sandbox.geminiGeneration('gemini-3.10-flash'));
  assert.strictEqual(sandbox.geminiGeneration('gemini-flash-latest'), 0);
  assert.strictEqual(sandbox.geminiModelChoice('gemini-5-helium'), 'gemini-5-helium');
  assert.strictEqual(sandbox.geminiModelChoice('gemini-3.7-flash'), 'auto');
  assert.strictEqual(sandbox.geminiModelChoice('gpt-9'), 'auto');
});
