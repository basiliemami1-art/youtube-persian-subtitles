/**
 * تست‌های مسیر دوبلهٔ صوتی فارسی.
 *
 * مثل بقیهٔ تست‌ها، background.js داخل node:vm اجرا می‌شود و fetch جعلی
 * تزریق می‌گردد؛ هیچ درخواست واقعی به سرور محلی زده نمی‌شود.
 *
 * اجرا:  node --test "tests/*.test.js"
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

function loadBackground(fetchImpl) {
  const calls = [];
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    AbortController,
    fetch: (url, opts) => {
      calls.push({ url, opts });
      if (!fetchImpl) throw new Error('fetch نباید صدا زده شود');
      return fetchImpl(url, opts);
    },
    chrome: { runtime: { onMessage: { addListener: () => {} } } }
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'background.js' });
  return { sandbox, calls };
}

function jsonResponse(body, ok = true, status = 200) {
  return Promise.resolve({
    ok,
    status,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body))
  });
}

/** پاسخ موفق /speak با تعداد کلیپ دلخواه. */
function speakResponse(count) {
  return jsonResponse({
    ok: true,
    voice: 'fa_IR-gyro-medium',
    mime: 'audio/wav',
    clips: Array.from({ length: count }, (_, i) => ({
      audio: Buffer.from(`clip-${i}`).toString('base64'),
      duration: 1.5 + i,
      empty: false
    }))
  });
}

// ------------------------------------------------------------------ speakLocal

test('speakLocal خطوط را به /speak سرور محلی می‌فرستد', async () => {
  const { sandbox, calls } = loadBackground(() => speakResponse(2));

  const out = await sandbox.speakLocal({
    localUrl: 'http://127.0.0.1:8765',
    lines: ['سلام', 'خداحافظ'],
    voice: 'fa_IR-amir-medium',
    lengthScale: 0.8
  });

  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].url, 'http://127.0.0.1:8765/speak');
  assert.strictEqual(calls[0].opts.method, 'POST');

  const body = JSON.parse(calls[0].opts.body);
  assert.deepStrictEqual(body.lines, ['سلام', 'خداحافظ']);
  assert.strictEqual(body.voice, 'fa_IR-amir-medium');
  assert.strictEqual(body.lengthScale, 0.8);

  assert.strictEqual(out.clips.length, 2);
  assert.strictEqual(out.mime, 'audio/wav');
  assert.strictEqual(out.clips[1].duration, 2.5);
});

test('speakLocal اسلش پایانی آدرس را دوبار نمی‌گذارد', async () => {
  const { sandbox, calls } = loadBackground(() => speakResponse(1));
  await sandbox.speakLocal({
    localUrl: 'http://127.0.0.1:8765///',
    lines: ['سلام']
  });
  assert.strictEqual(calls[0].url, 'http://127.0.0.1:8765/speak');
});

test('speakLocal برای فهرست خالی اصلاً درخواست نمی‌زند', async () => {
  const { sandbox, calls } = loadBackground();
  const out = await sandbox.speakLocal({ lines: [] });
  // آرایه داخل sandbox ساخته شده و prototype دیگری دارد؛ spread آن را به
  // realm همین تست می‌آورد تا مقایسه معنادار باشد.
  assert.deepStrictEqual([...out.clips], []);
  assert.strictEqual(calls.length, 0, 'نباید به سرور دست بزند');
});

test('speakLocal وقتی سرور خاموش است پیام راهنما می‌دهد', async () => {
  const { sandbox } = loadBackground(() => Promise.reject(new Error('ECONNREFUSED')));
  await assert.rejects(
    () => sandbox.speakLocal({ lines: ['سلام'] }),
    /server\.py|سرور محلی/
  );
});

test('speakLocal پیام ۵۰۳ سرور (نبود piper) را عیناً منتقل می‌کند', async () => {
  const { sandbox } = loadBackground(() => jsonResponse(
    { ok: false, error: 'موتور گفتار در دسترس نیست. pip install piper-tts' },
    false, 503
  ));
  await assert.rejects(
    () => sandbox.speakLocal({ lines: ['سلام'] }),
    /piper-tts/
  );
});

test('speakLocal خطای HTTP معمولی را گزارش می‌کند', async () => {
  const { sandbox } = loadBackground(() => jsonResponse({}, false, 500));
  await assert.rejects(
    () => sandbox.speakLocal({ lines: ['سلام'] }),
    /HTTP 500/
  );
});

test('speakLocal پاسخ با تعداد کلیپ نادرست را رد می‌کند', async () => {
  // اگر کلیپ‌ها با خطوط تناظر یک‌به‌یک نداشته باشند، دوبله روی خط اشتباه
  // پخش می‌شود؛ بهتر است اصلاً پخش نشود.
  const { sandbox } = loadBackground(() => speakResponse(1));
  await assert.rejects(
    () => sandbox.speakLocal({ lines: ['یک', 'دو', 'سه'] }),
    /نامعتبر/
  );
});

// -------------------------------------------------------------- fetchLocalVoices

test('fetchLocalVoices فهرست صداها را برمی‌گرداند', async () => {
  const { sandbox, calls } = loadBackground(() => jsonResponse({
    ok: true,
    default: 'fa_IR-gyro-medium',
    voices: [
      { name: 'fa_IR-amir-medium', installed: true, loaded: false },
      { name: 'fa_IR-ganji-medium', installed: false, loaded: false }
    ]
  }));

  const out = await sandbox.fetchLocalVoices('http://127.0.0.1:8765');
  assert.strictEqual(calls[0].url, 'http://127.0.0.1:8765/voices');
  assert.strictEqual(out.default, 'fa_IR-gyro-medium');
  assert.strictEqual(out.voices.length, 2);
  assert.strictEqual(out.voices[0].installed, true);
});

test('fetchLocalVoices نبود موتور گفتار را با پیام سرور گزارش می‌کند', async () => {
  const { sandbox } = loadBackground(() => jsonResponse(
    { ok: false, error: 'موتور گفتار در دسترس نیست' }, false, 503
  ));
  await assert.rejects(
    () => sandbox.fetchLocalVoices('http://127.0.0.1:8765'),
    /موتور گفتار/
  );
});

// --------------------------------------------------------------- checkLocalServer

test('checkLocalServer پرچم‌های دوبله را منتقل می‌کند', async () => {
  const { sandbox } = loadBackground(() => jsonResponse({
    ok: true,
    ready: true,
    model: 'quickmt/quickmt-en-fa',
    tts: true,
    ttsReady: true,
    voices: ['fa_IR-gyro-medium']
  }));

  const out = await sandbox.checkLocalServer('http://127.0.0.1:8765');
  assert.strictEqual(out.ready, true);
  assert.strictEqual(out.tts, true);
  assert.strictEqual(out.ttsReady, true);
  assert.deepStrictEqual(out.voices, ['fa_IR-gyro-medium']);
});

test('checkLocalServer برای سرور قدیمی دوبله را خاموش گزارش می‌کند', async () => {
  // سرورهایی که پیش از افزوده شدن گفتار نصب شده‌اند این کلیدها را ندارند؛
  // نبودشان نباید به true تعبیر شود.
  const { sandbox } = loadBackground(() => jsonResponse({
    ok: true, ready: true, model: 'quickmt/quickmt-en-fa'
  }));

  const out = await sandbox.checkLocalServer('http://127.0.0.1:8765');
  assert.strictEqual(out.ready, true);
  assert.strictEqual(out.tts, false);
  assert.strictEqual(out.ttsReady, false);
  assert.deepStrictEqual([...out.voices], []);
});
