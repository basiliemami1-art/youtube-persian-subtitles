/**
 * تست‌های لایهٔ «تلاش مجدد هنگام محدودیت نرخ» (۴۲۹).
 *
 * چرا این لایه هست؟ از وقتی دسته‌های ترجمه موازی می‌روند، فشار لحظه‌ای روی
 * سرویس بیشتر است و ۴۲۹ محتمل‌تر. بدون تلاش مجدد، یک ۴۲۹ گذرا کل ترجمهٔ
 * ویدیو را می‌انداخت.
 *
 * نکتهٔ مهمی که اینجا قفل می‌شود: تلاش مجدد فقط برای ۴۲۹ است. برای کلید
 * نامعتبر یا مدل ناموجود، تکرار درخواست فقط وقت و سهمیه تلف می‌کند.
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

function load(respond) {
  const calls = [];
  const fetchImpl = (url, opts) => {
    calls.push({ url: String(url) });
    return Promise.resolve(respond(calls.length));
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

const ok = (payload) => ({
  ok: true,
  status: 200,
  json: () => Promise.resolve({
    choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(payload) } }]
  })
});

const err = (status, message) => ({
  ok: false,
  status,
  json: () => Promise.resolve({ error: { message, type: 'api_error' } })
});

const MSG = {
  engine: 'aihubmix',
  aihubmixApiKey: 'sk-test-key',
  aihubmixModel: 'claude-opus-5',
  sourceLang: 'en',
  targetLang: 'fa'
};

test('۴۲۹ گذرا با تلاش دوباره جبران می‌شود', async () => {
  const { sandbox, calls } = load((n) => (
    n === 1 ? err(429, 'rate limited') : ok({ translations: ['سلام'] })
  ));

  const out = await sandbox.handleTranslateBatch({ ...MSG, texts: ['hello'] });

  assert.strictEqual(calls.length, 2, 'باید دقیقاً یک بار دوباره تلاش کند');
  assert.deepStrictEqual([...out], ['سلام']);
});

test('۴۲۹ پیاپی بعد از سقفِ تلاش‌ها تسلیم می‌شود، نه بی‌نهایت', async () => {
  const { sandbox, calls } = load(() => err(429, 'rate limited'));

  await assert.rejects(
    sandbox.handleTranslateBatch({ ...MSG, texts: ['hello'] }),
    /محدودیت نرخ AiHubMix/
  );
  // تلاش اول + دو تلاش مجدد (RATE_LIMIT_RETRIES = 2)
  assert.strictEqual(calls.length, 3);
});

test('کلید نامعتبر (۴۰۱) دوباره تلاش نمی‌شود', async () => {
  const { sandbox, calls } = load(() => err(401, 'invalid key'));

  await assert.rejects(
    sandbox.handleTranslateBatch({ ...MSG, texts: ['hello'] }),
    /کلید AiHubMix نامعتبر است/
  );
  assert.strictEqual(calls.length, 1, 'تکرارِ کلید غلط فقط وقت تلف کردن است');
});

test('اعتبار ناکافی (۴۰۲) دوباره تلاش نمی‌شود', async () => {
  const { sandbox, calls } = load(() => err(402, 'no credit'));

  await assert.rejects(
    sandbox.handleTranslateBatch({ ...MSG, texts: ['hello'] }),
    /اعتبار حساب AiHubMix کافی نیست/
  );
  assert.strictEqual(calls.length, 1);
});

test('ساخت واژه‌نامه هم از تلاش مجدد بهره می‌برد', async () => {
  const { sandbox, calls } = load((n) => (
    n === 1
      ? err(429, 'rate limited')
      : ok({ topic: 'cooking', register: 'casual', glossary: [] })
  ));

  const out = await sandbox.handleBuildGlossary({ ...MSG, sample: 'boil water' });

  assert.strictEqual(calls.length, 2);
  assert.strictEqual(out.topic, 'cooking');
});

test('۴۲۹ موتورهای دیگر هم علامت‌گذاری شده است (نمونه: DeepSeek)', async () => {
  const { sandbox, calls } = load((n) => (
    n === 1 ? err(429, 'rate limited') : ok({ translations: ['سلام'] })
  ));

  const out = await sandbox.handleTranslateBatch({
    texts: ['hello'],
    sourceLang: 'en',
    targetLang: 'fa',
    engine: 'deepseek',
    deepseekApiKey: 'sk-test-key',
    deepseekModel: 'deepseek-v4-flash'
  });

  assert.strictEqual(calls.length, 2);
  assert.deepStrictEqual([...out], ['سلام']);
});
