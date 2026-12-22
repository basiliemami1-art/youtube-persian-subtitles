/**
 * تست‌های پنجرهٔ نمایش زیرنویس — روی کدِ واقعیِ content.js.
 *
 * چرا اهمیت دارد؟ زمان‌بندی یوتیوب مدت **گفتار** را می‌گوید، نه مدت لازم
 * برای **خواندن**. پیش‌تر خط دقیقاً در پایان گفتار پاک می‌شد، پس در هر مکث
 * بین دو جمله صفحه خالی می‌ماند و بیننده حس «چشمک‌زدن» می‌گرفت.
 *
 * این‌ها همان بررسی‌هایی‌اند که یک بار به‌صورت شبیه‌سازی جداگانه انجام شدند؛
 * حالا به کد واقعی وصل‌اند تا تغییر بعدی نتواند بی‌صدا خرابشان کند.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { loadContent } = require('./content-harness.js');

const EXPOSE = ['readingTimeMs', 'displayEndMs', 'findDisplayIndex', 'findCueIndex', 'pickPage'];

function withCues(cues) {
  const app = loadContent({ expose: EXPOSE });
  app.state.cues = cues;
  return app;
}

// ------------------------------------------------------------ زمان خواندن

test('زمان خواندن کف دارد و با طول متن رشد می‌کند', () => {
  const app = loadContent({ expose: EXPOSE });

  const short = app.readingTimeMs('باشه');
  const long = app.readingTimeMs('ی'.repeat(150));

  assert.ok(short >= 1100, 'کف زمان رعایت نشد: ' + short);
  assert.ok(long > short, 'متن بلندتر باید زمان بیشتری بخواهد');
  assert.strictEqual(app.readingTimeMs(''), 1100, 'متن خالی هم کف می‌گیرد');
});

// -------------------------------------------------------- پنجرهٔ نمایش

test('در مکث بین دو جمله، خط قبلی روی صفحه می‌ماند', () => {
  // گفتار ۰ تا ۱٫۵ ثانیه، بعد ۲٫۵ ثانیه سکوت
  const app = withCues([
    { start: 0, end: 1500, text: 'a', fa: 'سلام به همه' },
    { start: 4000, end: 6000, text: 'b', fa: 'ادامهٔ حرف' }
  ]);

  // «کدام خط در حال گفته‌شدن است» ← هیچ‌کدام
  assert.strictEqual(app.findCueIndex(2000), -1);
  // «کدام خط باید دیده شود» ← هنوز خط اول
  assert.strictEqual(app.findDisplayIndex(2000), 0);
});

test('خط کوتاه دست‌کم کف زمان روی صفحه می‌ماند', () => {
  const app = withCues([
    { start: 0, end: 400, text: 'a', fa: 'باشه' },
    { start: 9000, end: 9500, text: 'b', fa: 'بعدی' }
  ]);

  const onScreen = app.displayEndMs(0) - app.state.cues[0].start;
  assert.ok(onScreen >= 1100, 'فقط ' + onScreen + 'ms ماند');
});

test('پنجره هرگز روی خط بعدی نمی‌افتد', () => {
  const app = withCues([
    { start: 0, end: 900, text: 'a', fa: 'جمله‌ای نسبتاً بلند برای خواندن' },
    { start: 1200, end: 3000, text: 'b', fa: 'دوم' }
  ]);

  assert.ok(app.displayEndMs(0) <= app.state.cues[1].start, 'روی خط بعدی افتاد');
  assert.strictEqual(app.findDisplayIndex(1250), 1, 'باید خط دوم باشد');
});

test('در سکوت طولانی برای همیشه نمی‌ماند', () => {
  const app = withCues([
    { start: 0, end: 1000, text: 'a', fa: 'خیلی کوتاه' },
    { start: 60000, end: 61000, text: 'b', fa: 'بعدی' }
  ]);

  assert.ok(app.displayEndMs(0) <= 1000 + 2200, 'بیش از سقف ماند');
  assert.strictEqual(app.findDisplayIndex(30000), -1, 'در سکوت باید پاک شود');
});

test('متن بسیار بلند هم از سقف مطلق فراتر نمی‌رود', () => {
  const app = withCues([
    { start: 0, end: 500, text: 'a', fa: 'ی'.repeat(400) },
    { start: 100000, end: 101000, text: 'b', fa: 'بعدی' }
  ]);

  const onScreen = app.displayEndMs(0) - app.state.cues[0].start;
  assert.ok(onScreen <= 7000, 'از سقف مطلق گذشت: ' + onScreen);
});

test('پنجره هرگز کوتاه‌تر از خودِ گفتار نمی‌شود', () => {
  // گفتار طولانی، متن کوتاه — نباید وسط حرف زدن پاک شود
  const app = withCues([
    { start: 0, end: 5000, text: 'a', fa: 'کم' },
    { start: 5100, end: 6000, text: 'b', fa: 'بعدی' }
  ]);

  assert.ok(app.displayEndMs(0) >= 5000, 'وسط گفتار پاک شد');
});

test('روی الگوی واقعی، صفحه دیگر بیشتر وقت‌ها خالی نیست', () => {
  // ۱٫۴ ثانیه گفتار در هر ۳ ثانیه — الگوی رایج زیرنویس خودکار
  const cues = [];
  for (let i = 0; i < 40; i++) {
    cues.push({
      start: i * 3000, end: i * 3000 + 1400,
      text: 's' + i, fa: 'جملهٔ شمارهٔ ' + i + ' برای آزمایش'
    });
  }
  const app = withCues(cues);

  let spoken = 0;
  let shown = 0;
  const samples = (40 * 3000) / 50;
  for (let t = 0; t < 40 * 3000; t += 50) {
    if (app.findCueIndex(t) >= 0) spoken++;
    if (app.findDisplayIndex(t) >= 0) shown++;
  }

  assert.ok(shown > spoken, 'پوشش باید بیشتر از مدت گفتار باشد');
  assert.ok(shown / samples > 0.9,
    'پوشش هنوز کم است: ' + Math.round((shown / samples) * 100) + '٪');
});

test('هیچ لحظه‌ای بیش از یک خط انتخاب نمی‌شود', () => {
  const cues = [];
  for (let i = 0; i < 25; i++) {
    cues.push({ start: i * 2000, end: i * 2000 + 900, text: 's', fa: 'خط ' + i });
  }
  const app = withCues(cues);

  let previous = -1;
  for (let t = 0; t < 25 * 2000; t += 40) {
    const idx = app.findDisplayIndex(t);
    // اندیس فقط می‌تواند جلو برود یا خالی شود — هرگز عقب نرود
    if (idx >= 0 && previous >= 0) {
      assert.ok(idx >= previous, 'اندیس عقب رفت: ' + previous + ' → ' + idx);
    }
    if (idx >= 0) previous = idx;
  }
});

// ------------------------------------------------------- زمان‌بندی صفحه‌ها

const PAGES3 = [
  { start: 0, end: 6, total: 18 },
  { start: 6, end: 12, total: 18 },
  { start: 12, end: 18, total: 18 }
];

test('صفحهٔ تکی همیشه همان صفحه است', () => {
  const app = loadContent({ expose: EXPOSE });
  const one = [{ start: 0, end: 5, total: 5 }];
  assert.strictEqual(app.pickPage(one, 0, 3000, 0), 0);
  assert.strictEqual(app.pickPage(one, 0, 3000, 2999), 0);
});

test('همهٔ صفحه‌ها دیده می‌شوند و هیچ‌کدام پلک نمی‌زند', () => {
  const app = loadContent({ expose: EXPOSE });
  const firstSeen = new Map();
  let last = 0;

  for (let t = 0; t < 6000; t += 25) {
    const p = app.pickPage(PAGES3, 0, 6000, t);
    assert.ok(p >= last, 'صفحه عقب رفت');
    if (!firstSeen.has(p)) firstSeen.set(p, t);
    last = p;
  }

  assert.deepStrictEqual([...firstSeen.keys()], [0, 1, 2], 'صفحه‌ای جا افتاد');
  const dwell = firstSeen.get(1) - firstSeen.get(0);
  assert.ok(dwell >= 850 * 0.9, 'صفحهٔ اول فقط ' + dwell + 'ms ماند');
});

test('پنجرهٔ تنگ هم باعث عقب‌گرد صفحه نمی‌شود', () => {
  const app = loadContent({ expose: EXPOSE });
  let last = 0;
  for (let t = 0; t < 1200; t += 10) {
    const p = app.pickPage(PAGES3, 0, 1200, t);
    assert.ok(p >= last, 'صفحه عقب رفت');
    last = p;
  }
});

test('بعد از پایان پنجره، آخرین صفحه می‌ماند نه چیز نامعتبر', () => {
  const app = loadContent({ expose: EXPOSE });
  const p = app.pickPage(PAGES3, 0, 6000, 99999);
  assert.strictEqual(p, PAGES3.length - 1);
});
