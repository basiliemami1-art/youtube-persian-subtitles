/** تست‌های موتور Hugging Face Inference Providers؛ بدون درخواست شبکه‌ای واقعی. */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');

function load(respond) {
  const calls = [];
  const fetchImpl = (url, opts = {}) => {
    const call = {
      url: String(url),
      headers: opts.headers || {},
      body: opts.body ? JSON.parse(opts.body) : null
    };
    calls.push(call);
    return Promise.resolve(respond(call, calls.length));
  };
  const sandbox = {
    console, setTimeout, clearTimeout, AbortController,
    fetch: fetchImpl,
    chrome: { runtime: { onMessage: { addListener() {} } } }
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'background.js' });
  return { sandbox, calls };
}

function okResponse(payload) {
  return {
    ok: true,
    status: 200,
    json: () => Promise.resolve({
      choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(payload) } }]
    })
  };
}

function errResponse(status, message) {
  return {
    ok: false,
    status,
    json: () => Promise.resolve({ error: { message } })
  };
}

const BASE_MSG = {
  engine: 'huggingface',
  huggingfaceApiKey: 'hf_test_token',
  huggingfaceModel: 'Qwen/Qwen2.5-7B-Instruct-1M',
  sourceLang: 'en',
  targetLang: 'fa'
};

test('ترجمه به endpoint رسمی Chat Completions هاجینگ‌فیس می‌رود', async () => {
  const { sandbox, calls } = load(() => okResponse({ translations: ['سلام'] }));
  const out = await sandbox.handleTranslateBatch({ ...BASE_MSG, texts: ['hello'] });

  assert.strictEqual(calls[0].url, 'https://router.huggingface.co/v1/chat/completions');
  assert.strictEqual(calls[0].headers.authorization, 'Bearer hf_test_token');
  assert.strictEqual(calls[0].body.model, BASE_MSG.huggingfaceModel);
  assert.deepStrictEqual([...out], ['سلام']);
});

test('توکن خالی پیش از درخواست شبکه‌ای رد می‌شود', async () => {
  const { sandbox, calls } = load(() => okResponse({ translations: ['سلام'] }));
  await assert.rejects(
    sandbox.handleTranslateBatch({ ...BASE_MSG, texts: ['hello'], huggingfaceApiKey: '' }),
    /توکن Hugging Face وارد نشده است/
  );
  assert.strictEqual(calls.length, 0);
});

test('مدل خالی پیام راهنما می‌دهد', async () => {
  const { sandbox, calls } = load(() => okResponse({ translations: ['سلام'] }));
  await assert.rejects(
    sandbox.handleTranslateBatch({ ...BASE_MSG, texts: ['hello'], huggingfaceModel: '' }),
    /مدل Hugging Face انتخاب نشده است/
  );
  assert.strictEqual(calls.length, 0);
});

test('اگر response_format پذیرفته نشود، درخواست بدون آن تکرار می‌شود', async () => {
  const { sandbox, calls } = load((call, n) => {
    if (n === 1) return errResponse(400, 'response_format not supported');
    return okResponse({ translations: ['سلام'] });
  });
  const out = await sandbox.handleTranslateBatch({ ...BASE_MSG, texts: ['hello'] });

  assert.strictEqual(calls.length, 2);
  assert.deepStrictEqual(calls[0].body.response_format, { type: 'json_object' });
  assert.strictEqual(calls[1].body.response_format, undefined);
  assert.deepStrictEqual([...out], ['سلام']);
});

test('۴۰۳ به خطای روشنِ مجوز مدل تبدیل می‌شود', async () => {
  const { sandbox } = load(() => errResponse(403, 'permission denied'));
  await assert.rejects(
    sandbox.handleTranslateBatch({ ...BASE_MSG, texts: ['hello'] }),
    /دسترسی به این مدل در Hugging Face مجاز نیست/
  );
});

test('فهرست مدل‌ها از /v1/models خوانده، یکتا و مرتب می‌شود', async () => {
  const { sandbox, calls } = load(() => ({
    ok: true,
    status: 200,
    json: () => Promise.resolve({
      object: 'list',
      data: [{ id: 'z/model' }, { id: 'a/model' }, { id: 'z/model' }]
    })
  }));
  const out = await sandbox.fetchHuggingFaceModels('hf_test_token');

  assert.strictEqual(calls[0].url, 'https://router.huggingface.co/v1/models');
  assert.strictEqual(calls[0].headers.authorization, 'Bearer hf_test_token');
  assert.deepStrictEqual([...out.models], ['a/model', 'z/model']);
});

test('توکن خالی برای فهرست مدل‌ها درخواست شبکه‌ای نمی‌زند', async () => {
  const { sandbox, calls } = load(() => errResponse(500, 'unused'));
  await assert.rejects(
    sandbox.fetchHuggingFaceModels(''), /اول توکن Hugging Face را وارد کنید/
  );
  assert.strictEqual(calls.length, 0);
});

test('واژه‌نامه هم از موتور Hugging Face استفاده می‌کند', async () => {
  const { sandbox, calls } = load(() => okResponse({
    topic: 'software tutorial',
    register: 'casual',
    glossary: [{ term: 'deploy', fa: 'منتشر کردن' }]
  }));
  const out = await sandbox.handleBuildGlossary({
    ...BASE_MSG, sample: 'deploy the application'
  });

  assert.strictEqual(calls[0].url, 'https://router.huggingface.co/v1/chat/completions');
  assert.strictEqual(out.topic, 'software tutorial');
});
