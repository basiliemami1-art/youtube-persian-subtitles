'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadContent } = require('./content-harness');

const french = { id: 'fr', languageCode: 'fr', kind: '' };
const englishAuto = { id: 'en-auto', languageCode: 'en-US', kind: 'asr' };
const englishManual = { id: 'en-manual', languageCode: 'en', kind: '' };
const persian = { id: 'fa', languageCode: 'fa-IR', kind: '' };

for (const engine of ['local', 'hybrid']) {
  test(`${engine}: automatic selection prefers compatible captions over unrelated manual captions`, () => {
    const a = loadContent({ expose: ['pickTrack', 'localTrackError'] });
    a.state.settings.engine = engine;
    assert.equal(a.pickTrack([french, englishAuto], 'auto'), englishAuto);
    assert.equal(a.pickTrack([french, englishAuto, englishManual], 'auto'), englishManual);
    assert.equal(a.pickTrack([french, persian], 'auto'), persian);
    assert.equal(a.localTrackError(persian), '');
    assert.equal(a.localTrackError(englishAuto), '');
    assert.equal(a.pickTrack([], 'auto'), null);
  });

  test(`${engine}: explicit incompatible selection is preserved with actionable guidance`, () => {
    const a = loadContent({ expose: ['pickTrack', 'localTrackError'] });
    a.state.settings.engine = engine;
    a.state.tracks = [french, englishAuto];
    assert.equal(a.pickTrack(a.state.tracks, 'fr'), french);
    assert.match(a.localTrackError(french), /زبان مبدأ/);
    assert.equal(a.pickTrack(a.state.tracks, 'stale-id'), englishAuto);
    a.state.tracks = [french];
    assert.equal(a.pickTrack(a.state.tracks, 'auto'), french);
    assert.match(a.localTrackError(french), /Google Translate/);
  });

  test(`${engine}: unsupported language stops before requests and does not suggest retrying`, async () => {
    const a = loadContent({ expose: ['translateCues'] });
    a.state.settings.engine = engine;
    a.state.activeTrack = french;
    a.state.tracks = [french];
    a.state.cues = [{ start: 0, end: 1000, text: 'Bonjour.' }];
    assert.equal(await a.translateCues(0), false);
    assert.equal(a.state.status, 'error');
    assert.doesNotMatch(a.state.statusDetail, /ادامهٔ ترجمه/);
    assert.equal(a.requests.length, 0);
  });
}

test('multilingual engines translate from the spoken language, not from the first track in the list', () => {
  const a = loadContent({ expose: ['pickTrack', 'localTrackError'] });
  for (const engine of ['google', 'auto', 'gemini', 'bai', 'libre']) {
    a.state.settings.engine = engine;
    assert.equal(a.pickTrack([french, englishAuto], 'auto'), englishAuto);
    assert.equal(a.pickTrack([french], 'auto'), french);
    assert.equal(a.pickTrack([french, englishAuto], 'en-auto'), englishAuto);
    assert.equal(a.localTrackError(french), '');
  }
});

test('automatic selection on track lists shaped like real videos', () => {
  const { pickTrack } = loadContent({ expose: ['pickTrack'] });
  const manual = (languageCode, extra) => ({ id: languageCode, languageCode, kind: '', ...extra });
  const asr = languageCode => ({ id: 'a.' + languageCode, languageCode, kind: 'asr' });
  const pick = tracks => pickTrack(tracks, 'auto').id;
  // TED: ده‌ها زبان به ترتیب الفبا، با ترجمهٔ فارسیِ آماده
  assert.equal(pick([manual('ar'), manual('en', { isDefault: true }), manual('fa'), asr('en')]), 'fa');
  // همان بدون فارسی
  assert.equal(pick([manual('ar'), manual('en-US', { isDefault: true }), asr('en')]), 'en-US');
  // بدون ترک خودکار، ترک پیش‌فرض زبان ویدیو را می‌گوید
  assert.equal(pick([manual('ar'), manual('en'), manual('de', { isDefault: true })]), 'de');
  // گویندهٔ کره‌ای: ترجمهٔ انسانیِ انگلیسی از تشخیص گفتار دقیق‌تر است
  assert.equal(pick([manual('ar'), manual('en'), asr('ko')]), 'en');
  assert.equal(pick([manual('ar'), asr('ko')]), 'a.ko');
  // ویدیوی دوبله‌شده: چند ترک خودکار
  assert.equal(pick([manual('ar'), manual('en', { isDefault: true }), asr('ar'), asr('en')]), 'en');
  // ترک فارسیِ خودکار «زیرنویس فارسی» نیست، مگر گوینده فارسی حرف بزند
  assert.equal(pick([manual('en', { isDefault: true }), asr('en'), asr('fa')]), 'en');
  assert.equal(pick([manual('ar'), asr('fa')]), 'a.fa');
  // انتخاب کاربر همیشه مقدم است
  assert.equal(pickTrack([manual('ar'), manual('fa')], 'ar').id, 'ar');
});
