/**
 * تست‌های موتور B.AI (درگاه سازگار OpenAI روی api.b.ai).
 *
 * هیچ درخواست شبکه‌ای واقعی زده نمی‌شود.
 *
 * چرا این تست‌ها؟ دو نکتهٔ این سرویس منبعِ آمادهٔ اشتباه‌اند:
 *   ۱. دامنهٔ سایت (chat.b.ai) با دامنهٔ API (api.b.ai) فرق دارد و
 *      chat.b.ai/v1/chat/completions پاسخ ۴۰۴ می‌دهد.
 *   ۲. فهرست مدل‌ها از پیش معلوم نیست، پس «مدل انتخاب‌نشده» باید پیام روشن
 *      بدهد نه خطای مبهم سرویس.
 * هر دو اینجا قفل می‌شوند.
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
    const options = opts || {};
    const call = {
      url: String(url),
      headers: options.headers,
      body: options.body ? JSON.parse(options.body) : null
    };
    calls.push(call);
    return Promise.resolve(respond(call, calls.length));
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

function okResponse(payload) {
  return {
    ok: true,
    status: 200,
    json: () => Promise.resolve({
      choices: [{
        finish_reason: 'stop',
        message: { content: JSON.stringify(payload) }
      }]
    })
  };
}

function errResponse(status, message) {
  return {
    ok: false,
    status,
    json: () => Promise.resolve({ error: { message, type: 'api_error' } })
  };
}

const BASE_MSG = {
  engine: 'bai',
  baiApiKey: 'sk-test-key',
  baiModel: 'gpt-4o-mini',
  sourceLang: 'en',
  targetLang: 'fa'
};

// ------------------------------------------------------------------ آدرس

test('درخواست به api.b.ai می‌رود، نه به chat.b.ai', async () => {
  const { sandbox, calls } = load(() => okResponse({ translations: ['سلام'] }));

  await sandbox.handleTranslateBatch({ ...BASE_MSG, texts: ['hello'] });

  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].url, 'https://api.b.ai/v1/chat/completions');
  assert.ok(
    !calls[0].url.includes('chat.b.ai'),
    'chat.b.ai دامنهٔ رابط وب است و برای API پاسخ ۴۰۴ می‌دهد'
  );
});

// ------------------------------------------------------------------ درخواست

test('کلید با هدر Authorization: Bearer فرستاده می‌شود', async () => {
  const { sandbox, calls } = load(() => okResponse({ translations: ['سلام'] }));

  await sandbox.handleTranslateBatch({ ...BASE_MSG, texts: ['hello'] });

  assert.strictEqual(calls[0].headers.authorization, 'Bearer sk-test-key');
  assert.strictEqual(calls[0].headers['content-type'], 'application/json');
});

test('مدلِ انتخابی کاربر عیناً در بدنه می‌آید', async () => {
  const { sandbox, calls } = load(() => okResponse({ translations: ['سلام'] }));

  await sandbox.handleTranslateBatch({
    ...BASE_MSG, texts: ['hello'], baiModel: 'claude-sonnet-5'
  });

  assert.strictEqual(calls[0].body.model, 'claude-sonnet-5');
});

test('پیام system و user هر دو فرستاده می‌شوند', async () => {
  const { sandbox, calls } = load(() => okResponse({ translations: ['سلام'] }));

  await sandbox.handleTranslateBatch({ ...BASE_MSG, texts: ['hello'] });

  assert.deepStrictEqual(
    calls[0].body.messages.map((m) => m.role), ['system', 'user']
  );
  assert.match(calls[0].body.messages[1].content, /hello/);
});

// ------------------------------------------------------- ورودی‌های ناقص

test('کلید خالی پیش از هر درخواست شبکه‌ای خطا می‌دهد', async () => {
  const { sandbox, calls } = load(() => okResponse({ translations: ['سلام'] }));

  await assert.rejects(
    sandbox.handleTranslateBatch({ ...BASE_MSG, texts: ['hello'], baiApiKey: '' }),
    /کلید B.AI وارد نشده است/
  );
  assert.strictEqual(calls.length, 0);
});

test('مدل انتخاب‌نشده پیام راهنما می‌دهد، نه خطای مبهم سرویس', async () => {
  const { sandbox, calls } = load(() => okResponse({ translations: ['سلام'] }));

  await assert.rejects(
    sandbox.handleTranslateBatch({ ...BASE_MSG, texts: ['hello'], baiModel: '' }),
    /مدل B.AI انتخاب نشده است/
  );
  assert.strictEqual(calls.length, 0, 'بدون مدل نباید درخواستی زده شود');
});

test('مدلِ فقط-فاصله هم «انتخاب‌نشده» حساب می‌شود', async () => {
  const { sandbox, calls } = load(() => okResponse({ translations: ['سلام'] }));

  await assert.rejects(
    sandbox.handleTranslateBatch({ ...BASE_MSG, texts: ['hello'], baiModel: '   ' }),
    /مدل B.AI انتخاب نشده است/
  );
  assert.strictEqual(calls.length, 0);
});

// ------------------------------------------------------- بازگشت از حالت json

test('اگر مدل response_format را نپذیرد، بدون آن دوباره تلاش می‌شود', async () => {
  const { sandbox, calls } = load((call, n) => {
    if (n === 1) return errResponse(400, 'response_format not supported');
    return okResponse({ translations: ['سلام'] });
  });

  const out = await sandbox.handleTranslateBatch({ ...BASE_MSG, texts: ['hello'] });

  assert.strictEqual(calls.length, 2);
  assert.deepStrictEqual(calls[0].body.response_format, { type: 'json_object' });
  assert.strictEqual(calls[1].body.response_format, undefined);
  assert.deepStrictEqual([...out], ['سلام']);
});

// ------------------------------------------------------------------ خطاها

test('۴۰۱ به پیام فارسیِ «کلید نامعتبر» تبدیل می‌شود', async () => {
  const { sandbox } = load(() => errResponse(401, 'Invalid token'));

  await assert.rejects(
    sandbox.handleTranslateBatch({ ...BASE_MSG, texts: ['hello'] }),
    /کلید B.AI نامعتبر است/
  );
});

test('۴۲۹ به پیام فارسیِ محدودیت نرخ تبدیل می‌شود', async () => {
  const { sandbox } = load(() => errResponse(429, 'rate limited'));

  await assert.rejects(
    sandbox.handleTranslateBatch({ ...BASE_MSG, texts: ['hello'] }),
    /محدودیت نرخ B.AI/
  );
});

test('خطای ارائه‌دهنده داخل پاسخ ۲۰۰ هم گرفته می‌شود', async () => {
  const { sandbox } = load(() => ({
    ok: true,
    status: 200,
    json: () => Promise.resolve({ error: { message: 'upstream down' } })
  }));

  await assert.rejects(
    sandbox.handleTranslateBatch({ ...BASE_MSG, texts: ['hello'] }),
    /B\.AI: upstream down/
  );
});

test('پاسخ خالی با ذکر finish_reason گزارش می‌شود', async () => {
  const { sandbox } = load(() => ({
    ok: true,
    status: 200,
    json: () => Promise.resolve({
      choices: [{ finish_reason: 'length', message: { content: '' } }]
    })
  }));

  await assert.rejects(
    sandbox.handleTranslateBatch({ ...BASE_MSG, texts: ['hello'] }),
    /پاسخ خالی از B\.AI \(length\)/
  );
});

// --------------------------------------------------- دریافت فهرست مدل‌ها

function modelsResponse(payload) {
  return { ok: true, status: 200, json: () => Promise.resolve(payload) };
}

test('فهرست مدل‌ها از /v1/models روی api.b.ai خوانده می‌شود', async () => {
  const { sandbox, calls } = load(() => modelsResponse({
    object: 'list',
    data: [{ id: 'gpt-4o-mini' }, { id: 'claude-sonnet-5' }]
  }));

  const out = await sandbox.fetchBaiModels('sk-test-key');

  assert.strictEqual(calls[0].url, 'https://api.b.ai/v1/models');
  assert.strictEqual(calls[0].headers.authorization, 'Bearer sk-test-key');
  // مرتب‌شده برمی‌گردد تا فهرست پاپ‌آپ قابل مرور باشد
  assert.deepStrictEqual([...out.models], ['claude-sonnet-5', 'gpt-4o-mini']);
});

test('آرایهٔ مستقیم (بدون کلید data) هم پذیرفته می‌شود', async () => {
  const { sandbox } = load(() => modelsResponse([{ id: 'b-model' }]));

  const out = await sandbox.fetchBaiModels('sk-test-key');
  assert.deepStrictEqual([...out.models], ['b-model']);
});

test('ورودی‌های بی‌شناسه از فهرست حذف می‌شوند', async () => {
  const { sandbox } = load(() => modelsResponse({
    data: [{ id: 'ok-model' }, { name: 'no-id' }, null, { id: '' }]
  }));

  const out = await sandbox.fetchBaiModels('sk-test-key');
  assert.deepStrictEqual([...out.models], ['ok-model']);
});

test('کلید خالی بدون درخواست شبکه‌ای رد می‌شود', async () => {
  const { sandbox, calls } = load(() => modelsResponse({ data: [] }));

  await assert.rejects(sandbox.fetchBaiModels(''), /اول کلید B.AI را وارد کنید/);
  assert.strictEqual(calls.length, 0);
});

test('۴۰۱ هنگام گرفتن فهرست، پیام فارسی می‌دهد', async () => {
  const { sandbox } = load(() => errResponse(401, 'Invalid token'));

  await assert.rejects(
    sandbox.fetchBaiModels('sk-bad'), /کلید B.AI نامعتبر است/
  );
});

test('پاسخ با ساختار غیرمنتظره به خطای روشن تبدیل می‌شود', async () => {
  const { sandbox } = load(() => modelsResponse({ unexpected: true }));

  await assert.rejects(
    sandbox.fetchBaiModels('sk-test-key'), /پاسخ نامعتبر از B.AI/
  );
});

// ------------------------------------------- مسیرهای دیگری که موتور را می‌بینند

test('واژه‌نامه هم با B.AI ساخته می‌شود', async () => {
  const { sandbox, calls } = load(() => okResponse({
    topic: 'cooking show',
    register: 'casual',
    glossary: [{ term: 'simmer', fa: 'آرام جوشاندن' }]
  }));

  const out = await sandbox.handleBuildGlossary({
    ...BASE_MSG, sample: 'let it simmer'
  });

  assert.strictEqual(calls[0].url, 'https://api.b.ai/v1/chat/completions');
  assert.strictEqual(out.topic, 'cooking show');
  assert.deepStrictEqual(
    [...out.glossary].map((g) => ({ term: g.term, fa: g.fa })),
    [{ term: 'simmer', fa: 'آرام جوشاندن' }]
  );
});

test('در حالت ترکیبی، B.AI می‌تواند موتور بازبین باشد', async () => {
  const { sandbox, calls } = load((call) => {
    if (call.url.includes('/translate')) {
      return {
        ok: true,
        status: 200,
        json: () => Promise.resolve({
          translations: [{ text: 'زیر کاپوت', confidence: -0.4 }]
        })
      };
    }
    return okResponse({ translations: [{ id: 1, text: 'پشت صحنه' }] });
  });

  const out = await sandbox.handleTranslateBatch({
    texts: ['under the hood'],
    sourceLang: 'en',
    targetLang: 'fa',
    engine: 'hybrid',
    repairEngine: 'bai',
    baiApiKey: 'sk-test-key',
    baiModel: 'gpt-4o-mini',
    localUrl: 'http://127.0.0.1:8765'
  });

  const llmCall = calls.find((c) => c.url.includes('api.b.ai'));
  assert.ok(llmCall, 'بازبینی باید به B.AI رفته باشد');
  assert.strictEqual(llmCall.body.model, 'gpt-4o-mini');
  assert.deepStrictEqual([...out], ['پشت صحنه']);
});
