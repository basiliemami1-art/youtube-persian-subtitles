/**
 * تست‌های موتور محلی و ترکیبی.
 *
 * background.js یک سرویس‌ورکر است و import/export ندارد، پس با node:vm در یک
 * سندباکس اجرا می‌شود و توابع داخلی‌اش استخراج می‌شوند. fetch و chrome جعلی
 * تزریق می‌شوند تا هیچ درخواست واقعی شبکه‌ای زده نشود.
 *
 * اجرا:  node --test tests/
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
 * background.js را در سندباکس بار می‌کند و به دامنهٔ سراسری‌اش دسترسی می‌دهد.
 * fetchImpl تابعی است که به‌جای fetch واقعی صدا زده می‌شود.
 *
 * نکتهٔ مهم دربارهٔ node:vm — اعلان‌های `function` روی شیء سندباکس ظاهر
 * می‌شوند، ولی `const`/`let` فقط یک بایندینگ لغوی می‌سازند و روی سندباکس
 * دیده نمی‌شوند. برای خواندن ثابت‌ها باید عبارت را داخل همان context اجرا
 * کرد؛ به همین دلیل `evaluate` برگردانده می‌شود.
 */
function loadBackground(fetchImpl) {
  const listeners = [];
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    AbortController,
    fetch: fetchImpl || (() => { throw new Error('fetch نباید صدا زده شود'); }),
    chrome: {
      runtime: {
        onMessage: { addListener: (fn) => listeners.push(fn) }
      }
    }
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'background.js' });

  const evaluate = (expr) => vm.runInContext(expr, sandbox);
  /*
   * اشیائی که داخل vm ساخته می‌شوند prototype متفاوتی دارند، پس
   * deepStrictEqual با وجود ساختار یکسان رد می‌کند. عبور از JSON آنها را
   * به اشیاء همین realm تبدیل می‌کند تا مقایسه معنادار باشد.
   */
  const evaluateJson = (expr) =>
    JSON.parse(vm.runInContext(`JSON.stringify(${expr})`, sandbox));

  return { sandbox, listeners, evaluate, evaluateJson };
}

/** پاسخ HTTP جعلی شبیه آنچه fetch برمی‌گرداند. */
function jsonResponse(body, ok = true, status = 200) {
  return Promise.resolve({
    ok,
    status,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body))
  });
}

// --------------------------------------------------------------- toGeminiSchema

test('toGeminiSchema نوع‌ها را به شکل OpenAPI بزرگ تبدیل می‌کند', () => {
  const { evaluate } = loadBackground();
  const out = evaluate('toGeminiSchema(REPAIR_SCHEMA)');

  assert.strictEqual(out.type, 'OBJECT');
  assert.strictEqual(out.properties.translations.type, 'ARRAY');
  assert.strictEqual(out.properties.translations.items.type, 'OBJECT');
  assert.strictEqual(
    out.properties.translations.items.properties.id.type, 'INTEGER'
  );
  assert.strictEqual(
    out.properties.translations.items.properties.text.type, 'STRING'
  );
});

test('toGeminiSchema کلید additionalProperties را حذف می‌کند', () => {
  const { evaluate } = loadBackground();
  const out = evaluate('toGeminiSchema(REPAIR_SCHEMA)');
  assert.ok(out, 'تبدیل نباید null بدهد');
  // Gemini این کلید را نمی‌پذیرد و باعث خطای ۴۰۰ می‌شود
  assert.ok(!JSON.stringify(out).includes('additionalProperties'));
});

test('toGeminiSchema برای ورودی نامعتبر null می‌دهد', () => {
  const { sandbox } = loadBackground();
  assert.strictEqual(sandbox.toGeminiSchema(null), null);
  assert.strictEqual(sandbox.toGeminiSchema(undefined), null);
  assert.strictEqual(sandbox.toGeminiSchema({ type: 'weird' }), null);
});

test('toGeminiSchema فهرست required را نگه می‌دارد', () => {
  const { evaluateJson } = loadBackground();
  const out = evaluateJson('toGeminiSchema(REPAIR_SCHEMA)');
  assert.deepStrictEqual(out.required, ['translations']);
  assert.deepStrictEqual(
    out.properties.translations.items.required, ['id', 'text']
  );
});

test('اسکیمای ترجمه id-محور است و درست تبدیل می‌شود', () => {
  const { evaluate } = loadBackground();
  const out = evaluate('toGeminiSchema(TRANSLATION_SCHEMA)');
  assert.strictEqual(out.type, 'OBJECT');
  // id-محور: اگر مدل خطی را جا بیندازد، خط‌های بعدی جابه‌جا نمی‌شوند
  const item = out.properties.translations.items;
  assert.strictEqual(item.type, 'OBJECT');
  assert.strictEqual(item.properties.id.type, 'INTEGER');
  assert.strictEqual(item.properties.text.type, 'STRING');
});

// -------------------------------------------------------------- translateLocal

test('translateLocal متن و امتیاز اطمینان را برمی‌گرداند', async () => {
  let captured = null;
  const { sandbox } = loadBackground((url, opts) => {
    captured = { url, body: JSON.parse(opts.body) };
    return jsonResponse({
      ok: true,
      translations: [
        { text: 'سلام دنیا', confidence: -0.03 },
        { text: 'خداحافظ', confidence: -0.21 }
      ]
    });
  });

  const out = await sandbox.translateLocal(
    ['hello world', 'goodbye'], 'http://127.0.0.1:8765'
  );

  assert.strictEqual(captured.url, 'http://127.0.0.1:8765/translate');
  assert.deepStrictEqual(captured.body.lines, ['hello world', 'goodbye']);
  assert.strictEqual(out.length, 2);
  assert.strictEqual(out[0].text, 'سلام دنیا');
  assert.strictEqual(out[1].confidence, -0.21);
});

test('translateLocal وقتی سرور خاموش است پیام فارسی روشن می‌دهد', async () => {
  const { sandbox } = loadBackground(() => Promise.reject(new Error('ECONNREFUSED')));
  await assert.rejects(
    () => sandbox.translateLocal(['x'], 'http://127.0.0.1:8765'),
    (err) => {
      assert.ok(err.message.includes('server.py'),
        'پیام باید کاربر را به اجرای سرور راهنمایی کند');
      return true;
    }
  );
});

test('translateLocal اگر تعداد خروجی با ورودی نخواند خطا می‌دهد', async () => {
  const { sandbox } = loadBackground(() =>
    jsonResponse({ ok: true, translations: [{ text: 'یک', confidence: -0.1 }] })
  );
  // دو خط فرستادیم ولی یک خط برگشت — هم‌ترازی به‌هم می‌خورد
  await assert.rejects(
    () => sandbox.translateLocal(['a', 'b'], 'http://127.0.0.1:8765'),
    /نامعتبر/
  );
});

test('translateLocal خطای HTTP را گزارش می‌کند', async () => {
  const { sandbox } = loadBackground(() => jsonResponse({}, false, 500));
  await assert.rejects(
    () => sandbox.translateLocal(['a'], 'http://127.0.0.1:8765'),
    /500/
  );
});

// ------------------------------------------------------------ checkLocalServer

test('checkLocalServer وضعیت آماده بودن مدل را برمی‌گرداند', async () => {
  const { sandbox } = loadBackground(() =>
    jsonResponse({ ok: true, ready: true, model: 'quickmt/quickmt-en-fa' })
  );
  const out = await sandbox.checkLocalServer('http://127.0.0.1:8765/');
  assert.strictEqual(out.ready, true);
  assert.strictEqual(out.model, 'quickmt/quickmt-en-fa');
  // اسلش انتهایی باید حذف شده باشد
  assert.strictEqual(out.url, 'http://127.0.0.1:8765');
});

test('checkLocalServer نبودِ سرور را خطا می‌دهد', async () => {
  const { sandbox } = loadBackground(() => Promise.reject(new Error('refused')));
  await assert.rejects(() => sandbox.checkLocalServer(), /سرور محلی/);
});
