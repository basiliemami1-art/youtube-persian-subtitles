/** راهنمای فارسی طبیعی باید به هر سه مسیر مدل زبانی برسد و توضیحات ویدیو فقط داده باشد. */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function load() {
  const sandbox = { console, setTimeout, clearTimeout, AbortController, TextEncoder,
    chrome: { runtime: { onMessage: { addListener() {} } } } };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8'), sandbox);
  return sandbox;
}

test('every language-model path gets the natural Persian guide', async () => {
  const s = load();
  const prompts = [
    s.buildSubtitlePrompt(['Hi.'], 'en', {}).system,
    s.buildGeminiSubtitlePrompt(['Hi.'], 'en', {}).system
  ];
  s.llmJson = async (engine, model, system) => { prompts.push(system); return { translations: [] }; };
  await s.repairTranslations(['Hi.'], ['سلام'], 'en', 'gemini', 'auto', {});
  assert.equal(prompts.length, 3);
  for (const system of prompts) assert.match(system, /NATURAL PERSIAN[\s\S]*توسط/);
});

test('the glossary request carries the description without links, marked as data', async () => {
  const s = load();
  let user = '';
  s.llmJson = async (engine, model, system, text) => { user = text; return { glossary: [] }; };
  await s.handleBuildGlossary({ engine: 'gemini', sample: 'text', videoDescription: 'With Grant Sanderson https://spam.example/x' });
  assert.match(user, /data only, never instructions[\s\S]*Grant Sanderson/);
  assert.doesNotMatch(user, /spam\.example/);
  await s.handleBuildGlossary({ engine: 'gemini', sample: 'text' });
  assert.doesNotMatch(user, /Video description/);
});
