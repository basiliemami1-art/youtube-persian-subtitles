'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizePersian: n, minDisplayMs } = require('../lib/text-utils.js');

const ZWNJ = '‌';

test('Arabic letters and digits become Persian', () => {
  assert.equal(n('كتاب ي'), 'کتاب ی');
  assert.equal(n('سال ٢٠٢٤'), 'سال ۲۰۲۴');
});

test('verb prefix می/نمی gets a ZWNJ', () => {
  assert.equal(n('او مي رود و نمي داند'), `او می${ZWNJ}رود و نمی${ZWNJ}داند`);
  // already correct text is left alone
  assert.equal(n(`می${ZWNJ}خواهم`), `می${ZWNJ}خواهم`);
});

test('safe suffixes get a ZWNJ, ambiguous «ها» does not', () => {
  assert.equal(n('کتاب هایشان'), `کتاب${ZWNJ}هایشان`);
  assert.equal(n('بزرگ ترین مشکل'), `بزرگ${ZWNJ}ترین مشکل`);
  assert.equal(n('بیا ها'), 'بیا ها'); // colloquial emphasis particle
});

test('Latin punctuation next to Persian becomes Persian, with correct spacing', () => {
  assert.equal(n('چرا ?'), 'چرا؟');
  assert.equal(n('آوردند , بعد رفتند'), 'آوردند، بعد رفتند');
  assert.equal(n('است ؛بعد'), 'است؛ بعد');
  assert.equal(n('مشکل است .'), 'مشکل است.');
  assert.equal(n('گفت "سلام" و رفت'), 'گفت «سلام» و رفت');
  assert.equal(n('او گفت:  « سلام »'), 'او گفت: «سلام»');
});

test('numbers become Persian, but not inside Latin names or codes', () => {
  assert.equal(n('حدود 1,000 نفر و 3.5 درصد'), 'حدود ۱٬۰۰۰ نفر و ۳٫۵ درصد');
  assert.equal(n('نسخهٔ Node 22.4 روی Windows 11'), 'نسخهٔ Node 22.4 روی Windows 11');
  assert.equal(n('بیماری COVID-19'), 'بیماری COVID-19');
  assert.equal(n('آدرس example.com/v2 را باز کن'), 'آدرس example.com/v2 را باز کن');
  assert.equal(n('ساعت 10:30'), 'ساعت ۱۰:۳۰');
});

test('Latin-only text is untouched (apart from trimming)', () => {
  assert.equal(n('  Visual Studio Code, v1.2? '), 'Visual Studio Code, v1.2?');
});

test('non-strings pass through', () => {
  assert.equal(n(null), null);
});

test('minDisplayMs follows reading speed within bounds', () => {
  assert.equal(minDisplayMs('سلام'), 1200);
  assert.equal(minDisplayMs('x'.repeat(60)), 4000);
  assert.equal(minDisplayMs('x'.repeat(500)), 7000);
});
