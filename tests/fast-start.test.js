/**
 * تست‌های «نمایش فوری زیرنویس».
 *
 * چرا؟ موتورهای کند یا سقف‌دار (مثل مدل‌های رایگان Routeway با ۵ درخواست در
 * دقیقه) تا اولین پاسخ ده‌ها ثانیه طول می‌کشند و صفحه در این مدت خالی می‌ماند.
 * پیش‌نویسِ رایگانِ گوگل این فاصله را پر می‌کند و بعد جایش را به ترجمهٔ اصلی
 * می‌دهد. سه ادعا باید قفل شود:
 *   ۱. پیش‌نویس و موتور اصلی بدون انتظار برای یکدیگر شروع می‌شوند.
 *   ۲. پیش‌نویس «انجام‌شده» حساب نمی‌شود، پس موتور اصلی همه را بازترجمه می‌کند.
 *   ۳. ترجمهٔ آمادهٔ قبلی (کش) با پیش‌نویس خراب نمی‌شود.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { loadContent } = require('./content-harness.js');

function setup(onTranslate, { count = 30, fastStart = true } = {}) {
  const app = loadContent({ expose: ['quickDraft', 'translateCues', 'translateWithDraft', 'buildPrevContext'], onTranslate });
  app.state.settings.engine = 'routeway';
  app.state.settings.fastStart = fastStart;
  app.state.cues = Array.from({ length: count }, (_, i) => ({
    start: i * 5000, end: i * 5000 + 4500, text: 'Sentence ' + i + '.'
  }));
  return app;
}

const draftReply = (msg) => ({ ok: true, translations: msg.texts.map((t) => 'پیش‌نویس ' + t) });
const finalReply = (msg) => ({ ok: true, translations: msg.texts.map((t) => 'نهایی ' + t) });

test('پیش‌نویس با مترجم رایگان گوگل می‌آید، نه با موتور انتخابی', async () => {
  const app = setup((msg) => draftReply(msg));

  await app.quickDraft(0);

  assert.ok(app.requests.length >= 1);
  assert.ok(app.requests.every((r) => r.engine === 'google'),
    'پیش‌نویس نباید سهمیهٔ موتور اصلی را خرج کند');
  assert.ok(app.state.cues.every((c) => c.fa), 'همهٔ خط‌ها باید متن داشته باشند');
});

test('خط‌های پیش‌نویس «در انتظار بازبینی» می‌مانند تا موتور اصلی جایشان را بگیرد', async () => {
  const app = setup((msg) => draftReply(msg));

  await app.quickDraft(0);

  assert.ok(app.state.cues.every((c) => c.reviewPending === true));
  assert.strictEqual(app.state.partialDisplayReady, true, 'باید روی صفحه دیده شود');
});

test('پیش‌نویس آماده با ترجمهٔ اصلی جایگزین می‌شود', async () => {
  const app = setup((msg) => (msg.engine === 'google' ? draftReply(msg) : finalReply(msg)));

  await app.quickDraft(0);
  const readyBeforeEngine = app.state.cues.filter((c) => c.fa).length;
  await app.translateCues(0);

  assert.strictEqual(readyBeforeEngine, 30, 'همهٔ خط‌ها پیش از موتور اصلی آماده بودند');
  assert.ok(app.state.cues.every((c) => c.fa.startsWith('نهایی')), 'در پایان همه ارتقا یابند');
  assert.ok(app.state.cues.every((c) => !c.reviewPending));
});

const flush = () => new Promise(resolve => setImmediate(resolve));

test('draft starts immediately and late drafts cannot overwrite the professional result', async () => {
  let finishDraft;
  const app = setup(msg => msg.engine === 'google'
    ? new Promise(resolve => { finishDraft = () => resolve(draftReply(msg)); })
    : finalReply(msg));
  const work = app.translateWithDraft(0);
  await flush();
  assert.ok(finishDraft, 'both providers have been dispatched');
  assert.strictEqual(app.requests[0].engine, 'google');
  assert.strictEqual(app.requests.find(r => r.engine === 'google').texts.length, 3);
  await flush();
  assert.ok(app.state.cues.every(c => c.fa.startsWith('نهایی')),
    'main translation completes without a Google response');
  finishDraft();
  assert.strictEqual(await work, true);
  assert.ok(app.state.cues.every(c => c.fa.startsWith('نهایی') && !c.reviewPending));
  assert.strictEqual(app.requests.filter(r => r.engine === 'google').length, 1,
    'skip drafts for units completed by the main engine');
});

test('professional translation waits for glossary so terminology is consistent from the first line', async () => {
  let finishGlossary;
  const app = loadContent({
    expose: ['translateWithDraft'], onTranslate: finalReply,
    onMessage: msg => msg.type === 'BUILD_GLOSSARY'
      ? new Promise(resolve => { finishGlossary = resolve; }) : undefined
  });
  app.state.settings.engine = 'gemini';
  app.state.settings.fastStart = false;
  app.state.cues = Array.from({ length: 12 }, (_, i) => ({
    start: i * 5000, end: i * 5000 + 4500, text: 'Sentence ' + i + '.'
  }));
  const work = app.translateWithDraft(0);
  await flush();
  assert.ok(finishGlossary);
  assert.strictEqual(app.requests.length, 0, 'ترجمهٔ نهایی پیش از واژه‌نامه شروع نشود');
  assert.strictEqual(app.state.partialDisplayReady, false);
  finishGlossary({ ok: true, topic: 'Computing', glossary: [{ term: 'model', fa: 'مدل' }] });
  assert.strictEqual(await work, true);
  assert.strictEqual(app.requests[0].topic, 'Computing');
  assert.strictEqual(app.requests[0].glossary[0].fa, 'مدل');
  assert.ok(app.state.cues.every(c => c.fa && !c.reviewPending));
});

test('provisional Persian cannot contaminate the context of the professional translator', () => {
  const app = setup(draftReply);
  app.state.cues[0].fa = 'ترجمهٔ غلط موقت';
  app.state.cues[0].reviewPending = true;
  app.state.cues[1].fa = 'ترجمهٔ تأییدشده';
  const context = app.buildPrevContext(2);
  assert.ok(context.includes('Sentence 0.'));
  assert.ok(!context.includes('ترجمهٔ غلط موقت'));
  assert.ok(context.includes('ترجمهٔ تأییدشده'));
});

test('draft requests follow a seek that occurs while the first response is pending', async () => {
  let finishFirst;
  const app = setup(msg => {
    if (!finishFirst) return new Promise(resolve => { finishFirst = () => resolve(draftReply(msg)); });
    return draftReply(msg);
  }, { count: 200 });
  const work = app.quickDraft(0);
  app.video.currentTime = 500;
  finishFirst();
  await work;
  assert.strictEqual(app.requests[1].texts[0], 'Sentence 100.');
  assert.ok(app.state.cues[100].fa, 'پنجرهٔ نزدیک محل جدید باید پوشش داده شود');
  assert.ok(app.state.cues.some(c => !c.fa), 'پیش‌نویس نباید کل ویدیوی طولانی را بی‌دلیل ترجمه کند');
});

test('draft response cannot affect a newly navigated video', async () => {
  let finishDraft;
  const app = setup(msg => new Promise(resolve => { finishDraft = () => resolve(draftReply(msg)); }));
  const work = app.quickDraft(0);
  app.state.generation++;
  app.state.cues = [{ start: 0, end: 1000, text: 'Another video.' }];
  finishDraft();
  await work;
  assert.strictEqual(app.state.cues[0].fa, undefined);
  assert.strictEqual(app.checkpoints.length, 0);
});

test('manual retranslation wins over a late draft even if it is still review pending', async () => {
  let finishDraft;
  const app = setup(msg => new Promise(resolve => { finishDraft = () => resolve(draftReply(msg)); }), { count: 3 });
  const work = app.quickDraft(0);
  Object.assign(app.state.cues[0], { fa: 'اصلاح دستی', reviewPending: true, editVersion: 1 });
  finishDraft();
  await work;
  assert.strictEqual(app.state.cues[0].fa, 'اصلاح دستی');
});

test('Google failure does not prevent the main workflow completing', async () => {
  const app = setup(msg => msg.engine === 'google'
    ? Promise.reject(new Error('offline')) : finalReply(msg));
  assert.strictEqual(await app.translateWithDraft(0), true);
  assert.ok(app.state.cues.every(c => c.fa && !c.reviewPending));
});

test('خاموش بودن نمایش فوری هیچ درخواستی نمی‌فرستد', async () => {
  const app = setup((msg) => draftReply(msg), { fastStart: false });

  await app.quickDraft(0);

  assert.strictEqual(app.requests.length, 0);
  assert.ok(app.state.cues.every((c) => !c.fa));
});

test('ترجمهٔ آمادهٔ قبلی با پیش‌نویس خراب نمی‌شود', async () => {
  const app = setup((msg) => draftReply(msg));
  app.state.cues[0].fa = 'ترجمهٔ ذخیره‌شده';
  app.state.cues[0].reviewPending = false;

  await app.quickDraft(0);

  assert.strictEqual(app.state.cues[0].fa, 'ترجمهٔ ذخیره‌شده');
  assert.strictEqual(app.state.cues[0].reviewPending, false);
  assert.ok(app.state.cues[1].fa.startsWith('پیش‌نویس'));
});

test('شکست پیش‌نویس مسیر اصلی را نمی‌خواباند', async () => {
  const app = setup(() => ({ ok: false, error: 'google offline' }));

  await app.quickDraft(0);

  assert.ok(app.state.cues.every((c) => !c.fa), 'چیزی نوشته نمی‌شود');
  assert.strictEqual(app.state.status !== 'error', true, 'وضعیت نباید خطا شود');
});

test('پیش‌نویس از محل پخش شروع می‌شود، نه از ابتدای ویدیو', async () => {
  const app = setup((msg) => draftReply(msg), { count: 200 });
  app.video.currentTime = 500; // حدود جملهٔ صدم

  await app.quickDraft(0);

  assert.notStrictEqual(app.requests[0].texts[0], 'Sentence 0.');
  assert.ok(app.state.cues[100].fa, 'محدودهٔ محل پخش باید آماده شود');
  assert.ok(app.state.cues.slice(0, 20).every((c) => !c.fa),
    'بخش دور از محل پخش نباید درخواست اضافه مصرف کند');
});
