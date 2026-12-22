/**
 * تست‌های موتور Routeway (مدل‌های رایگان روی api.routeway.ai).
 *
 * هیچ درخواست شبکه‌ای واقعی زده نمی‌شود.
 *
 * چرا این تست‌ها؟ مدل‌های رایگان فقط ۵ درخواست در دقیقه و ۲۰۰ در روز دارند،
 * پس ادعای اصلی این مسیر «هدر ندادن درخواست» است و باید قفل شود:
 *   • فاصلهٔ یکنواخت بین درخواست‌ها، حتی وقتی همزمان صدا زده شوند
 *   • نفرستادن response_format (ردشدنش یعنی درخواست دوم)
 *   • سقف روزانه دوباره تلاش نمی‌شود و درخواست بعدی اصلاً فرستاده نمی‌شود
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');

function load(respond) {
  const calls = [];
  let listener = null;
  const sandbox = {
    console, setTimeout, clearTimeout, AbortController,
    fetch: (url, opts) => {
      const options = opts || {};
      const call = {
        url: String(url),
        at: Date.now(),
        headers: options.headers,
        body: options.body ? JSON.parse(options.body) : null
      };
      calls.push(call);
      return Promise.resolve(respond(call, calls.length));
    },
    chrome: { runtime: { onMessage: { addListener(fn) { listener = fn; } } } }
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'background.js' });
  // فاصلهٔ واقعی ۱۲٫۵ ثانیه است؛ برای تست کوتاهش می‌کنیم
  sandbox.routewayPace().intervalMs = 60;
  // کلید فقط از storage خوانده می‌شود، نه از پیام
  sandbox.getApiKeys = async () => ({ routewayApiKey: BASE.routewayApiKey });
  const message = (msg) => new Promise((resolve) => listener(msg, {}, resolve));
  return { sandbox, calls, message };
}

function headers(map) {
  const lower = Object.fromEntries(Object.entries(map).map(([k, v]) => [k.toLowerCase(), v]));
  return { get: (name) => (name.toLowerCase() in lower ? lower[name.toLowerCase()] : null) };
}

function ok(payload) {
  return {
    ok: true,
    status: 200,
    headers: headers({}),
    json: () => Promise.resolve({
      choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(payload) } }]
    })
  };
}

function okText(content) {
  return {
    ok: true,
    status: 200,
    headers: headers({}),
    json: () => Promise.resolve({ choices: [{ finish_reason: 'stop', message: { content } }] })
  };
}

function limited(message, hdrs) {
  const body = JSON.stringify({
    error: { message, type: 'rate_limit_error', code: 'rate_limit_exceeded', status_code: 429 }
  });
  return {
    ok: false,
    status: 429,
    headers: headers(hdrs || {}),
    clone: () => ({ text: () => Promise.resolve(body) }),
    json: () => Promise.resolve(JSON.parse(body))
  };
}

const BASE = {
  type: 'TRANSLATE_BATCH',
  engine: 'routeway',
  routewayApiKey: 'sk-test-key',
  routewayModel: 'deepseek-v4-flash:free',
  sourceLang: 'en',
  targetLang: 'fa'
};

// ------------------------------------------------------------ درخواست

test('درخواست به api.routeway.ai با کلید Bearer و مدل رایگان پیش‌فرض می‌رود', async () => {
  const { sandbox, calls } = load(() => ok({ translations: [{ id: 1, text: 'سلام' }] }));

  const msg = { ...BASE, texts: ['hello'] };
  delete msg.routewayModel;
  const out = await sandbox.handleTranslateBatch(msg);

  assert.deepStrictEqual([...out], ['سلام']);
  assert.strictEqual(calls[0].url, 'https://api.routeway.ai/v1/chat/completions');
  assert.strictEqual(calls[0].headers.authorization, 'Bearer sk-test-key');
  assert.strictEqual(calls[0].body.model, 'deepseek-v4-flash:free');
});

test('response_format فرستاده نمی‌شود و سقف توکن با نام max_completion_tokens می‌رود', async () => {
  const { sandbox, calls } = load(() => ok({ translations: [{ id: 1, text: 'سلام' }] }));

  await sandbox.handleTranslateBatch({ ...BASE, texts: ['hello'] });

  assert.strictEqual(calls[0].body.response_format, undefined);
  assert.strictEqual(calls[0].body.max_tokens, undefined);
  assert.strictEqual(calls[0].body.max_completion_tokens, 8000);
});

test('۴۰۰ دوباره فرستاده نمی‌شود (در سهمیهٔ تنگ هر درخواست مهم است)', async () => {
  const { sandbox, calls } = load(() => ({
    ok: false,
    status: 400,
    headers: headers({}),
    json: () => Promise.resolve({ error: { message: 'bad param', code: 400 } })
  }));

  await assert.rejects(sandbox.handleTranslateBatch({ ...BASE, texts: ['hello'] }), /Routeway/);
  assert.strictEqual(calls.length, 1);
});

test('کلید خالی پیش از هر درخواست شبکه‌ای خطا می‌دهد', async () => {
  const { sandbox, calls } = load(() => ok({}));

  await assert.rejects(
    sandbox.handleTranslateBatch({ ...BASE, texts: ['hello'], routewayApiKey: '' }),
    /کلید Routeway وارد نشده است/
  );
  assert.strictEqual(calls.length, 0);
});

// ------------------------------------------------------------ زمان‌بندی

test('درخواست‌های همزمان با فاصلهٔ یکنواخت و به ترتیب فرستاده می‌شوند', async () => {
  const { sandbox, calls } = load(() => ok({ translations: [{ id: 1, text: 'ترجمه' }] }));

  const startedAt = Date.now();
  await Promise.all([
    sandbox.handleTranslateBatch({ ...BASE, texts: ['one'] }),
    sandbox.handleTranslateBatch({ ...BASE, texts: ['two'] }),
    sandbox.handleTranslateBatch({ ...BASE, texts: ['three'] })
  ]);

  assert.strictEqual(calls.length, 3);
  // نوبت‌ها از شروع حساب می‌شوند، نه از درخواست قبلی: روی رایانهٔ شلوغ یک تایمر
  // دیر می‌رسد و فاصله‌اش تا بعدی کوتاه می‌شود، ولی هیچ درخواستی نباید زود برود.
  for (let i = 1; i < calls.length; i++) {
    const elapsed = calls[i].at - startedAt;
    assert.ok(elapsed >= i * 60 - 5, 'درخواست ' + i + ' زود رفت: ' + elapsed + 'ms');
  }
});

test('مدل پولی (بدون :free) زمان‌بندی و قفل روزانه نمی‌گیرد', async () => {
  const { sandbox, calls } = load(() => ok({ translations: [{ id: 1, text: 'ترجمه' }] }));
  sandbox.routewayPace().intervalMs = 5000;

  await Promise.all([
    sandbox.handleTranslateBatch({ ...BASE, routewayModel: 'claude-fable-5-1', texts: ['one'] }),
    sandbox.handleTranslateBatch({ ...BASE, routewayModel: 'claude-fable-5-1', texts: ['two'] })
  ]);

  assert.strictEqual(calls.length, 2);
  assert.ok(calls[1].at - calls[0].at < 1000, 'مدل پولی نباید منتظر نوبت بماند');
});

// ------------------------------------------------------------ سهمیه

test('سقف دقیقه‌ای: به‌اندازهٔ Retry-After صبر و یک بار دوباره تلاش می‌شود', async () => {
  const { sandbox, calls } = load((call, n) => (n === 1
    ? limited('API key per-minute rate limit exceeded (5 RPM).',
      { 'Retry-After': '0.2', 'X-RateLimit-Remaining-Day': '150' })
    : ok({ translations: [{ id: 1, text: 'سلام' }] })));

  const out = await sandbox.handleTranslateBatch({ ...BASE, texts: ['hello'] });

  assert.deepStrictEqual([...out], ['سلام']);
  assert.strictEqual(calls.length, 2);
  assert.ok(calls[1].at - calls[0].at >= 180, 'باید دست‌کم به‌اندازهٔ Retry-After صبر کند');
});

test('سقف روزانه: دوباره تلاش نمی‌شود و درخواست بعدی اصلاً فرستاده نمی‌شود', async () => {
  const { calls, message } = load(() => limited('Daily request limit reached', {
    'X-RateLimit-Remaining-Day': '0', 'X-RateLimit-Reset-Day': '7200'
  }));

  const first = await message({ ...BASE, texts: ['one'] });
  assert.strictEqual(first.ok, false);
  assert.strictEqual(first.quotaExhausted, true, 'content باید بتواند صف را متوقف کند');
  assert.match(first.error, /سهمیهٔ روزانه/);
  assert.match(first.error, /۲ ساعت|2 ساعت/);
  assert.strictEqual(calls.length, 1);

  const second = await message({ ...BASE, texts: ['two'] });
  assert.strictEqual(second.quotaExhausted, true);
  assert.strictEqual(calls.length, 1, 'بعد از پرشدن سقف روزانه نباید درخواستی برود');
});

test('بدون سرآیند هم پیامِ «per-day» سقف روزانه تشخیص داده می‌شود', async () => {
  const { calls, message } = load(() => limited('API key per-day rate limit exceeded (200 RPD).'));

  const res = await message({ ...BASE, texts: ['one'] });

  assert.strictEqual(res.quotaExhausted, true);
  assert.strictEqual(calls.length, 1);
});

test('زمان آزادشدن از هر سه قالب رایج سرآیند خوانده می‌شود', () => {
  const { sandbox } = load(() => ok({}));
  const now = Date.UTC(2026, 8, 17, 12, 0, 0);
  assert.strictEqual(sandbox.parseRateLimitReset('3600', now), now + 3600000);
  assert.strictEqual(sandbox.parseRateLimitReset('1789000000', now), 1789000000000);
  assert.strictEqual(sandbox.parseRateLimitReset('1789000000000', now), 1789000000000);
  assert.strictEqual(sandbox.parseRateLimitReset('2026-09-18T00:00:00Z', now), Date.UTC(2026, 8, 18));
  assert.strictEqual(sandbox.parseRateLimitReset('', now), null);
  assert.strictEqual(sandbox.parseRateLimitReset('garbage', now), null);
});

// ------------------------------------------------------------ پاسخ

test('بلوک <think> مدل استدلالی پیش از پارس حذف می‌شود', async () => {
  const { sandbox } = load(() => okText(
    '<think>کاربر {JSON} می‌خواهد، پس {"translations": []} نمی‌دهم</think>\n' +
    '{"translations":[{"id":1,"text":"سلام"}]}'
  ));

  const out = await sandbox.handleTranslateBatch({ ...BASE, texts: ['hello'] });

  assert.deepStrictEqual([...out], ['سلام']);
});

test('فهرست مدل‌ها فقط مدل‌های رایگان را برمی‌گرداند', async () => {
  const { sandbox, calls } = load(() => ({
    ok: true,
    status: 200,
    headers: headers({}),
    json: () => Promise.resolve({
      data: [
        { id: 'claude-fable-5-1' },
        { id: 'minimax-m2.7:free' },
        { id: 'deepseek-v4-flash:free' },
        { id: 'gpt-5.6-luna' }
      ]
    })
  }));

  const out = await sandbox.fetchRoutewayModels('sk-test-key');

  assert.strictEqual(calls[0].url, 'https://api.routeway.ai/v1/models');
  assert.deepStrictEqual([...out.models], ['deepseek-v4-flash:free', 'minimax-m2.7:free']);
});

test('واژه‌نامه هم با Routeway ساخته می‌شود', async () => {
  const { sandbox, calls } = load(() => ok({
    topic: 'cooking show', register: 'casual', glossary: [{ term: 'simmer', fa: 'آرام جوشاندن' }]
  }));

  const out = await sandbox.handleBuildGlossary({ ...BASE, sample: 'let it simmer' });

  assert.strictEqual(calls[0].url, 'https://api.routeway.ai/v1/chat/completions');
  assert.strictEqual(out.topic, 'cooking show');
});
