/**
 * رفت‌وبرگشت کامل کش: content.js واقعی ← background.js واقعی ← content.js.
 *
 * تست‌های قبلی هر سمت را جدا می‌سنجیدند، پس حذف شدن فیلدها در سمت ذخیره
 * دیده نمی‌شد و زیرنویس بعد از رفرش تکه‌تکه نمایش داده می‌شد.
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const workflow = require('../content/workflow.js');
const { loadContent } = require('./content-harness.js');

const BACKGROUND = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');
const FA = 'چیزی که امروز واقعاً می‌خواهم درباره‌اش حرف بزنم این است که این مدل‌ها زیر فشار چطور کار می‌کنند.';
const cues = () => [
  { start: 0, end: 2000, text: 'so the thing that I really want to' },
  { start: 2000, end: 4000, text: 'talk about today is how these models' },
  { start: 4000, end: 6000, text: 'work under pressure.' }
];

function background(store) {
  let listener;
  const sandbox = {
    console, setTimeout, clearTimeout, AbortController, TextEncoder,
    fetch() { throw new Error('Unexpected network'); },
    chrome: {
      runtime: { onMessage: { addListener(fn) { listener = fn; } } },
      storage: { local: {
        async get(key) { return key in store ? { [key]: structuredClone(store[key]) } : {}; },
        async set(data) { Object.assign(store, JSON.parse(JSON.stringify(data))); },
        async remove(keys) { for (const key of [keys].flat()) delete store[key]; }
      } }
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(BACKGROUND, sandbox);
  return msg => new Promise(resolve => listener(JSON.parse(JSON.stringify(msg)), {}, resolve));
}

function setup(store = {}) {
  const send = background(store);
  const page = loadContent({
    expose: ['applyUnit', 'checkpoint', 'loadCheckpoint', 'translationUnits'],
    onMessage: msg => (/^CACHE_/.test(msg.type) ? send(msg) : undefined)
  });
  page.state.cues = cues();
  return { page, store };
}

test('refreshing the page shows the same whole sentences and the same SRT', async () => {
  const { page, store } = setup();
  page.applyUnit(page.translationUnits()[0], FA, false);
  await page.checkpoint([0, 1, 2], page.state.generation);
  const before = workflow.toSrt(page.state.cues);
  const snapshot = JSON.stringify(page.state.cues);

  page.state.cues = cues();
  await page.loadCheckpoint(page.state.generation);
  assert.equal(JSON.stringify(page.state.cues), snapshot);
  assert.equal(workflow.toSrt(page.state.cues), before);

  // جمله یک بار ذخیره می‌شود، نه به تعداد خط‌ها
  const rows = store[page.state.cacheId].rows;
  assert.deepEqual(Object.values(rows).map(row => !!row.unitFa), [true, false, false]);
});

test('caches written before this fix are rejoined without translating again', async () => {
  const { page, store } = setup();
  page.applyUnit(page.translationUnits()[0], FA, false);
  await page.checkpoint([0, 1, 2], page.state.generation);
  for (const row of Object.values(store[page.state.cacheId].rows)) delete row.unitFa;

  page.state.cues = cues();
  await page.loadCheckpoint(page.state.generation);
  assert.equal(page.state.cues[0].unitFa, FA);
  assert.equal(page.state.cues[2].unitEnd, 6000);
});

test('old caches of a short sentence do not repeat its words', async () => {
  const { page, store } = setup();
  page.applyUnit(page.translationUnits()[0], 'بسیار خب', false);
  await page.checkpoint([0, 1, 2], page.state.generation);
  for (const row of Object.values(store[page.state.cacheId].rows)) delete row.unitFa;
  page.state.cues = cues();
  await page.loadCheckpoint(page.state.generation);
  assert.equal(page.state.cues[0].unitFa, 'بسیار خب');
});

test('a half-saved sentence is not treated as complete', async () => {
  const { page, store } = setup();
  page.applyUnit(page.translationUnits()[0], FA, false);
  await page.checkpoint([0, 1, 2], page.state.generation);
  delete store[page.state.cacheId].rows[2];
  page.state.cues = cues();
  await page.loadCheckpoint(page.state.generation);
  assert.equal(page.state.cues[0].unitFa, undefined);
  assert.equal(page.state.cues[2].fa, undefined);
});

test('the notification count in the page title does not change the cache key', async () => {
  const key = title => workflow.fingerprint('v', 't', cues(), {}, title);
  const base = await key('My video - YouTube');
  for (const title of ['(3) My video - YouTube', '(99+) My video - YouTube', '(۳) My video - YouTube']) {
    assert.equal(await key(title), base, title);
  }
  assert.notEqual(await key('Another video - YouTube'), base);
  assert.equal(workflow.stripNotificationCount('(Official) Song'), '(Official) Song');
  assert.equal(workflow.stripNotificationCount('Top (10) list'), 'Top (10) list');
});
