/**
 * تست‌های «ادامهٔ خودکار ترجمه بعد از جلو زدن ویدیو».
 *
 * باگ گزارش‌شده: با جلو زدن ویدیو زیرنویس قطع می‌شد و فقط با دکمهٔ «ادامهٔ
 * ترجمه» برمی‌گشت. دو علت با هم این رفتار را می‌ساختند:
 *   ۱. پیش‌نویس فوری فقط اطراف محلِ اولیهٔ پخش را پر می‌کرد و تمام می‌شد؛
 *      برای محل تازه دیگر اجرا نمی‌شد.
 *   ۲. ترجمهٔ اصلی بعد از چند شکست پیاپی (یا تمام‌شدن سهمیه) می‌ایستاد و هیچ
 *      چیز دوباره راهش نمی‌انداخت؛ کاربر تا جلو نمی‌زد متوجه نمی‌شد.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { loadContent } = require('./content-harness.js');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const SETTLE = 700; // مکث جابه‌جایی (۴۰۰) + زمان ارسال و اعمال پاسخ

function setup(onTranslate, { engine = 'gemini', fastStart = false, count = 400 } = {}) {
  const app = loadContent({
    expose: ['translateCues', 'translateWithDraft', 'quickDraft'],
    onTranslate
  });
  Object.assign(app.state.settings, {
    engine, fastStart
  });
  app.state.hasKey = { gemini: true, routeway: true };
  app.state.cues = Array.from({ length: count }, (_, i) => ({
    start: i * 5000, end: i * 5000 + 4500, text: 'Sentence ' + i + '.'
  }));
  app.state.videoId = 'test';
  // گویی ابتدای ویدیو قبلاً ترجمه شده و کار ایستاده است
  for (let i = 0; i < 10; i++) app.state.cues[i].fa = 'ترجمهٔ ' + i;
  app.state.status = 'partial';
  app.state.partialDisplayReady = true;
  app.state.glossary = { topic: 'test', register: 'casual', terms: [] };
  return app;
}

/** جلو زدن ویدیو: همان رویدادهایی که یک <video> واقعی می‌فرستد. */
function seekTo(app, seconds) {
  const fire = (type) => app.docListeners
    .filter((l) => l.type === type)
    .forEach((l) => l.fn({ type, target: app.video }));
  app.video.currentTime = seconds;
  fire('seeking');
  fire('seeked');
}

const ok = (msg) => ({ ok: true, translations: msg.texts.map((t) => 'ترجمه ' + t) });
const mainRequests = (app) => app.requests.filter((r) => r.engine !== 'google');
const draftRequests = (app) => app.requests.filter((r) => r.engine === 'google');

test('ترجمهٔ ایستاده بعد از جلو زدن خودکار از محل تازه ادامه می‌یابد', async () => {
  const app = setup(ok);

  seekTo(app, 1000); // حدود جملهٔ ۲۰۰
  await wait(SETTLE);

  assert.ok(mainRequests(app).length >= 1, 'ترجمهٔ اصلی باید خودکار دوباره شروع شود');
  assert.strictEqual(mainRequests(app)[0].texts[0], 'Sentence 200.',
    'از محل تازه شروع شود، نه از جای قبلی');
  assert.ok(app.state.cues[200].fa, 'زیرنویس محل تازه باید آماده شود');
});

test('پیش‌نویس فوری هم محل تازه را می‌پوشاند، حتی بعد از تمام‌شدن پنجرهٔ اولش', async () => {
  const app = setup((msg) => (msg.engine === 'google' ? ok(msg) : { ok: false, error: 'offline' }),
    { engine: 'routeway', fastStart: true });

  seekTo(app, 1500); // جملهٔ ۳۰۰، خیلی دورتر از پنجرهٔ سه‌دقیقه‌ای ابتدا
  await wait(SETTLE);

  const drafts = draftRequests(app);
  assert.ok(drafts.length >= 1, 'باید پیش‌نویس محل تازه فرستاده شود');
  assert.strictEqual(drafts[0].texts[0], 'Sentence 300.');
  assert.ok(app.state.cues[300].fa, 'حتی وقتی موتور اصلی خطا می‌دهد، زیرنویس دیده شود');
});

test('با تمام‌شدن سهمیه، موتور اصلی دوباره صدا زده نمی‌شود ولی پیش‌نویس کار می‌کند', async () => {
  const app = setup((msg) => (msg.engine === 'google'
    ? ok(msg)
    : { ok: false, error: 'سهمیهٔ روزانه تمام شد', quotaExhausted: true }),
  { engine: 'routeway', fastStart: true });

  // اجرای اول به سقف سهمیه می‌خورد و می‌ایستد
  app.video.currentTime = 50;
  await app.translateCues(app.state.generation);
  const mainBefore = mainRequests(app).length;

  seekTo(app, 1500);
  await wait(SETTLE);

  assert.strictEqual(mainRequests(app).length, mainBefore,
    'تلاش دوباره روی سهمیهٔ تمام‌شده فقط درخواست هدر می‌دهد');
  assert.ok(app.state.cues[300].fa, 'پیش‌نویس رایگان باید محل تازه را بپوشاند');
});

test('اگر محل تازه از قبل ترجمه شده باشد، هیچ درخواستی فرستاده نمی‌شود', async () => {
  const app = setup(ok);
  for (const cue of app.state.cues) cue.fa = cue.fa || 'آماده';

  seekTo(app, 1000);
  await wait(SETTLE);

  assert.strictEqual(app.requests.length, 0);
});

test('کشیدن نوار (چند جابه‌جایی پشت‌سرهم) فقط یک بار و برای محل نهایی ادامه می‌دهد', async () => {
  const app = setup(ok, { count: 400 });

  for (const s of [300, 600, 900, 1200]) seekTo(app, s);
  await wait(200);
  assert.strictEqual(app.requests.length, 0,
    'تا جابه‌جایی آرام نگرفته، محل‌های میانیِ کشیدن نباید درخواستی راه بیندازند');

  await wait(SETTLE);
  // ترجمهٔ اصلی بعد از محل تازه بقیهٔ ویدیو را هم ادامه می‌دهد (مثل پیش از توقف)،
  // پس مهم فقط این است که از محل نهایی شروع شود.
  assert.strictEqual(mainRequests(app)[0].texts[0], 'Sentence 240.', 'از محل نهایی (ثانیهٔ ۱۲۰۰)');
});

test('وقتی ترجمهٔ اصلی در جریان است، جلو زدن اجرای دومی راه نمی‌اندازد', async () => {
  let inFlight = 0;
  let peak = 0;
  const app = setup(async (msg) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await wait(40);
    inFlight--;
    return ok(msg);
  }, { count: 120 });

  const run = app.translateWithDraft(app.state.generation);
  await wait(10);
  seekTo(app, 400);
  await run;
  await wait(SETTLE);

  assert.strictEqual(peak, 1, 'هرگز دو صف ترجمه همزمان');
  assert.ok(app.state.cues.every((c) => c.fa), 'همه در پایان ترجمه شوند');
});
