/**
 * تست‌های متعادل‌سازی دو خطِ یک صفحهٔ زیرنویس.
 *
 * چرا؟ چیدمان حریصانه خط اول را تا لبهٔ عرض پر می‌کند و خط دوم گاهی با یک
 * کلمه تنها می‌ماند. بیننده آن را «پریدن جمله به خط بعد» می‌بیند.
 *
 * سه ثابتی که هرگز نباید بشکند: ترتیب کلمه‌ها، تعداد کلمه‌ها، و جا شدن هر
 * خط در عرض مجاز.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const w = require('../content/workflow.js');

// اندازه‌گیری ساده و قابل‌پیش‌بینی: هر نویسه ۳ واحد
const measure = (t) => t.length * 3;

test('خط دومِ تک‌کلمه‌ای متعادل می‌شود', () => {
  const lines = [
    ['یک', 'دو', 'سه', 'چهار', 'پنج', 'شش'],
    ['هفت']
  ];
  w.balanceTwoLines(lines, 100, measure);

  const first = measure(lines[0].join(' '));
  const second = measure(lines[1].join(' '));
  assert.ok(lines[1].length > 1, 'خط دوم نباید تک‌کلمه بماند');
  assert.ok(Math.abs(first - second) < 30, 'اختلاف عرض باید کم شود');
});

test('ترتیب و تعداد کلمه‌ها دست‌نخورده می‌ماند', () => {
  const words = ['الف', 'ب', 'پ', 'ت', 'ث', 'ج', 'چ'];
  const lines = [words.slice(0, 6), words.slice(6)];
  w.balanceTwoLines(lines, 100, measure);

  assert.deepStrictEqual(lines[0].concat(lines[1]), words);
});

test('هیچ خطی از عرض مجاز بیرون نمی‌زند', () => {
  const lines = [
    ['کلمهٔ‌یک', 'کلمهٔ‌دو', 'کلمهٔ‌سه'],
    ['کلمهٔ‌چهار']
  ];
  const width = 60;
  w.balanceTwoLines(lines, width, measure);

  for (const line of lines) {
    assert.ok(measure(line.join(' ')) <= width,
      'خط بیرون زد: ' + line.join(' '));
  }
});

test('خط اول هرگز کاملاً خالی نمی‌شود', () => {
  const lines = [['تنها'], ['دوم']];
  w.balanceTwoLines(lines, 200, measure);
  assert.ok(lines[0].length >= 1);
});

test('چیدمان از قبل متعادل، بدتر نمی‌شود', () => {
  const lines = [['یک', 'دو', 'سه'], ['چهار', 'پنج', 'شش']];
  const before = Math.abs(
    measure(lines[0].join(' ')) - measure(lines[1].join(' '))
  );
  w.balanceTwoLines(lines, 100, measure);
  const after = Math.abs(
    measure(lines[0].join(' ')) - measure(lines[1].join(' '))
  );
  assert.ok(after <= before, 'نباید بدتر شود');
});

test('layoutPages همچنان همهٔ کلمه‌ها را نگه می‌دارد و دو خط بیشتر نمی‌شود', () => {
  const text =
    'این یک جملهٔ بلند فارسی است که باید بدون گم شدن هیچ کلمه‌ای روی چند ' +
    'صفحه پخش شود و هر صفحه حداکثر دو خط داشته باشد.';
  const pages = w.layoutPages(text, 65, measure, 2);

  assert.ok(pages.length > 1, 'باید چندصفحه‌ای شود');
  assert.strictEqual(pages.flatMap((p) => p.lines.flat()).join(' '), text);
  for (const page of pages) {
    assert.ok(page.lines.length <= 2);
    for (const line of page.lines) {
      assert.ok(measure(line.join(' ')) <= 65, 'خط بیرون زد');
    }
  }
});

test('متعادل‌سازی باعث نمی‌شود صفحه‌ای خط خالی بگیرد', () => {
  const text = 'الف ب پ ت ث ج چ ح خ د ذ ر ز ژ س ش ص ض ط ظ';
  const pages = w.layoutPages(text, 40, measure, 2);
  for (const page of pages) {
    for (const line of page.lines) {
      assert.ok(line.length > 0, 'خط خالی ساخته شد');
    }
  }
});
