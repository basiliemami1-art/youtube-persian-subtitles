/**
 * text-utils.js — ابزارهای مشترکِ متن، هم در سرویس‌ورکر (importScripts) و هم در
 * content script (فهرست js در manifest) و هم در تست‌های Node (require).
 *
 *   normalizePersian(text) — یکدست‌سازیِ قطعیِ نگارش فارسی پس از ترجمه.
 *   minDisplayMs(text)     — حداقل زمانِ لازم برای خواندنِ یک زیرنویس.
 *
 * چرا یکدست‌سازی جدا از پرامپت؟ مدل‌ها و مترجم گوگل همیشه قواعد نگارش را رعایت
 * نمی‌کنند («ي» عربی، «می رود»، «?» لاتین). این قواعد ارزان و قطعی‌اند و عمداً
 * محافظه‌کارانه نوشته شده‌اند: فقط جایی تغییر می‌دهند که خطای اشتباه‌گرفتن تقریباً
 * صفر است (مثلاً «ها»ی تنها را نمی‌چسبانند چون در محاوره ادات تأکید هم هست).
 */
(function (root) {
  'use strict';

  const ZWNJ = '‌';
  // حروف فارسی/عربی (بدون ارقام و علائم)
  const FA = 'ء-غف-يٮ-ۓەۺ-ۼۿ';
  const FA_LETTER = new RegExp(`[${FA}]`);
  const LATIN_LETTER = /[A-Za-z]/;
  const PERSIAN_DIGITS = '۰۱۲۳۴۵۶۷۸۹';

  // پسوندهای جمع که با نیم‌فاصله می‌چسبند. «ها» و «های» تنها عمداً نیستند:
  // «ها» در محاوره ادات تأکید است («بیا ها») و «های» گاهی سلام است.
  const PLURAL_SUFFIXES = ['هایی', 'هایم', 'هایت', 'هایش', 'هایمان', 'هایتان', 'هایشان'];

  /** ارقام ← فارسی؛ جداکنندهٔ هزارگان «٬» و اعشار «٫» (فقط بینِ دو رقم). */
  function toPersianDigits(s) {
    return s
      .replace(/(\d),(?=\d{3}\b)/g, '$1٬')
      .replace(/(\d)\.(?=\d)/g, '$1٫')
      .replace(/[0-9]/g, (d) => PERSIAN_DIGITS[+d]);
  }

  /**
   * ارقام لاتین فقط وقتی فارسی می‌شوند که بخشی از نام یا کد لاتین نباشند:
   * «Windows 11» و «MP3» و «COVID-19» و نشانی‌ها دست‌نخورده می‌مانند.
   */
  function convertDigits(text) {
    const tokens = text.split(/(\s+)/);
    let prevWord = '';
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok || /^\s+$/.test(tok)) continue;
      const hasDigit = /[0-9]/.test(tok);
      const latinAround = LATIN_LETTER.test(tok) || /^[A-Za-z][\w.+-]*$/.test(prevWord);
      const looksTechnical = /[/@\\_]|^v\d|^\d+(\.\d+){2,}/i.test(tok);
      if (hasDigit && !latinAround && !looksTechnical) tokens[i] = toPersianDigits(tok);
      prevWord = tok;
    }
    return tokens.join('');
  }

  function normalizePersian(input) {
    if (typeof input !== 'string') return input;
    let s = input;
    // فقط متنی که حرف فارسی دارد دست می‌خورد (خط تماماً لاتین، مثلاً نام برند، همان می‌ماند)
    if (!FA_LETTER.test(s)) return s.trim();

    // ۱. حروف و ارقام عربی ← فارسی
    s = s
      .replace(/ك/g, 'ک') // ك ← ک
      .replace(/[يى]/g, 'ی') // ي ى ← ی
      .replace(/[٠-٩]/g, (d) => PERSIAN_DIGITS[d.charCodeAt(0) - 0x0660]);

    // ۲. فاصله‌ها: یکی‌کردن، و حذف فاصلهٔ کنار نیم‌فاصله
    s = s.replace(/[ \t ]+/g, ' ').replace(/ ?‌+ ?/g, ZWNJ).trim();

    // ۳. نیم‌فاصله: پیشوند فعلی «می/نمی» و پسوندهای امنِ جمع و صفت عالی
    s = s.replace(new RegExp(`(^|[\\s«(])(ن?می) (?=[${FA}])`, 'g'), `$1$2${ZWNJ}`);
    const suffixes = PLURAL_SUFFIXES.concat(['ترین', 'ترینِ']).join('|');
    s = s.replace(
      new RegExp(`([${FA}]) (${suffixes})(?=$|[\\s،؛؟!.:»)])`, 'g'),
      `$1${ZWNJ}$2`
    );

    // ۴. نشانه‌گذاری لاتین کنار حرف فارسی ← فارسی (نه داخل عدد مثل 1,000)
    s = s
      .replace(new RegExp(`([${FA}${ZWNJ}»)]) ?,`, 'g'), '$1،')
      .replace(new RegExp(`([${FA}»)]) ?;`, 'g'), '$1؛')
      .replace(new RegExp(`([${FA}»)]) ?\\?`, 'g'), '$1؟');
    // گیومهٔ لاتین دور متن فارسی ← «»
    s = s.replace(new RegExp(`"([^"]*[${FA}][^"]*)"`, 'g'), '«$1»');

    // ۵. فاصلهٔ علائم: بدون فاصله پیش از ، ؛ ؟ ! . : و یک فاصله پس از ، ؛ ؟
    s = s.replace(/ +([،؛؟!:.»)])/g, '$1').replace(/([«(]) +/g, '$1');
    s = s.replace(/([،؛؟])(?=[^\s.،؛؟!»)\d۰-۹])/g, '$1 ');

    // ۶. ارقام
    s = convertDigits(s);

    return s.replace(/ {2,}/g, ' ').trim();
  }

  /*
   * سرعت خواندن: راهنماهای حرفه‌ای زیرنویس برای بزرگسالان حدود ۱۵ تا ۱۷ نویسه در
   * ثانیه را توصیه می‌کنند؛ برای فارسیِ روی ویدیو ۱۵ کمی محتاطانه‌تر است.
   */
  const READING_CPS = 15;
  const MIN_DISPLAY_MS = 1200;
  const MAX_DISPLAY_MS = 7000;

  /** حداقل زمانی که زیرنویس باید روی صفحه بماند تا خوانده شود (میلی‌ثانیه). */
  function minDisplayMs(text) {
    const chars = String(text || '').replace(/\s+/g, ' ').trim().length;
    return Math.min(MAX_DISPLAY_MS, Math.max(MIN_DISPLAY_MS, Math.round((chars / READING_CPS) * 1000)));
  }

  const api = { normalizePersian, minDisplayMs, READING_CPS };
  root.PfsText = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
