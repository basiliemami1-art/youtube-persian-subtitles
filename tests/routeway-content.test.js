/**
 * تست‌های سمت content برای Routeway: دستهٔ پُر، اجرای ترتیبی و توقف با سقف روزانه.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { loadContent } = require('./content-harness.js');

function routeway(onTranslate, count = 60) {
  const app = loadContent({ expose: ['translateCues'], onTranslate });
  app.state.settings.engine = 'routeway';
  app.state.cues = Array.from({ length: count }, (_, i) => ({
    start: i * 5000, end: i * 5000 + 4500, text: 'Sentence ' + i + '.'
  }));
  return app;
}

test('Routeway دسته‌های ۲۰ جمله‌ای می‌فرستد تا درخواست کمتری خرج شود', async () => {
  const app = routeway((msg) => ({ ok: true, translations: msg.texts.map((t) => 'ترجمه ' + t) }));

  assert.strictEqual(await app.translateCues(0), true);

  const sizes = app.requests.map((r) => r.texts.length);
  assert.ok(Math.max(...sizes) === 20, 'بزرگ‌ترین دسته: ' + Math.max(...sizes));
  assert.ok(app.requests.length <= 5, 'تعداد درخواست برای ۶۰ جمله: ' + app.requests.length);
  assert.ok(app.state.cues.every((c) => c.fa));
});

test('Routeway ترتیبی اجرا می‌شود و هیچ دو درخواستی همپوشانی ندارند', async () => {
  let inFlight = 0;
  let peak = 0;
  const app = routeway(async (msg) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight--;
    return { ok: true, translations: msg.texts.map((t) => 'ترجمه ' + t) };
  });

  await app.translateCues(0);

  assert.strictEqual(peak, 1);
});

test('سقف روزانهٔ Routeway صف را پس از همان یک درخواست متوقف می‌کند', async () => {
  const app = routeway(() => ({
    ok: false, error: 'سهمیهٔ روزانهٔ مدل‌های رایگان Routeway تمام شد', quotaExhausted: true
  }));

  assert.strictEqual(await app.translateCues(0), false);

  assert.strictEqual(app.requests.length, 1);
  assert.strictEqual(app.state.status, 'partial');
});
