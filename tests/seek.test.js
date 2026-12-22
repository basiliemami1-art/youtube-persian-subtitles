/**
 * تست‌های واکنش زیرنویس به جابه‌جایی ویدیو (عقب/جلو زدن و کشیدن نوار پیشرفت).
 *
 * چرا؟ حلقهٔ نمایش هنگام پخش هر ۸۰ و هنگام توقف هر ۳۰۰ میلی‌ثانیه اجرا می‌شود
 * و افزونه به خودِ جابه‌جایی واکنشی نداشت. اندازه‌گیری روی کد واقعی در مرورگر:
 *   • در حالت توقف، خط قبلی ۲۵۹ میلی‌ثانیه روی تصویر جدید می‌ماند؛
 *   • هنگام کشیدن نوار، ۸۸۵ از ۱۰۰۰ میلی‌ثانیه خطِ اشتباه دیده می‌شد.
 * بعد از اصلاح هر دو به صفر رسید. این تست‌ها جلوی برگشتنِ بی‌صدای مشکل را می‌گیرند.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { loadContent } = require('./content-harness.js');

function listenersFor(app, type) {
  return app.docListeners.filter((l) => l.type === type);
}

test('برای seeking و seeked شنوندهٔ capture روی document ثبت می‌شود', () => {
  const app = loadContent();

  for (const type of ['seeking', 'seeked']) {
    const found = listenersFor(app, type);
    assert.strictEqual(found.length, 1, 'یک شنونده برای ' + type);
    // رویدادهای رسانه حباب نمی‌زنند؛ فقط در فاز capture به document می‌رسند
    assert.strictEqual(found[0].capture, true, type + ' باید در فاز capture باشد');
  }
});

test('جابه‌جایی ویدیوی پخش‌کننده بی‌درنگ نمایش را تازه می‌کند', () => {
  const app = loadContent();
  const before = app.tickCalls();

  listenersFor(app, 'seeking')[0].fn({ target: app.video });
  listenersFor(app, 'seeked')[0].fn({ target: app.video });

  assert.strictEqual(app.tickCalls() - before, 2, 'هر رویداد یک tick فوری');
});

test('رویداد جابه‌جایی از عنصر دیگری (مثلاً پیش‌نمایش ویدیو) نادیده گرفته می‌شود', () => {
  const app = loadContent();
  const before = app.tickCalls();

  listenersFor(app, 'seeking')[0].fn({ target: { tagName: 'VIDEO' } });

  assert.strictEqual(app.tickCalls(), before);
});

test('نبودن overlay (پیش از اولین نمایش) خطا نمی‌دهد', () => {
  const app = loadContent();
  assert.doesNotThrow(() => listenersFor(app, 'seeking')[0].fn({ target: app.video }));
});
