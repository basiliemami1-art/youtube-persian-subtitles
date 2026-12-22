/**
 * تست‌های موازی‌سازی حلقهٔ ترجمه.
 *
 * دسته‌ها دیگر پشت‌سرهم نمی‌روند؛ چند کارگر از یک صف مشترک برمی‌دارند.
 * دو خطر همیشگیِ این الگو اینجا قفل می‌شود:
 *   • دو کارگر یک دسته را بردارند (ترجمهٔ تکراری و هزینهٔ دوبرابر)
 *   • یا دسته‌ای بین آن‌ها گم شود (خط ترجمه‌نشده بماند)
 *
 * Gemini برای حفظ زمینهٔ فارسی و کاهش فشار لحظه‌ای ترتیبی است؛ موتورهای
 * ابری دیگر موازی می‌مانند و سرور محلی نیز ترتیبی اجرا می‌شود.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { loadContent } = require('./content-harness.js');

/** harness ای که همپوشانی درخواست‌ها را می‌شمارد. */
function tracking(engine, cueCount, { delayMs = 5 } = {}) {
  let inFlight = 0;
  let maxInFlight = 0;
  const translated = [];

  const app = loadContent({
    expose: ['translateCues'],
    onTranslate: async (msg) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, delayMs));
      inFlight--;
      translated.push(...msg.texts);
      return { ok: true, translations: msg.texts.map((t) => 'ترجمه ' + t) };
    }
  });

  app.state.settings.engine = engine;
  app.state.cues = Array.from({ length: cueCount }, (_, i) => ({
    start: i * 5000, end: i * 5000 + 4500, text: 'Sentence ' + i + '.'
  }));

  return { app, translated, peak: () => maxInFlight };
}

test('موتورهای ابری دیگر همچنان چند درخواست را همزمان می‌فرستند', async () => {
  const t = tracking('deepseek', 40);

  assert.strictEqual(await t.app.translateCues(0), true);

  assert.ok(t.peak() > 1, 'هیچ همپوشانی رخ نداد — موازی‌سازی کار نمی‌کند');
  assert.ok(t.peak() <= 2, 'از سقف همزمانی گذشت: ' + t.peak());
});

test('Gemini runs sequentially and gives the next batch completed Persian context', async () => {
  const t = tracking('gemini', 80);
  assert.strictEqual(await t.app.translateCues(0), true);
  assert.strictEqual(t.peak(), 1);
  assert.match(t.app.requests[1].prevContext, /ترجمه Sentence 2/);
});

test('سرور محلی ترتیبی می‌ماند', async () => {
  const t = tracking('local', 40);

  assert.strictEqual(await t.app.translateCues(0), true);

  assert.strictEqual(t.peak(), 1, 'موتور محلی نباید موازی شود');
});

test('هیچ جمله‌ای دو بار ترجمه نمی‌شود', async () => {
  const t = tracking('gemini', 40);

  await t.app.translateCues(0);

  const counts = new Map();
  for (const text of t.translated) counts.set(text, (counts.get(text) || 0) + 1);
  const repeated = [...counts.entries()].filter(([, n]) => n > 1);
  assert.deepStrictEqual(repeated, [], 'جملهٔ تکراری فرستاده شد');
});

test('هیچ جمله‌ای جا نمی‌ماند', async () => {
  const t = tracking('gemini', 40);

  await t.app.translateCues(0);

  const missing = t.app.state.cues.filter((c) => !c.fa);
  assert.deepStrictEqual(missing, [], 'خطی بدون ترجمه ماند');
  assert.strictEqual(new Set(t.translated).size, 40);
});

test('نخستین درخواست کوچک است تا زیرنویس زود دیده شود', async () => {
  const t = tracking('gemini', 40);

  await t.app.translateCues(0);

  assert.ok(t.app.requests[0].texts.length <= 3,
    'دستهٔ اول ' + t.app.requests[0].texts.length + ' جمله بود');
});

test('ترجمه از جایی شروع می‌شود که بیننده هست', async () => {
  const t = tracking('gemini', 40);
  t.app.video.currentTime = 100; // یعنی حدود جملهٔ بیستم

  await t.app.translateCues(0);

  const first = t.app.requests[0].texts[0];
  assert.notStrictEqual(first, 'Sentence 0.',
    'دستهٔ اول باید نزدیک محل پخش باشد، نه ابتدای ویدیو');
});

test('تعویض ویدیو وسط کار، ترجمه را متوقف می‌کند', async () => {
  const t = tracking('gemini', 40, { delayMs: 20 });

  const work = t.app.translateCues(0);
  await new Promise((r) => setTimeout(r, 30));
  t.app.state.generation = 1; // کاربر ویدیوی دیگری باز کرد

  assert.strictEqual(await work, false, 'باید با false برگردد');
});
