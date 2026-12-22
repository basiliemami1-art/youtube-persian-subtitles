/**
 * نفی و عدد در فارسیِ طبیعی، در دو جهت: ترجمهٔ درست نباید رد شود (هر رد یک
 * درخواست اضافه از سهمیهٔ کاربر است) و ترجمهٔ غلط نباید قبول شود.
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const quality = require('../content/quality.js');

const CORRECT = [
  ["I didn't see him.","من او را ندیدم."],
  ["We didn't go there.","ما آنجا نرفتیم."],
  ["Don't touch that.","به آن دست نزن."],
  ["Don't worry about it.","نگرانش نباش."],
  ["I haven't slept.","نخوابیده‌ام."],
  ["She didn't say anything.","او چیزی نگفت."],
  ["It doesn't work.","کار نمی‌کند."],
  ["I can't wait to show you.","بی‌صبرانه منتظرم نشانتان بدهم."],
  ["There are 2 ways to do it.","دو راه برای انجامش هست."],
  ["Give me 5 minutes.","پنج دقیقه به من وقت بده."],
  ["It never happened.","هرگز اتفاق نیفتاد."],
  ["We won't stop.","متوقف نخواهیم شد."],
  ["I wouldn't do that.","من بودم این کار را نمی‌کردم."],
  ["He hasn't come yet.","هنوز نیامده."],
  ["Nothing changed.","چیزی عوض نشد."],
  ["This costs 20 dollars.","این ۲۰ دلار است."],
  ["You shouldn't have done it.","نباید این کار را می‌کردی."],
  ["I didn't know that.","این را نمی‌دانستم."],
  ["They didn't give me one.","به من یکی ندادند."],
  ["We don't want it.","آن را نمی‌خواهیم."],
  ["I don't think so.","فکر نکنم."],
  ["He didn't answer me.","جوابم را نداد."],
  ["They weren't ready.","آماده نبودند."],
  ["Don't be afraid.","نترس."],
  ["I couldn't find it.","پیدایش نکردم."],
  ["We haven't decided yet.","هنوز تصمیم نگرفته‌ایم."],
  ["Never give up.","هیچ‌وقت تسلیم نشو."],
  ["It isn't fair.","منصفانه نیست."],
  ["I won't tell anyone.","به کسی نمی‌گویم."],
  ["She didn't come.","او نیومد."],
  ["No problem.","مشکلی نیست."],
  ["Don't forget to subscribe.","یادتان نرود مشترک شوید."],
  ["He didn't bring it.","او آن را نیاورد."],
  ["I haven't read it.","آن را نخوانده‌ام."],
  ["Not bad.","بد نیست."],
  ["No, thanks.","نه، ممنون."],
  ["He wasn't listening.","گوش نمی‌داد."],
  ["Don't miss it.","از دستش ندهید."],
  ["I haven't heard from him.","ازش خبری ندارم."],
  ["It took 3 years.","سه سال طول کشید."],
  ["It has 25 parts.","بیست و پنج قسمت دارد."],
  ["About 20,000 people came.","حدود ۲۰ هزار نفر آمدند."],
  ["The 2nd one is better.","دومی بهتر است."],
  ["He is 12 years old.","دوازده سالش است."],
  ["It costs 1.5 million dollars.","یک و نیم میلیون دلار است."],
  ["In 2024 we grew 50%.","در سال ۲۰۲۴ پنجاه درصد رشد کردیم."],
  ["I have 2 dogs and 3 cats.","دو سگ و سه گربه دارم."],
  ["Chapter 4 is hard.","فصل چهارم سخت است."],
  ["100 people","صد نفر"],
  ["1,500 users","هزار و پانصد کاربر"],
  ["Not only fast but cheap.","هم سریع است هم ارزان."],
  ["I can’t wait to see it.","بی‌صبرانه منتظر دیدنش هستم."]
];
const WRONG = [
  ["I didn't see him.","من او را دیدم."],
  ["Don't touch that.","به آن دست بزن."],
  ["Do not look at the house.","به خانه نگاه کنید."],
  ["It is not a sample for two people.","این نمونه برای دو نفر است."],
  ["We never sleep here.","ما اینجا می‌خوابیم."],
  ["He isn't close.","او نزدیک است."],
  ["Don't write a letter.","نامه بنویس."],
  ["He is not a writer.","او نویسنده است."],
  ["Don't show the result.","نتیجه را نشان بده."],
  ["It is not new.","این نو است."],
  ["I can't wait here, it isn't safe.","اینجا منتظر می‌مانم، امن است."],
  ["She won't sit there.","او آنجا می‌نشیند."],
  ["Not the name.","نام را."],
  ["Don't draw a line.","نقشه را بکش."],
  ["Wait 5 minutes.","شش دقیقه صبر کن."],
  ["It has 25 parts.","بیست قسمت دارد."],
  ["I have 3 cats.","چند گربه دارم."],
  ["It is 9 o'clock.","ساعت هشت است."],
  ["20,000 people","۲۰ میلیون نفر"],
  ["Take 10 of them.","آن‌ها را بردار."],
  ["2 of 2 done","دو تا انجام شد"]
];

test('correct negation and numbers are accepted', () => {
  const flagged = CORRECT.filter(([en, fa]) => quality.assess(en, fa).hard);
  assert.deepEqual(flagged, []);
});

test('lost negation and changed numbers are still caught', () => {
  const missed = WRONG.filter(([en, fa]) => !quality.assess(en, fa).hard);
  assert.deepEqual(missed, []);
});

test('only grammar that is wrong on its own asks for a repair', () => {
  for (const fa of ['کد را نگه می‌دارد شکستن هر بار که اجرا شود', 'او می‌خورد را سیب']) {
    assert.equal(quality.assess('x', fa).brokenGrammar, true, fa);
  }
  for (const fa of ['قدیمی شدن ساختمان', 'میزبانی را دوست دارم', 'چیزی که می‌گوید را باور دارم',
    'هرچه می‌بینید را بنویسید', 'به شما نشان می‌دهم', 'خیلی خیلی خوب', 'قرار بود رفتن ما خوب باشد']) {
    assert.equal(quality.assess('x', fa).brokenGrammar, false, fa);
  }
});

/** background.js واقعی با quality.js واقعی و یک سرویس ساختگی. */
function direct(answers) {
  let listener, requests = 0;
  const root = path.join(__dirname, '..');
  const sandbox = {
    console, URL, TextEncoder, AbortController, clearTimeout,
    setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 5)),
    async fetch() {
      const text = answers[Math.min(requests++, answers.length - 1)];
      const body = { choices: [{ finish_reason: 'stop', message: {
        content: JSON.stringify({ translations: [{ id: 1, text }] }) } }] };
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => body, text: async () => JSON.stringify(body) };
    },
    chrome: { runtime: { onMessage: { addListener(fn) { listener = fn; } } },
      storage: { sync: { get: async () => ({}) },
        local: { get: async () => ({ deepseekApiKey: 'test' }), set: async () => {}, remove: async () => {} } } }
  };
  vm.createContext(sandbox);
  sandbox.importScripts = file => vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), sandbox);
  vm.runInContext(fs.readFileSync(path.join(root, 'background.js'), 'utf8'), sandbox);
  return {
    count: () => requests,
    translate: text => new Promise(resolve => listener({ type: 'TRANSLATE_BATCH', engine: 'deepseek',
      texts: [text], sourceLang: 'en', targetLang: 'fa' }, {}, resolve))
  };
}

test('direct translation repairs broken grammar once', async () => {
  const good = 'کد هر بار که اجرا می‌شود خراب می‌شود';
  const api = direct(['کد را نگه می‌دارد شکستن هر بار که اجرا شود', good]);
  const res = await api.translate('The code keeps breaking every time it runs');
  assert.equal(res.ok, true);
  assert.equal(res.translations[0], good);
  assert.equal(api.count(), 2);
});

test('direct translation spends no extra request on a correct negative', async () => {
  const api = direct(['من او را ندیدم.']);
  assert.equal((await api.translate("I didn't see him.")).translations[0], 'من او را ندیدم.');
  assert.equal(api.count(), 1);
});
