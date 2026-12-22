/**
 * تست‌های سمت content برای Gemini: دسته‌های بزرگ‌تر، زمینهٔ خط‌های بعد،
 * توقف فوری با تمام‌شدن سهمیه، اعلان مدل جایگزین و مهاجرت یک‌باره به 3.8.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { loadContent } = require('./content-harness.js');

function gemini(onTranslate, count = 40) {
  const app = loadContent({ expose: ['translateCues', 'migrateGeminiDefault'], onTranslate });
  app.state.settings.engine = 'gemini';
  app.state.cues = Array.from({ length: count }, (_, i) => ({
    start: i * 5000, end: i * 5000 + 4500, text: 'Sentence ' + i + '.'
  }));
  return app;
}

const ok = (msg) => ({ ok: true, translations: msg.texts.map((t) => 'ترجمه ' + t) });

test('Gemini جمله‌های بیشتری در هر درخواست می‌فرستد تا درخواست کمتری خرج شود', async () => {
  const app = gemini(ok);

  assert.strictEqual(await app.translateCues(0), true);

  const sizes = app.requests.map((r) => r.texts.length);
  assert.ok(Math.max(...sizes) > 8, 'بزرگ‌ترین دسته: ' + Math.max(...sizes));
  assert.ok(app.requests.length <= 4, 'تعداد درخواست: ' + app.requests.length);
  assert.ok(app.state.cues.every((c) => c.fa), 'همهٔ خط‌ها ترجمه شوند');
});

test('323 subtitle units need at most twelve Gemini requests, including the startup buffer', async () => {
  const app = gemini(ok, 323);
  assert.strictEqual(await app.translateCues(0), true);
  assert.ok(app.requests.length <= 12, String(app.requests.length));
  assert.ok(app.requests.every(r => r.texts.length <= 32));
  assert.strictEqual(app.requests.reduce((sum, r) => sum + r.texts.length, 0), 323);
});

test('هر درخواست، خط‌های بعد از دسته را به‌عنوان زمینه همراه دارد', async () => {
  const app = gemini(ok);

  await app.translateCues(0);

  const first = app.requests[0];
  assert.deepStrictEqual([...first.texts], ['Sentence 0.', 'Sentence 1.', 'Sentence 2.']);
  assert.strictEqual(first.nextContext, 'Sentence 3.\nSentence 4.');
});

test('تمام‌شدن سهمیهٔ روزانه صف را فوراً متوقف می‌کند', async () => {
  const app = gemini(() => ({ ok: false, error: 'سهمیهٔ روزانه تمام شد', quotaExhausted: true }));

  assert.strictEqual(await app.translateCues(0), false);

  assert.strictEqual(app.requests.length, 1, 'بعد از تمام‌شدن سهمیه نباید درخواست دیگری برود');
  assert.strictEqual(app.state.status, 'partial');
});

test('خطای معمولی هنوز چند تلاش محدود دارد (رفتار قبلی حفظ شده)', async () => {
  const app = gemini(() => ({ ok: false, error: 'offline' }));

  await app.translateCues(0);

  assert.ok(app.requests.length > 1, 'خطای گذرا نباید مثل سهمیهٔ تمام‌شده فوراً متوقف کند');
  assert.ok(app.requests.length <= 6, 'تعداد درخواست: ' + app.requests.length);
});

test('اعلان ادامه با مدل جایگزین در وضعیت دیده می‌شود', async () => {
  const notice = 'امکان ترجمه با gemini-4-hydrogen نبود؛ ترجمه با gemini-3.8-flash ادامه یافت';
  const app = gemini((msg) => ({ ...ok(msg), fallbackNotice: notice }), 6);

  await app.translateCues(0);

  assert.match(String(app.state.statusDetail), /gemini-3\.8-flash/);
});

test('مهاجرت: پیش‌فرض قدیمی 3.8 یک‌بار به «خودکار» می‌رود؛ انتخاب‌های دیگر دست نمی‌خورند', () => {
  const app = gemini(ok);

  const old = { geminiModel: 'gemini-3.8-flash', geminiModelMigratedAuto: false };
  app.migrateGeminiDefault(old);
  assert.strictEqual(old.geminiModel, 'auto');
  assert.strictEqual(old.geminiModelMigratedAuto, true);

  const deliberate = { geminiModel: 'gemini-3.8-flash', geminiModelMigratedAuto: true };
  app.migrateGeminiDefault(deliberate);
  assert.strictEqual(deliberate.geminiModel, 'gemini-3.8-flash', 'انتخاب عمدیِ بعدی حفظ شود');

  for (const kept of ['gemini-3.6-flash', 'gemini-3.1-pro-preview', 'gemini-4-carbon', 'gemini-5-helium']) {
    const settings = { geminiModel: kept, geminiModelMigratedAuto: false };
    app.migrateGeminiDefault(settings);
    assert.strictEqual(settings.geminiModel, kept);
    assert.strictEqual(settings.geminiModelMigratedAuto, true);
  }
});

test('retired models migrate to auto even when the migration already ran', () => {
  const app = gemini(ok);
  for (const model of ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-3.5-flash', 'gemini-3.7-flash']) {
    const settings = { geminiModel: model, geminiModelMigratedAuto: true };
    app.migrateGeminiDefault(settings);
    assert.strictEqual(settings.geminiModel, 'auto');
  }
  const settings = { geminiModel: 'gemini-3.6-flash', geminiModelMigratedAuto: true };
  app.migrateGeminiDefault(settings);
  assert.strictEqual(settings.geminiModel, 'gemini-3.6-flash');
});
