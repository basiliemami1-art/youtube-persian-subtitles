/**
 * تست‌های مرزبندی جمله و پخش ترجمه.
 *
 * این تست‌ها مستقیماً همان سناریویی را می‌سنجند که کاربر گزارش کرد:
 * «جملات نیمه‌کاره رها می‌شود و در خط بعد ترجمه و نشان داده می‌شود».
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const seg = require('../content/segmenter.js');

/** ساخت cue های ساختگی با زمان‌بندی پشت‌سرهم. */
function cuesFrom(texts, durMs = 1500) {
  return texts.map((text, i) => ({
    text,
    start: i * durMs,
    end: (i + 1) * durMs
  }));
}

// ------------------------------------------------ تشخیص تکهٔ ناتمام

test('تکه‌ای که با کلمهٔ آویزان تمام شود ناتمام تشخیص داده می‌شود', () => {
  // این دقیقاً همان تکه‌ای است که در گزارش کاربر خراب ترجمه شد
  assert.strictEqual(seg.endsDangling('so the thing that I really want to'), true);
  assert.strictEqual(seg.endsDangling('actually work under the hood and why'), true);
  assert.strictEqual(seg.endsDangling('you deploy it then this video is'), true);
});

test('تکهٔ کامل ناتمام تشخیص داده نمی‌شود', () => {
  assert.strictEqual(seg.endsDangling('it matters for what we are building'), false);
  assert.strictEqual(seg.endsDangling('going to save you a lot of pain'), false);
});

// ------------------------------------------------ ساخت واحدهای ترجمه

test('تکه‌های ASR بی‌نقطه به جملهٔ کامل چسبانده می‌شوند', () => {
  const fragments = [
    'so the thing that I really want to',
    'talk about today is how these models',
    'actually work under the hood and why',
    'it matters for what we are building'
  ];
  const units = seg.buildTranslationUnits(cuesFrom(fragments));

  assert.strictEqual(units.length, 1,
    'هر چهار تکه باید یک جملهٔ واحد شوند، نه چهار ترجمهٔ جدا');
  assert.deepStrictEqual(units[0].members, [0, 1, 2, 3]);
  assert.ok(units[0].text.includes('talk about'),
    'فعل اصلی باید در همان واحدِ فاعل باشد');
});

test('نقطه‌گذاری صریح مرز جمله می‌سازد', () => {
  const units = seg.buildTranslationUnits(cuesFrom([
    'This is the first sentence.',
    'And this is the second one.'
  ]));
  assert.strictEqual(units.length, 2);
});

test('مکث طولانی مرز جمله می‌سازد', () => {
  const cues = [
    { text: 'first part of speech here', start: 0, end: 2000 },
    { text: 'much later a new topic', start: 9000, end: 11000 }
  ];
  const units = seg.buildTranslationUnits(cues, { maxGapMs: 1600 });
  assert.strictEqual(units.length, 2);
});

test('کلمهٔ نشانه وسط جملهٔ کوتاه مرز نمی‌سازد', () => {
  // «that» جزو نشانه‌هاست ولی واحد هنوز کوتاه است و با «want to» آویزان مانده
  const units = seg.buildTranslationUnits(cuesFrom([
    'I really want to',
    'that thing over there'
  ]));
  assert.strictEqual(units.length, 1,
    'نباید بعد از یک تکهٔ کوتاهِ ناتمام مرز بگذارد');
});

test('کلمهٔ نشانه بعد از جملهٔ کامل و بلند مرز می‌سازد', () => {
  const units = seg.buildTranslationUnits(cuesFrom([
    'the results we measured were surprisingly good across every benchmark',
    'now we are going to look at something completely different'
  ]), { minChars: 40 });
  assert.strictEqual(units.length, 2);
});

test('جملهٔ خیلی بلند به‌زور شکسته می‌شود', () => {
  const long = Array.from({ length: 20 }, () => 'and more words here').map((t) => t);
  const units = seg.buildTranslationUnits(cuesFrom(long), { maxChars: 120 });
  assert.ok(units.length > 1, 'نباید یک واحد غول‌پیکر بسازد');
  units.forEach((u) => {
    assert.ok(u.text.length <= 140, 'هر واحد باید در محدودهٔ سقف بماند');
  });
});

test('هر تکهٔ ورودی دقیقاً یک‌بار در واحدها ظاهر می‌شود', () => {
  const fragments = [
    'so today we are going to build',
    'something really cool together and',
    'I think you will like it.',
    'now lets open the terminal',
    'and type the first command'
  ];
  const units = seg.buildTranslationUnits(cuesFrom(fragments));
  const seen = units.flatMap((u) => u.members).sort((a, b) => a - b);
  assert.deepStrictEqual(seen, [0, 1, 2, 3, 4],
    'هیچ تکه‌ای نباید گم یا تکرار شود');
});

test('تکه‌های خالی نادیده گرفته می‌شوند', () => {
  const units = seg.buildTranslationUnits(cuesFrom(['hello there', '  ', 'world']));
  const seen = units.flatMap((u) => u.members);
  assert.ok(!seen.includes(1), 'تکهٔ خالی نباید عضو هیچ واحدی شود');
});

// ------------------------------------------ نمایش مرحله‌ای پس از ۲۰٪

test('مرز نخستِ ترجمه دقیقاً پس از ۲۰٪ واحدها ساخته می‌شود', () => {
  const order = Array.from({ length: 100 }, (_, i) => i);
  const plan = seg.buildStreamingBatches(order, 25, 0.20);

  assert.strictEqual(plan.initialItemCount, 20);
  assert.strictEqual(plan.initialBatchCount, 1);
  assert.strictEqual(plan.batches[0].length, 20,
    'batch بیست‌وپنج‌تایی نباید شروع نمایش را تا ۲۵٪ عقب بیندازد');
  assert.deepStrictEqual(plan.batches.flat(), order,
    'تغییر مرز دسته نباید واحدی را گم یا تکرار کند');
});

test('برای ویدیوی بزرگ، فاز نخست می‌تواند چند batch موازی داشته باشد', () => {
  const order = Array.from({ length: 1000 }, (_, i) => i);
  const plan = seg.buildStreamingBatches(order, 25, 0.20);
  const initial = plan.batches.slice(0, plan.initialBatchCount).flat();

  assert.strictEqual(initial.length, 200);
  assert.strictEqual(plan.initialBatchCount, 8);
  assert.deepStrictEqual(initial, order.slice(0, 200));
});

test('ویدیوی کوتاه دست‌کم یک واحد را پیش از نمایش ترجمه می‌کند', () => {
  const plan = seg.buildStreamingBatches([0, 1, 2], 25, 0.20);
  assert.strictEqual(plan.initialItemCount, 1);
  assert.strictEqual(plan.batches[0].length, 1);
  assert.deepStrictEqual(plan.batches.flat(), [0, 1, 2]);
});

// ------------------------------------------------ پخش ترجمهٔ فارسی

test('ترجمه به تعداد تکه‌ها پخش می‌شود', () => {
  const fa = 'پس چیزی که امروز می‌خواهم دربارهٔ آن صحبت کنم این است که این مدل‌ها ' +
             'در عمل چطور کار می‌کنند و چرا برای کاری که می‌سازیم اهمیت دارد';
  const parts = seg.splitPersianAcross(fa, [34, 35, 35, 35]);

  assert.strictEqual(parts.length, 4);
  parts.forEach((p) => assert.ok(p.trim(), 'هیچ تکه‌ای نباید خالی بماند'));
});

test('پخش هیچ کلمه‌ای را گم یا تکرار نمی‌کند', () => {
  const fa = 'یک دو سه چهار پنج شش هفت هشت نه ده یازده دوازده سیزده چهارده پانزده شانزده';
  const parts = seg.splitPersianAcross(fa, [10, 10, 10]);
  assert.strictEqual(parts.join(' ').split(/\s+/).join(' '), fa,
    'اتصال دوبارهٔ تکه‌ها باید دقیقاً متن اصلی را بدهد');
});

test('پخش ترجیحاً بعد از ویرگول می‌شکند', () => {
  const fa = 'اگر این کار را بکنی، همه چیز درست پیش خواهد رفت و مشکلی نخواهی داشت';
  const parts = seg.splitPersianAcross(fa, [50, 50]);
  assert.ok(parts[0].trim().endsWith('،'),
    `باید بعد از ویرگول بشکند، ولی شد: «${parts[0]}»`);
});

test('یک تکه یعنی بدون تقسیم', () => {
  const fa = 'سلام دنیا';
  assert.deepStrictEqual(seg.splitPersianAcross(fa, [10]), [fa]);
});

test('متن کوتاه‌تر از تعداد تکه‌ها هیچ تکه‌ای را خالی نمی‌گذارد', () => {
  // رگرسیون: قبلاً همهٔ متن در تکهٔ اول می‌رفت و ۵ تکه خالی می‌ماند،
  // یعنی صفحه چند ثانیه بدون زیرنویس می‌شد.
  const parts = seg.splitPersianAcross('خیلی کوتاه', [10, 10, 10]);
  assert.strictEqual(parts.length, 3);
  parts.forEach((p, i) => {
    assert.ok(p.trim(), `تکهٔ ${i} نباید خالی باشد`);
  });
});

test('متن تک‌کلمه‌ای روی همهٔ تکه‌ها پخش می‌شود', () => {
  const parts = seg.splitPersianAcross('سلام', [5, 5, 5, 5]);
  assert.strictEqual(parts.length, 4);
  parts.forEach((p) => assert.strictEqual(p, 'سلام'));
});

test('متن خالی تکه‌های خالی می‌دهد نه undefined', () => {
  const parts = seg.splitPersianAcross('', [5, 5]);
  assert.deepStrictEqual(parts, ['', '']);
});

test('مرزها همیشه صعودی‌اند (تکهٔ منفی یا وارونه ساخته نمی‌شود)', () => {
  // وزن‌های نامتوازن نباید باعث مرز عقب‌رونده شوند
  const fa = 'یک دو سه چهار پنج شش هفت هشت نه ده یازده دوازده';
  const parts = seg.splitPersianAcross(fa, [1, 1, 1, 100]);
  assert.strictEqual(parts.length, 4);
  parts.forEach((p) => assert.strictEqual(typeof p, 'string'));
  assert.strictEqual(parts.join(' ').trim().split(/\s+/).length, 12);
});
