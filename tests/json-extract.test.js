/**
 * تست‌های استخراج JSON از پاسخ مدل.
 *
 * این‌ها ریشهٔ خطای «پاسخ … JSON معتبر نبود» را پوشش می‌دهند.
 *
 * پیش‌تر فقط دو حالت پذیرفته می‌شد: پاسخ کاملاً JSON خالص، یا پاسخی که
 * **تمامش** داخل یک حصار کد بود. ولی پارامتر response_format بومیِ OpenAI
 * است؛ وقتی درگاهی مثل AiHubMix همان درخواست را به مدل Anthropic می‌دهد،
 * عملاً نادیده می‌ماند و مدل ممکن است یک جملهٔ مقدمه بگذارد. آن وقت JSONِ
 * کاملاً درست، فقط به‌خاطر مقدمه دور ریخته می‌شد.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(
  path.join(__dirname, '..', 'background.js'), 'utf8'
);

function load() {
  const sandbox = {
    console, setTimeout, clearTimeout, AbortController,
    fetch: () => Promise.reject(new Error('نباید شبکه‌ای زده شود')),
    chrome: { runtime: { onMessage: { addListener() {} } } }
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'background.js' });
  return sandbox;
}

const sandbox = load();
const { extractJson, parseModelJson, firstBalancedJson } = sandbox;

const PAYLOAD = '{"translations":["سلام","خداحافظ"]}';
const expected = ['سلام', 'خداحافظ'];

function assertOk(input, msg) {
  const out = extractJson(input);
  assert.ok(out, 'چیزی برنگشت: ' + msg);
  assert.deepStrictEqual([...out.translations], expected, msg);
}

// ------------------------------------------------ حالت‌هایی که قبلاً کار می‌کرد

test('JSON خالص پارس می‌شود', () => {
  assertOk(PAYLOAD, 'خالص');
});

test('کل پاسخ داخل حصار کد پارس می‌شود', () => {
  assertOk('```json\n' + PAYLOAD + '\n```', 'حصار کامل');
});

test('حصار کد بدون برچسب زبان هم کار می‌کند', () => {
  assertOk('```\n' + PAYLOAD + '\n```', 'حصار بدون برچسب');
});

// ------------------------------------------------ حالت‌هایی که قبلاً می‌شکست

test('مقدمهٔ توضیحی پیش از JSON، دیگر پاسخ را دور نمی‌ریزد', () => {
  assertOk('در ادامه ترجمه‌ها آمده است:\n' + PAYLOAD, 'مقدمه + JSON');
});

test('مقدمه پیش از حصار کد', () => {
  assertOk('Here is the JSON you asked for:\n```json\n' + PAYLOAD + '\n```',
    'مقدمه + حصار');
});

test('موخره پس از JSON', () => {
  assertOk(PAYLOAD + '\n\nامیدوارم مفید باشد.', 'JSON + موخره');
});

test('مقدمه و موخره با هم', () => {
  assertOk('باشه:\n```json\n' + PAYLOAD + '\n```\nاگر سوالی بود بگو.',
    'مقدمه + حصار + موخره');
});

// ------------------------------------------------ درستیِ شمارشِ متوازن

test('آکولاد داخل رشتهٔ فارسی شمارش را به‌هم نمی‌زند', () => {
  const tricky = '{"translations":["متن با } آکولاد","و { دیگری"]}';
  const out = extractJson('توضیح:\n' + tricky);
  assert.deepStrictEqual([...out.translations], ['متن با } آکولاد', 'و { دیگری']);
});

test('گیومهٔ فرارداده‌شده داخل رشته درست رد می‌شود', () => {
  const tricky = '{"translations":["او گفت \\"سلام\\"","دوم"]}';
  const out = extractJson('پیش‌درآمد\n' + tricky);
  assert.deepStrictEqual([...out.translations], ['او گفت "سلام"', 'دوم']);
});

test('آرایهٔ سطح‌بالا هم استخراج می‌شود', () => {
  const out = extractJson('نتیجه:\n["یک","دو"]');
  assert.deepStrictEqual([...out], ['یک', 'دو']);
});

test('firstBalancedJson فقط اولین شیء کامل را برمی‌دارد', () => {
  const s = firstBalancedJson('x {"a":1} y {"b":2}');
  assert.strictEqual(s, '{"a":1}');
});

// ------------------------------------------------ شکست‌های واقعی

test('متن بدون هیچ JSON، undefined می‌دهد', () => {
  assert.strictEqual(extractJson('متأسفم، نمی‌توانم کمک کنم.'), undefined);
});

test('پاسخ خالی undefined می‌دهد', () => {
  assert.strictEqual(extractJson(''), undefined);
  assert.strictEqual(extractJson(null), undefined);
});

test('JSON ناتمام (بریده‌شده) undefined می‌دهد', () => {
  assert.strictEqual(
    extractJson('{"translations":["سلام","نیمه'), undefined
  );
});

// ------------------------------------------------ پیام‌های خطا

test('بریدگی به‌خاطر سقف توکن، پیام مخصوص خودش را دارد', () => {
  assert.throws(
    () => parseModelJson('{"translations":["نیمه', 'AiHubMix', 'length'),
    /ناتمام ماند \(به سقف توکن خورد\)/
  );
});

test('Gemini با MAX_TOKENS بزرگ هم همان پیام را می‌گیرد', () => {
  assert.throws(
    () => parseModelJson('{"tra', 'Gemini', 'MAX_TOKENS'),
    /ناتمام ماند \(به سقف توکن خورد\)/
  );
});

test('پاسخ نامعتبر، آغاز متن را در پیام نشان می‌دهد', () => {
  assert.throws(
    () => parseModelJson('{"translations": [ناقص و بدون گیومه', 'B.AI', 'stop'),
    /JSON معتبر نبود — آغاز پاسخ: \{"translations"/
  );
});

test('پیام خطای JSONِ خراب کوتاه می‌ماند و کل پاسخ را تف نمی‌کند', () => {
  const huge = '{"translations":["' + 'x'.repeat(5000);
  try {
    parseModelJson(huge, 'AiHubMix', 'stop');
    assert.fail('باید خطا می‌داد');
  } catch (e) {
    assert.ok(e.message.length < 250, 'پیام خیلی بلند: ' + e.message.length);
  }
});

test('پاسخ موفق هرگز خطا نمی‌دهد', () => {
  const out = parseModelJson('توضیح\n' + PAYLOAD, 'AiHubMix', 'stop');
  assert.deepStrictEqual([...out.translations], expected);
});

// ------------------- پیام خودِ سرویس (نه تلاش ناموفق برای JSON)

/*
 * برخی سرویس‌ها پیام سهمیه/امتناع را داخل پاسخ ۲۰۰ و به‌صورت متن ساده
 * برمی‌گردانند، نه به شکل خطای HTTP. گفتن «JSON معتبر نبود» آنجا گمراه‌کننده
 * است: کاربر دنبال باگ کد می‌گردد درحالی‌که باید همان پیام را بخواند.
 */

const QUOTA_MSG =
  'Sorry, to prevent abuse of free resources, accounts that have not been ' +
  'recharged can only try 10 times. You can increase the free quota after recharging.';

test('پیام سهمیهٔ سرویس عیناً نشان داده می‌شود، نه «JSON نبود»', () => {
  assert.throws(
    () => parseModelJson(QUOTA_MSG, 'AiHubMix', 'stop'),
    (e) => {
      assert.match(e.message, /به‌جای ترجمه این پیام را برگرداند/);
      assert.match(e.message, /free resources/);
      assert.ok(!/JSON معتبر نبود/.test(e.message), 'نباید برچسب JSON بخورد');
      return true;
    }
  );
});

test('پیام سرویس کامل می‌آید و وسطش بریده نمی‌شود', () => {
  try {
    parseModelJson(QUOTA_MSG, 'AiHubMix', 'stop');
    assert.fail('باید خطا می‌داد');
  } catch (e) {
    // سقف ۳۰۰ نویسه است و این پیام کوتاه‌تر است، پس باید کامل بیاید
    assert.match(e.message, /after recharging\./);
  }
});

test('امتناع مدل هم همان مسیر را می‌رود', () => {
  assert.throws(
    () => parseModelJson('I cannot help with that request.', 'B.AI', 'stop'),
    /به‌جای ترجمه این پیام را برگرداند: I cannot help/
  );
});

test('متنی که آثار JSON دارد، همچنان «JSON معتبر نبود» می‌گیرد', () => {
  // اینجا واقعاً تلاشِ ناموفق برای JSON بوده، پس برچسب درست همان است
  assert.throws(
    () => parseModelJson('{"translations":[«ناقص', 'AiHubMix', 'stop'),
    /JSON معتبر نبود/
  );
});

test('پیام سرویسِ خیلی بلند هم کوتاه می‌شود', () => {
  try {
    parseModelJson('x'.repeat(5000), 'AiHubMix', 'stop');
    assert.fail('باید خطا می‌داد');
  } catch (e) {
    assert.ok(e.message.length < 400, 'پیام خیلی بلند: ' + e.message.length);
    assert.match(e.message, /…$/, 'باید با سه‌نقطه تمام شود');
  }
});
