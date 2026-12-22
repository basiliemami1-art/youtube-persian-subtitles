/**
 * تست‌های موتور CodeCraft API (درگاه سازگار OpenAI روی codecraftapi.com).
 *
 * هیچ درخواست شبکه‌ای واقعی زده نمی‌شود.
 *
 * چرا این تست‌ها؟ این سرویس دو درسِ گران داد:
 *
 *   ۱. صفحاتِ HTMLاش پشت لایهٔ ضدربات‌اند، ولی مسیر API کاملاً باز است و
 *      JSON تمیز می‌دهد. پس نباید هر پاسخِ HTML را به ضدربات نسبت داد.
 *   ۲. بک‌اندش یک اپ PHP روی هاست اشتراکی است و گاهی HTTP 502 می‌دهد —
 *      خطای گذرای دروازه، نه اشکالِ کلید یا نام مدل.
 *
 * پس تفکیکِ این دو، و تلاش دوبارهٔ خودکار برای حالت گذرا، همین‌جا قفل می‌شود.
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
    calls.push({
      url: String(url),
      headers: options.headers,
      body: options.body ? JSON.parse(options.body) : null
    });
    return Promise.resolve(respond(calls[calls.length - 1], calls.length));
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

/** پاسخی که به‌جای JSON، صفحهٔ HTML لایهٔ ضدربات است. */
function htmlChallenge(status) {
  const page = '<!DOCTYPE html><html lang="en-US"><head><title>Just a moment...'
    + '</title></head><body>Performing security verification</body></html>';
  return {
    ok: false,
    status,
    clone: () => ({ text: () => Promise.resolve(page) }),
    json: () => Promise.reject(new SyntaxError('not json')),
    text: () => Promise.resolve(page)
  };
}

/** صفحهٔ HTML ساده، بدون هیچ نشانه‌ای از چالش ضدربات. */
function htmlPlain(status) {
  const page = '<!DOCTYPE html><html><head><title>502 Bad Gateway</title></head>'
    + '<body><h1>Bad gateway</h1></body></html>';
  return {
    ok: false,
    status,
    clone: () => ({ text: () => Promise.resolve(page) }),
    json: () => Promise.reject(new SyntaxError('not json')),
    text: () => Promise.resolve(page)
  };
}

const BASE_MSG = {
  engine: 'codecraft',
  codecraftApiKey: 'cc_test_key',
  codecraftModel: 'claude-opus-4.8',
  sourceLang: 'en',
  targetLang: 'fa'
};

// ------------------------------------------------------------------ آدرس

test('درخواست به codecraftapi.com/v1/chat/completions می‌رود', async () => {
  const { sandbox, calls } = load(() => okResponse({ translations: ['سلام'] }));

  await sandbox.handleTranslateBatch({ ...BASE_MSG, texts: ['hello'] });

  assert.strictEqual(calls.length, 1);
  assert.strictEqual(
    calls[0].url, 'https://codecraftapi.com/v1/chat/completions'
  );
});

// ------------------------------------------------------------------ درخواست

test('کلید با هدر Authorization: Bearer فرستاده می‌شود', async () => {
  const { sandbox, calls } = load(() => okResponse({ translations: ['سلام'] }));

  await sandbox.handleTranslateBatch({ ...BASE_MSG, texts: ['hello'] });

  assert.strictEqual(calls[0].headers.authorization, 'Bearer cc_test_key');
  assert.strictEqual(calls[0].headers['content-type'], 'application/json');
});

test('مدلِ انتخابی کاربر عیناً در بدنه می‌آید', async () => {
  const { sandbox, calls } = load(() => okResponse({ translations: ['سلام'] }));

  await sandbox.handleTranslateBatch({
    ...BASE_MSG, texts: ['hello'], codecraftModel: 'gpt-5.6-luna'
  });

  assert.strictEqual(calls[0].body.model, 'gpt-5.6-luna');
});

test('نبودِ مدل یعنی پیش‌فرضِ مستندات، نه مدل خالی', async () => {
  const { sandbox, calls } = load(() => okResponse({ translations: ['سلام'] }));

  const msg = { ...BASE_MSG, texts: ['hello'] };
  delete msg.codecraftModel;
  await sandbox.handleTranslateBatch(msg);

  assert.strictEqual(calls[0].body.model, 'claude-opus-4.8');
});

test('پیام system و user هر دو فرستاده می‌شوند', async () => {
  const { sandbox, calls } = load(() => okResponse({ translations: ['سلام'] }));

  await sandbox.handleTranslateBatch({ ...BASE_MSG, texts: ['hello'] });

  assert.deepStrictEqual(
    calls[0].body.messages.map((m) => m.role), ['system', 'user']
  );
  assert.match(calls[0].body.messages[1].content, /hello/);
});

// ------------------------------------------------------------------ خطاها

test('کلید خالی پیش از هر درخواست شبکه‌ای خطا می‌دهد', async () => {
  const { sandbox, calls } = load(() => okResponse({ translations: ['سلام'] }));

  await assert.rejects(
    sandbox.handleTranslateBatch({
      ...BASE_MSG, texts: ['hello'], codecraftApiKey: ''
    }),
    /کلید CodeCraft وارد نشده است/
  );
  assert.strictEqual(calls.length, 0);
});

test('۴۰۱ به پیام فارسیِ «کلید نامعتبر» تبدیل می‌شود', async () => {
  const { sandbox } = load(() => errResponse(401, 'invalid key'));

  await assert.rejects(
    sandbox.handleTranslateBatch({ ...BASE_MSG, texts: ['hello'] }),
    /کلید CodeCraft نامعتبر است/
  );
});

test('۴۲۹ به پیام فارسیِ محدودیت نرخ تبدیل می‌شود', async () => {
  const { sandbox } = load(() => errResponse(429, 'rate limited'));

  await assert.rejects(
    sandbox.handleTranslateBatch({ ...BASE_MSG, texts: ['hello'] }),
    /محدودیت نرخ CodeCraft/
  );
});

// -------------------------------------------------- صفحهٔ لایهٔ ضدربات

test('صفحهٔ «بررسی امنیتی» با پیام روشن گزارش می‌شود، نه «مدل مجاز نیست»', async () => {
  const { sandbox } = load(() => htmlChallenge(403));

  await assert.rejects(
    sandbox.handleTranslateBatch({ ...BASE_MSG, texts: ['hello'] }),
    (e) => {
      assert.match(e.message, /بررسی امنیتی/);
      assert.match(e.message, /لایهٔ ضدربات/);
      assert.ok(!/دسترسی به این مدل/.test(e.message),
        'نباید به «مدل مجاز نیست» ترجمه شود');
      return true;
    }
  );
});

test('۵۰۲ با صفحهٔ HTML، خطای دروازه است نه ضدربات', async () => {
  const { sandbox } = load(() => htmlPlain(502));

  await assert.rejects(
    sandbox.handleTranslateBatch({ ...BASE_MSG, texts: ['hello'] }),
    (e) => {
      assert.match(e.message, /خطای دروازه/);
      assert.ok(!/ضدربات/.test(e.message),
        'نباید به لایهٔ ضدربات نسبت داده شود');
      return true;
    }
  );
});

test('۵۰۲ گذرا با تلاش دوباره جبران می‌شود', async () => {
  const { sandbox, calls } = load((call, n) => (
    n === 1 ? htmlPlain(502) : okResponse({ translations: ['سلام'] })
  ));

  const out = await sandbox.handleTranslateBatch({ ...BASE_MSG, texts: ['hello'] });

  assert.strictEqual(calls.length, 2, 'باید یک بار دوباره تلاش کند');
  assert.deepStrictEqual([...out], ['سلام']);
});

test('۵۰۲ با بدنهٔ JSON هم قابل تلاش دوباره است', async () => {
  const { sandbox, calls } = load((call, n) => (
    n === 1 ? errResponse(502, 'upstream timeout') : okResponse({ translations: ['سلام'] })
  ));

  const out = await sandbox.handleTranslateBatch({ ...BASE_MSG, texts: ['hello'] });

  assert.strictEqual(calls.length, 2);
  assert.deepStrictEqual([...out], ['سلام']);
});

test('۵۰۰ خطای پایدار است و تلاش دوباره نمی‌خورد', async () => {
  const { sandbox, calls } = load(() => htmlPlain(500));

  await assert.rejects(
    sandbox.handleTranslateBatch({ ...BASE_MSG, texts: ['hello'] }),
    /یک صفحهٔ HTML برگرداند \(HTTP 500\)/
  );
  assert.strictEqual(calls.length, 1, 'خطای ۵۰۰ نباید تکرار شود');
});

test('خطای JSONِ واقعی همچنان پیام خودش را می‌گیرد، نه پیام ضدربات', async () => {
  const { sandbox } = load(() => ({
    ok: false,
    status: 403,
    clone: () => ({
      text: () => Promise.resolve('{"error":{"message":"model not enabled"}}')
    }),
    json: () => Promise.resolve({ error: { message: 'model not enabled' } })
  }));

  await assert.rejects(
    sandbox.handleTranslateBatch({ ...BASE_MSG, texts: ['hello'] }),
    /دسترسی به این مدل در CodeCraft مجاز نیست \(۴۰۳\) — model not enabled/
  );
});

// --------------------------------------------------- دریافت فهرست مدل‌ها

test('فهرست مدل‌ها از /v1/models خوانده و مرتب می‌شود', async () => {
  const { sandbox, calls } = load(() => ({
    ok: true,
    status: 200,
    json: () => Promise.resolve({
      object: 'list',
      data: [{ id: 'gpt-5.6-luna' }, { id: 'claude-opus-4.8' }]
    })
  }));

  const out = await sandbox.fetchCodeCraftModels('cc_test_key');

  assert.strictEqual(calls[0].url, 'https://codecraftapi.com/v1/models');
  assert.strictEqual(calls[0].headers.authorization, 'Bearer cc_test_key');
  assert.deepStrictEqual([...out.models], ['claude-opus-4.8', 'gpt-5.6-luna']);
});

test('کلید خالی بدون درخواست شبکه‌ای رد می‌شود', async () => {
  const { sandbox, calls } = load(() => ({ ok: true, status: 200, json: () => Promise.resolve({ data: [] }) }));

  await assert.rejects(
    sandbox.fetchCodeCraftModels(''), /اول کلید CodeCraft را وارد کنید/
  );
  assert.strictEqual(calls.length, 0);
});

test('صفحهٔ ضدربات هنگام گرفتن فهرست هم تشخیص داده می‌شود', async () => {
  const { sandbox } = load(() => htmlChallenge(403));

  await assert.rejects(
    sandbox.fetchCodeCraftModels('cc_test_key'), /لایهٔ ضدربات/
  );
});

// ------------------------------------------- مسیرهای دیگری که موتور را می‌بینند

test('واژه‌نامه هم با CodeCraft ساخته می‌شود', async () => {
  const { sandbox, calls } = load(() => okResponse({
    topic: 'history documentary',
    register: 'formal',
    glossary: [{ term: 'siege', fa: 'محاصره' }]
  }));

  const out = await sandbox.handleBuildGlossary({
    ...BASE_MSG, sample: 'the siege lasted months'
  });

  assert.strictEqual(calls[0].url, 'https://codecraftapi.com/v1/chat/completions');
  assert.strictEqual(out.topic, 'history documentary');
  assert.deepStrictEqual(
    [...out.glossary].map((g) => ({ term: g.term, fa: g.fa })),
    [{ term: 'siege', fa: 'محاصره' }]
  );
});

test('در حالت ترکیبی، CodeCraft می‌تواند موتور بازبین باشد', async () => {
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
    repairEngine: 'codecraft',
    codecraftApiKey: 'cc_test_key',
    codecraftModel: 'claude-opus-4.8',
    localUrl: 'http://127.0.0.1:8765'
  });

  const llmCall = calls.find((c) => c.url.includes('codecraftapi.com'));
  assert.ok(llmCall, 'بازبینی باید به CodeCraft رفته باشد');
  assert.strictEqual(llmCall.body.model, 'claude-opus-4.8');
  assert.deepStrictEqual([...out], ['پشت صحنه']);
});
