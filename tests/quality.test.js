/**
 * تست‌های آشکارساز کیفیت.
 *
 * مهم‌ترین ادعا: این لایه باید ترجمه‌های خرابی را بگیرد که مدل با
 * **اطمینان بالا** تولید کرده — همان‌هایی که دروازهٔ confidence از دست داد.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const q = require('../content/quality.js');

// ------------------------- ترجمه‌های خرابِ واقعی (از اجرای واقعی مدل)

test('آشغالِ پراطمینان را می‌گیرد — همان که دروازهٔ conf از دست داد', () => {
  // این خروجی واقعی مدل با conf = -0.011 بود؛ یعنی مدل کاملاً مطمئن بود
  const source = 'now if you have ever wondered why your code keeps breaking ' +
    'every single time you deploy it then this video is going to save you a lot of pain';
  const target = 'در حال حاضر اگر شما تا به حال تعجب که چرا کد خود را نگه می‌دارد ' +
    'شکستن هر بار که شما آن را راه اندازی و سپس این ویدیو به شما مقدار زیادی از ' +
    'درد را نجات دهد';

  const r = q.assess(source, target, -0.011);
  assert.ok(r.suspect,
    `باید مشکوک تشخیص داده شود ولی score=${r.score} بود`);
  assert.ok(r.score >= 3);
});

test('«زیر کاپوت» به‌عنوان اصطلاح تحت‌اللفظی گرفته می‌شود', () => {
  const r = q.assess(
    'how these models actually work under the hood',
    'چگونه این مدل‌ها در واقع در زیر کاپوت کار می‌کنند',
    -0.03
  );
  assert.ok(r.suspect);
  assert.ok(r.reasons.includes('اصطلاح تحت‌اللفظی'));
});

test('«زیر اتوبوس» گرفته می‌شود', () => {
  const r = q.assess(
    'He totally threw me under the bus.',
    'اون کاملا منو پرت کرد زیر اتوبوس',
    -0.12
  );
  assert.ok(r.suspect);
});

test('That is sick → «مریض» گرفته می‌شود', () => {
  const r = q.assess("That's sick!", 'خیلی مریض بود!', -0.44);
  assert.ok(r.suspect);
});

test('deploy → «گسترش می‌دهید» گرفته می‌شود', () => {
  const r = q.assess(
    'you deploy it then this video is',
    'شما آن را گسترش می‌دهید و سپس این ویدیو',
    -0.078
  );
  assert.ok(r.suspect, 'ترجمهٔ اشتباه deploy باید گرفته شود');
});

test('ناسازگاری ضمیر گرفته می‌شود', () => {
  const r = q.assess(
    'going to save you a lot of pain',
    'می‌خواهم شما را از درد زیادی نجات دهم',
    -0.098
  );
  assert.ok(r.suspect, 'مخاطب «شما» با فعل اول‌شخص نمی‌خواند');
});

test('تکرار کلمه گرفته می‌شود', () => {
  const r = q.assess(
    'You do not have to reinvent the wheel.',
    'لازم نیست چرخ چرخ را دوباره اختراع کنید',
    -0.05
  );
  assert.ok(r.suspect);
});

// ------------------------------------- ترجمه‌های سالم نباید flag شوند

test('ترجمهٔ فنی سالم مشکوک نیست', () => {
  const r = q.assess(
    'Open the terminal and type the following command.',
    'ترمینال را باز کنید و دستور زیر را تایپ کنید.',
    -0.03
  );
  assert.ok(!r.suspect, `نباید flag شود ولی: ${r.reasons.join('، ')}`);
});

test('ترجمهٔ سالم دیگر مشکوک نیست', () => {
  const r = q.assess(
    'This function returns a list of all active users.',
    'این تابع لیستی از تمام کاربران فعال را باز می‌گرداند.',
    -0.028
  );
  assert.ok(!r.suspect, `نباید flag شود ولی: ${r.reasons.join('، ')}`);
});

test('ترجمهٔ محاوره‌ای درست مشکوک نیست', () => {
  const r = q.assess(
    "We're running out of time, so let's cut to the chase.",
    'وقتمون داره تموم میشه پس بریم سر اصل مطلب',
    -0.038
  );
  assert.ok(!r.suspect, `نباید flag شود ولی: ${r.reasons.join('، ')}`);
});

test('جملهٔ بلند و روان مشکوک نیست', () => {
  const r = q.assess(
    'So the thing that I really want to talk about today is how these models work.',
    'پس چیزی که واقعا می‌خواهم امروز درباره‌اش صحبت کنم این است که این مدل‌ها چطور کار می‌کنند.',
    -0.011
  );
  // «این است که چگونه» نداریم، پس نباید امتیاز بگیرد
  assert.ok(!r.suspect, `نباید flag شود ولی: ${r.reasons.join('، ')}`);
});

// ------------------------------------------------ حالت‌های حاشیه‌ای

test('ترجمهٔ خالی همیشه مشکوک است', () => {
  const r = q.assess('hello world', '', -0.01);
  assert.ok(r.suspect);
  assert.strictEqual(r.score, 99);
});

test('خروجی انگلیسی مشکوک است', () => {
  const r = q.assess('hello world friend', 'hello world friend', -0.01);
  assert.ok(r.suspect);
  assert.ok(r.reasons.includes('خروجی فارسی نیست'));
});

test('ترجمهٔ خیلی کوتاه نسبت به مبدأ مشکوک است', () => {
  const r = q.assess(
    'This is a fairly long English sentence with many words in it.',
    'کوتاه',
    -0.02
  );
  assert.ok(r.suspect);
  assert.ok(r.reasons.includes('ترجمه ناقص است'));
});

test('نام خاص لاتین تکی باعث flag نمی‌شود', () => {
  const r = q.assess(
    'We use Python for this project.',
    'ما برای این پروژه از Python استفاده می‌کنیم.',
    -0.02
  );
  assert.ok(!r.suspect, 'یک نام فنی لاتین طبیعی است');
});

test('confidence فقط سیگنال کمکی است نه تعیین‌کننده', () => {
  // ترجمهٔ کاملاً سالم با conf پایین → امتیاز می‌گیرد ولی به‌تنهایی کافی نیست
  const good = q.assess(
    'The temperature dropped to fifteen degrees last night.',
    'دیشب دمای هوا به ۱۵ درجه کاهش پیدا کرد',
    -0.15
  );
  assert.strictEqual(good.score, 2, 'فقط امتیاز conf، نه بیشتر');
  assert.ok(!good.suspect, 'conf پایینِ تنها نباید کافی باشد');
});

test('دلایل تکراری حذف می‌شوند', () => {
  const r = q.assess('under the hood and under the bus', 'زیر کاپوت و زیر اتوبوس', -0.5);
  assert.strictEqual(new Set(r.reasons).size, r.reasons.length);
});

test('حذف عدد یک خطای قطعی است', () => {
  const r = q.assess(
    'The file is 25 megabytes and loads in 3 seconds.',
    'فایل چند مگابایت است و سریع بارگذاری می‌شود.'
  );
  assert.ok(r.suspect);
  assert.ok(r.hard);
  assert.ok(r.reasons.includes('عدد یا مقدار حذف/تغییر کرده'));
});

test('نفی باید در ترجمه حفظ شود', () => {
  const r = q.assess(
    'Do not delete this file.',
    'این فایل را حذف کنید.'
  );
  assert.ok(r.hard);
  assert.ok(r.reasons.includes('نفی جمله حفظ نشده'));
});

test('واژه‌نامهٔ شخصی قید قطعی است', () => {
  const r = q.assess(
    'Deploy the model now.',
    'سامانه را همین حالا منتشر کنید.',
    null,
    { manualGlossary: [{ term: 'model', fa: 'مدل' }] }
  );
  assert.ok(r.hard);
  assert.ok(r.reasons.includes('واژه‌نامهٔ شخصی رعایت نشده'));
});
