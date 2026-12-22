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

test('multilingual engines retain existing track selection and accept non-English tracks', () => {
  const a = loadContent({ expose: ['pickTrack', 'localTrackError'] });
  for (const engine of ['google', 'auto', 'gemini', 'bai', 'libre']) {
    a.state.settings.engine = engine;
    assert.equal(a.pickTrack([french, englishAuto], 'auto'), french);
    assert.equal(a.pickTrack([french, englishAuto], 'en-auto'), englishAuto);
    assert.equal(a.localTrackError(french), '');
  }
});
