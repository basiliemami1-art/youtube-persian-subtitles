/**
 * تست‌های موتور AiHubMix (درگاه سازگار OpenAI روی api.inferera.com).
 *
 * هیچ درخواست شبکه‌ای واقعی زده نمی‌شود: fetch جعلی است و هر تماس را ثبت
 * می‌کند تا بتوانیم آدرس، هدرها و بدنهٔ دقیق درخواست را assert کنیم.
 *
 * چرا این تست‌ها؟ AiHubMix دو دامنهٔ معادل دارد و انتخاب دامنه از تنظیمات
 * کاربر می‌آید. اگر آدرس اشتباه ساخته شود، خطا در مرورگر به‌شکل مبهمِ CORS
 * دیده می‌شود و اشکال‌زدایی‌اش سخت است — پس همین‌جا قفلش می‌کنیم.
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
 * سندباکس با fetch جعلی.
 * @param respond تابعی که به‌ازای هر تماس، پاسخ جعلی می‌سازد.
 */
function load(respond) {
  const calls = [];

  const fetchImpl = (url, opts) => {
    const call = {
      url: String(url),
      headers: opts.headers,
      body: JSON.parse(opts.body)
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

/** پاسخ سالمِ سازگار OpenAI. */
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

/** پاسخ خطا با همان ساختاری که خودِ AiHubMix برمی‌گرداند. */
function errResponse(status, message) {
  return {
    ok: false,
    status,
    json: () => Promise.resolve({
      error: { message, type: 'Aihubmix_api_error' }
    })
  };
}

const BASE_MSG = {
  engine: 'aihubmix',
  aihubmixApiKey: 'sk-test-key',
  aihubmixModel: 'claude-opus-5',
  sourceLang: 'en',
  targetLang: 'fa'
};

// ------------------------------------------------------------------ آدرس‌سازی

test('دامنهٔ پیش‌فرض api.inferera.com با مسیر /v1/chat/completions است', async () => {
  const { sandbox, calls } = load(() => okResponse({ translations: ['سلام'] }));

  await sandbox.handleTranslateBatch({ ...BASE_MSG, texts: ['hello'] });

  assert.strictEqual(calls.length, 1);
  assert.strictEqual(
    calls[0].url, 'https://api.inferera.com/v1/chat/completions'
  );
});

test('دامنهٔ جایگزین aihubmix.com هم پذیرفته می‌شود', async () => {
  const { sandbox, calls } = load(() => okResponse({ translations: ['سلام'] }));

  await sandbox.handleTranslateBatch({
    ...BASE_MSG, texts: ['hello'], aihubmixBaseUrl: 'https://aihubmix.com'
  });

  assert.strictEqual(calls[0].url, 'https://aihubmix.com/v1/chat/completions');
});

test('اسلشِ انتهایی دامنه باعث مسیر دوتایی نمی‌شود', async () => {
  const { sandbox, calls } = load(() => okResponse({ translations: ['سلام'] }));

  await sandbox.handleTranslateBatch({
    ...BASE_MSG, texts: ['hello'], aihubmixBaseUrl: 'https://aihubmix.com/'
  });

  assert.strictEqual(calls[0].url, 'https://aihubmix.com/v1/chat/completions');
});

test('دامنهٔ ناشناخته به پیش‌فرض برمی‌گردد (خارج از host_permissions نرویم)', async () => {
  const { sandbox, calls } = load(() => okResponse({ translations: ['سلام'] }));

  await sandbox.handleTranslateBatch({
    ...BASE_MSG, texts: ['hello'], aihubmixBaseUrl: 'https://evil.example.com'
  });

  assert.strictEqual(
    calls[0].url, 'https://api.inferera.com/v1/chat/completions'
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
    ...BASE_MSG, texts: ['hello'], aihubmixModel: 'gemini-3.7-flash'
  });

  assert.strictEqual(calls[0].body.model, 'gemini-3.7-flash');
});

test('نبودِ مدل در تنظیمات یعنی مدل پیش‌فرض، نه مدل خالی', async () => {
  const { sandbox, calls } = load(() => okResponse({ translations: ['سلام'] }));

  const msg = { ...BASE_MSG, texts: ['hello'] };
  delete msg.aihubmixModel;
  await sandbox.handleTranslateBatch(msg);

  assert.strictEqual(calls[0].body.model, 'claude-opus-5');
});

test('پیام system و user هر دو فرستاده می‌شوند', async () => {
  const { sandbox, calls } = load(() => okResponse({ translations: ['سلام'] }));

  await sandbox.handleTranslateBatch({ ...BASE_MSG, texts: ['hello'] });

  const roles = calls[0].body.messages.map((m) => m.role);
  assert.deepStrictEqual(roles, ['system', 'user']);
  assert.match(calls[0].body.messages[1].content, /hello/);
});

// ------------------------------------------------------- بازگشت از حالت json

test('اگر مدل response_format را نپذیرد، بدون آن دوباره تلاش می‌شود', async () => {
  const { sandbox, calls } = load((call, n) => {
    // تلاش اول با json ← ۴۰۰ ؛ تلاش دوم بدون json ← موفق
    if (n === 1) return errResponse(400, 'response_format not supported');
    return okResponse({ translations: ['سلام'] });
  });

  const out = await sandbox.handleTranslateBatch({ ...BASE_MSG, texts: ['hello'] });

  assert.strictEqual(calls.length, 2);
  assert.deepStrictEqual(calls[0].body.response_format, { type: 'json_object' });
  assert.strictEqual(calls[1].body.response_format, undefined);
  assert.deepStrictEqual([...out], ['سلام']);
});

test('حصار کد دور پاسخ پاک می‌شود', async () => {
  const fenced = '```json\n{"translations":["سلام"]}\n```';
  const { sandbox } = load(() => ({
    ok: true,
    status: 200,
    json: () => Promise.resolve({
      choices: [{ message: { content: fenced } }]
    })
  }));

  const out = await sandbox.handleTranslateBatch({ ...BASE_MSG, texts: ['hello'] });
  assert.deepStrictEqual([...out], ['سلام']);
});

// ------------------------------------------------------------------ خطاها

test('کلید خالی پیش از هر درخواست شبکه‌ای خطا می‌دهد', async () => {
  const { sandbox, calls } = load(() => okResponse({ translations: ['سلام'] }));

  await assert.rejects(
    sandbox.handleTranslateBatch({ ...BASE_MSG, texts: ['hello'], aihubmixApiKey: '' }),
    /کلید AiHubMix API وارد نشده است/
  );
  assert.strictEqual(calls.length, 0);
});

test('۴۰۱ به پیام فارسیِ «کلید نامعتبر» تبدیل می‌شود', async () => {
  const { sandbox } = load(() => errResponse(401, 'invalid key'));

  await assert.rejects(
    sandbox.handleTranslateBatch({ ...BASE_MSG, texts: ['hello'] }),
    /کلید AiHubMix نامعتبر است/
  );
});

test('۴۲۹ به پیام فارسیِ محدودیت نرخ تبدیل می‌شود', async () => {
  const { sandbox } = load(() => errResponse(429, 'rate limited'));

  await assert.rejects(
    sandbox.handleTranslateBatch({ ...BASE_MSG, texts: ['hello'] }),
    /محدودیت نرخ AiHubMix/
  );
});

test('۴۰۰ فقط یک‌بار بدون json تکرار می‌شود، نه بی‌نهایت', async () => {
  const { sandbox, calls } = load(() => errResponse(400, 'bad request'));

  await assert.rejects(
    sandbox.handleTranslateBatch({ ...BASE_MSG, texts: ['hello'] }),
    /AiHubMix: HTTP 400/
  );
  assert.strictEqual(calls.length, 2);
});

test('خطای ارائه‌دهنده داخل پاسخ ۲۰۰ هم گرفته می‌شود', async () => {
  const { sandbox } = load(() => ({
    ok: true,
    status: 200,
    json: () => Promise.resolve({ error: { message: 'upstream model is down' } })
  }));

  await assert.rejects(
    sandbox.handleTranslateBatch({ ...BASE_MSG, texts: ['hello'] }),
    /AiHubMix: upstream model is down/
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
    /پاسخ خالی از AiHubMix \(length\)/
  );
});

// ------------------------------------------- مسیرهای دیگری که موتور را می‌بینند

test('واژه‌نامه هم با AiHubMix ساخته می‌شود', async () => {
  const { sandbox, calls } = load(() => okResponse({
    topic: 'web development tutorial',
    register: 'casual',
    glossary: [{ term: 'deploy', fa: 'منتشر کردن' }]
  }));

  const out = await sandbox.handleBuildGlossary({
    ...BASE_MSG, sample: 'we deploy on friday'
  });

  assert.strictEqual(calls[0].url, 'https://api.inferera.com/v1/chat/completions');
  assert.strictEqual(out.topic, 'web development tutorial');
  assert.strictEqual(out.register, 'casual');
  assert.deepStrictEqual(
    [...out.glossary].map((g) => ({ term: g.term, fa: g.fa })),
    [{ term: 'deploy', fa: 'منتشر کردن' }]
  );
});

test('در حالت ترکیبی، AiHubMix می‌تواند موتور بازبین باشد', async () => {
  const { sandbox, calls } = load((call) => {
    if (call.url.includes('/translate')) {
      return {
        ok: true,
        status: 200,
        json: () => Promise.resolve({
          // امتیاز بد + متن آشکارا خراب ⇒ حتماً به بازبینی می‌رود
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
    repairEngine: 'aihubmix',
    aihubmixApiKey: 'sk-test-key',
    aihubmixModel: 'claude-opus-5',
    localUrl: 'http://127.0.0.1:8765'
  });

  const llmCall = calls.find((c) => c.url.includes('inferera'));
  assert.ok(llmCall, 'بازبینی باید به AiHubMix رفته باشد');
  assert.strictEqual(llmCall.body.model, 'claude-opus-5');
  assert.deepStrictEqual([...out], ['پشت صحنه']);
});
