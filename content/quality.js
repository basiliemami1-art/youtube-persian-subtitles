/**
 * quality.js — تشخیص ترجمهٔ بد بدون اتکا به confidence مدل
 *
 * چرا؟
 * ----
 * اندازه‌گیری واقعی نشان داد confidence به‌تنهایی کافی نیست. این جمله را
 * مدل با اطمینان بسیار بالا (conf = -0.011) تولید کرد و کاملاً غلط است:
 *
 *   «کد خود را نگه می‌دارد شکستن هر بار که شما آن را راه اندازی
 *    و سپس این ویدیو به شما مقدار زیادی از درد را نجات دهد»
 *
 * مدل وقتی ساختار جمله را اشتباه می‌فهمد، با اطمینان اشتباه می‌کند. پس
 * یک لایهٔ دوم لازم است که به **خودِ متن فارسی** نگاه کند، نه به احتمال مدل.
 *
 * این فایل نشانه‌های زبانیِ ترجمهٔ ماشینیِ خراب را می‌شمارد:
 *   • اصطلاح انگلیسی که کلمه‌به‌کلمه ترجمه شده («زیر کاپوت»، «زیر اتوبوس»)
 *   • ترتیب فعل شکسته («نگه می‌دارد شکستن»)
 *   • ضمیر ناسازگار («شما را ... نجات دهم»)
 *   • انگلیسیِ باقی‌مانده در خروجی
 *   • نسبت طول نامتعارف نسبت به متن مبدأ
 *
 * مستقل از DOM و chrome.* تا مستقیم با node تست شود.
 */
(function (root) {
  'use strict';

  /*
   * اصطلاحات انگلیسی و نشانهٔ ترجمهٔ تحت‌اللفظی‌شان در فارسی.
   * اگر اصطلاح در مبدأ باشد و الگوی تحت‌اللفظی در مقصد ظاهر شود،
   * یعنی مدل معنا را نگرفته است.
   */
  const LITERAL_IDIOMS = [
    { en: /\bunder the hood\b/i, fa: /زیر\s*(کاپوت|هود)|تحت\s*هود/ },
    { en: /\b(throw|throws|throwing|threw|thrown)\s+(me|him|her|us|them|\w+)\s+under the bus\b/i, fa: /زیر\s*اتوبوس/ },
    { en: /\bplay it by ear\b/i, fa: /با\s*گوش\s*باز/ },
    { en: /\bcost(s)?\s+(me|him|her|us|them)?\s*an arm and a leg\b/i, fa: /دست\s*و\s*(یه\s*)?پا/ },
    { en: /\bover (my|his|her|their) head\b/i, fa: /(بالای|روی|از)\s*(سر|ذهن)/ },
    { en: /\bpiece of cake\b/i, fa: /تکه\s*(ای\s*)?از\s*کیک|قطعه\s*کیک/ },
    { en: /\bbreak a leg\b/i, fa: /پا(یت)?\s*(را|رو)?\s*بشکن/ },
    { en: /\bhit the (sack|hay)\b/i, fa: /(کیسه|یونجه)\s*را?\s*بزن/ },
    { en: /\bunder the weather\b/i, fa: /زیر\s*(آب\s*و\s*هوا|هوا)/ },
    { en: /\bcut to the chase\b/i, fa: /تعقیب\s*(و\s*گریز)?\s*(را|رو)?\s*(قطع|ببر)/ },
    { en: /\bring a bell\b/i, fa: /زنگ\s*(را|رو)?\s*(بزن|به صدا)/ },
    { en: /\bon the ball\b/i, fa: /روی\s*توپ/ },
    { en: /\bbite the bullet\b/i, fa: /گلوله\s*(را|رو)?\s*گاز/ },
    { en: /\bspill the beans\b/i, fa: /لوبیا/ },
    { en: /\bpull (my|your|his|her|their) leg\b/i, fa: /پا(ی\w*)?\s*(را|رو)?\s*بکش/ },
    { en: /\bin the same boat\b/i, fa: /(در|توی)\s*(همان|همون)\s*قایق/ },
    { en: /\bhang in there\b/i, fa: /(آنجا|اونجا)\s*آویزان/ },
    { en: /\bwrap (it|this) up\b/i, fa: /(بپیچ|بسته\s*بندی)/ },
    { en: /\breach out\b/i, fa: /دست\s*(دراز|بیرون)/ },
    { en: /\bdig (in|into)\b/i, fa: /(حفر|کندن|بکن)/ },
    { en: /\b(?:that['’]s|that is|this is)\s+(?:so\s+)?sick\b/i, fa: /مریض|بیمار/ },
    { en: /\bdeploy\b/i, fa: /گسترش|مستقر\s*کردن/ },
    { en: /\bsave you\b/i, fa: /نجات\s*ده(م|یم)/ }
  ];

  /*
   * الگوهای دستوریِ شکسته در فارسی. اینها نشانهٔ آن‌اند که مدل ترتیب
   * فعل یا ساختار جمله را از انگلیسی کپی کرده است.
   *
   * ⚠ نکتهٔ حیاتی: در regex جاوااسکریپت `\w` و `\b` فقط ASCII را می‌شناسند —
   * `/\w/.test('کد')` مقدار false می‌دهد و `/شکستن\b/` هرگز مطابقت نمی‌کند.
   * پس هیچ الگویی برای فارسی نباید از `\w` یا `\b` استفاده کند؛ به‌جای آن
   * از کلاسِ صریحِ نویسه‌های عربی‌ـفارسی (P) و مرزِ فاصله استفاده می‌کنیم.
   */
  const P = '[\\u0600-\\u06FF\\u200c]'; // حروف فارسی/عربی + نیم‌فاصله
  const B = '(?:^|\\s)';               // مرز آغاز کلمه
  const E = '(?=\\s|$|[.،؛!؟:])';      // مرز پایان کلمه

  const BROKEN_GRAMMAR = [
    // فعل صرف‌شده و بلافاصله مصدر: «نگه می‌دارد شکستن»
    {
      re: new RegExp(`(می${P}*|است|بود|شد)\\s+(شکستن|رفتن|آمدن|کردن|شدن|دادن|گرفتن|بودن|ساختن|دیدن)${E}`, 'u'),
      weight: 3,
      label: 'مصدر بعد از فعل صرف‌شده'
    },
    // «را» بلافاصله پس از فعل صرف‌شده — مفعول بعد از فعل (ترتیب انگلیسی)
    {
      re: new RegExp(`می${P}+(د|ند|م|یم|ی|ید)\\s+را${E}`, 'u'),
      weight: 3,
      label: 'مفعول بعد از فعل'
    },
    // ناسازگاری ضمیر: مخاطب «شما» ولی فعل اول‌شخص
    {
      re: new RegExp(`${B}شما${E}[^.!?]{0,60}?${B}${P}*(دهم|کنم|گیرم|سازم|روم|بینم|دارم)${E}`, 'u'),
      weight: 3,
      label: 'ناسازگاری ضمیر و فعل'
    },
    // «مقدار زیادی از X» به‌جای «خیلی X» — کپیِ «a lot of»
    {
      re: new RegExp(`مقدار\\s*زیادی\\s*از${E}`, 'u'),
      weight: 2,
      label: 'ترجمهٔ کلمه‌به‌کلمهٔ a lot of'
    },
    // «تعجب که» — فعل جا افتاده (wondered → «تعجب» بدون فعل)
    {
      re: new RegExp(`تعجب\\s+که${E}`, 'u'),
      weight: 2,
      label: 'فعل ناقص'
    },
    // تکرار بلافاصلهٔ یک کلمه: «چرخ چرخ»
    // وزن ۳ (یعنی به‌تنهایی کافی): تکرار بلافاصله تقریباً همیشه نشانهٔ
    // واگراییِ decoder است، نه فارسیِ درست. در آزمایش مدل ۷۹ مگابایتی
    // همین الگو به‌صورت «چرخ چرخ را دوباره دوباره دوباره» ظاهر شد.
    { re: /(?:^|\s)(\S{2,})\s+\1(?=\s|$|[.،؛!؟:])/u, weight: 3, label: 'تکرار کلمه' },
    // «این است که چگونه» — کپی «is how»
    {
      re: new RegExp(`این\\s*است\\s*که\\s*چگونه${E}`, 'u'),
      weight: 1,
      label: 'ساختار انگلیسی'
    },
    // حرف اضافهٔ آویزان در انتها
    {
      re: new RegExp(`\\s(از|به|با|در|برای|روی|تا|که)\\s*$`, 'u'),
      weight: 2,
      label: 'جملهٔ ناتمام'
    }
  ];

  /** حروف فارسی/عربی */
  const RE_PERSIAN = /[\u0600-\u06FF]/;
  /** کلمهٔ لاتین سه‌حرفی به بالا (نام خاص و اصطلاح فنی مجازند، ولی نه جمله) */
  const RE_LATIN_WORD = /[A-Za-z]{3,}/g;
  const TECHNICAL_LATIN = new Set([
    'HTTP', 'HTTPS', 'API', 'JSON', 'XML', 'HTML', 'CSS', 'SQL', 'URL', 'CPU',
    'GPU', 'RAM', 'SDK', 'CLI', 'UTF', 'ASCII', 'SSH', 'TCP', 'UDP', 'DNS',
    'REST', 'GRAPHQL', 'JS', 'TS', 'UI', 'UX'
  ]);
  const SOURCE_NEGATION = /\b(?:not|never|no|none|nothing|nobody|nowhere|neither|without|cannot|can't|won't|wouldn't|shouldn't|couldn't|mustn't|isn't|aren't|wasn't|weren't|don't|doesn't|didn't|hasn't|haven't|hadn't)\b/i;
  const PERSIAN_NEGATION = /(?:نمی|نمی‌|نشد|نشده|نکن|نکرد|ندار|نداشت|نخواهد|نباید|نیست|نبود|هرگز|هیچ|بدون|نه(?:\s|$)|نمی‌توان|نمی‌توان)/u;
  const ENGLISH_GLUE_WORDS = new Set([
    'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'to', 'of', 'and',
    'or', 'for', 'with', 'this', 'that', 'these', 'those', 'you', 'we', 'they',
    'it', 'from', 'in', 'on', 'at', 'as', 'but', 'not'
  ]);

  function normalizedNumbers(text) {
    return String(text || '')
      .replace(/[۰-۹٠-٩]/g, digit => String(
        digit.charCodeAt(0) - (digit >= '۰' ? 0x06f0 : 0x0660)
      ))
      .replace(/[٬,](?=\d{3}(?:\D|$))/g, '')
      .replace(/٫/g, '.')
      .match(/\d+(?:\.\d+)?/g) || [];
  }

  function missingNumbers(source, target) {
    const remaining = normalizedNumbers(target);
    return normalizedNumbers(source).filter(number => {
      const index = remaining.indexOf(number);
      if (index < 0) return true;
      remaining.splice(index, 1);
      return false;
    });
  }

  function includesFolded(haystack, needle) {
    const fold = value => String(value || '').toLowerCase()
      .replace(/[يى]/g, 'ی').replace(/ك/g, 'ک')
      .replace(/[\u200c\u200e\u200f]/g, ' ').replace(/\s+/g, ' ').trim();
    return fold(haystack).includes(fold(needle));
  }

  /**
   * ارزیابی کیفیت یک ترجمه.
   *
   * @param {string} source متن مبدأ (انگلیسی)
   * @param {string} target متن مقصد (فارسی)
   * @param {number} [confidence] امتیاز مدل، اگر موجود باشد
   * @returns {{score:number, reasons:string[], suspect:boolean}}
   *   score هرچه بیشتر، مشکوک‌تر. آستانهٔ پیشنهادی: ۳
   */
  function assess(source, target, confidence, options = {}) {
    const src = String(source || '');
    const tgt = String(target || '');
    const reasons = [];
    let score = 0;
    let hard = false;

    if (!tgt.trim()) {
      return { score: 99, reasons: ['ترجمهٔ خالی'], suspect: true, hard: true };
    }

    // --- ۱. اصطلاح تحت‌اللفظی
    for (const idiom of LITERAL_IDIOMS) {
      if (idiom.en.test(src) && idiom.fa.test(tgt)) {
        score += 4;
        reasons.push('اصطلاح تحت‌اللفظی');
        break; // یک‌بار کافی است
      }
    }

    // --- ۲. دستور شکسته
    for (const pattern of BROKEN_GRAMMAR) {
      if (pattern.re.test(tgt)) {
        score += pattern.weight;
        reasons.push(pattern.label || 'ساختار جمله شکسته');
      }
    }

    // --- ۳. انگلیسیِ ترجمه‌نشده
    const latin = (tgt.match(RE_LATIN_WORD) || []).filter(word => {
      if (TECHNICAL_LATIN.has(word.toUpperCase())) return false;
      // نام خاص یا نام محصولی که عیناً در مبدأ بوده، انگلیسیِ جامانده نیست.
      if (src.includes(word) && /^[A-Z][A-Za-z0-9.+#-]*$/.test(word)) return false;
      return true;
    });
    if (latin.length >= 3 && latin.some(word => ENGLISH_GLUE_WORDS.has(word.toLowerCase()))) {
      score += 3;
      reasons.push('انگلیسی ترجمه‌نشده');
    }

    // --- ۴. اصلاً فارسی نیست
    if (!RE_PERSIAN.test(tgt)) {
      score += 5;
      reasons.push('خروجی فارسی نیست');
      hard = true;
    }

    // --- ۵. قیود معنایی قطعی: عدد، نفی و واژه‌نامهٔ شخصی
    const lostNumbers = missingNumbers(src, tgt);
    if (lostNumbers.length) {
      score += 3;
      hard = true;
      reasons.push('عدد یا مقدار حذف/تغییر کرده');
    }
    if (SOURCE_NEGATION.test(src) && !PERSIAN_NEGATION.test(tgt)) {
      score += 3;
      hard = true;
      reasons.push('نفی جمله حفظ نشده');
    }
    for (const item of Array.isArray(options.manualGlossary) ? options.manualGlossary : []) {
      if (!item || !item.term || !item.fa) continue;
      if (includesFolded(src, item.term) && !includesFolded(tgt, item.fa)) {
        score += 3;
        hard = true;
        reasons.push('واژه‌نامهٔ شخصی رعایت نشده');
        break;
      }
    }

    // --- ۶. نسبت طول غیرعادی
    // فارسی معمولاً ۰٫۸ تا ۱٫۶ برابر انگلیسی است. خارج از این بازه یعنی
    // یا چیزی جا افتاده یا مدل حرف اضافه تولید کرده.
    const srcWords = (src.trim().match(/\S+/g) || []).length;
    const tgtWords = (tgt.trim().match(/\S+/g) || []).length;
    if (srcWords >= 5) {
      const ratio = tgtWords / srcWords;
      if (ratio < 0.5) {
        score += 3;
        reasons.push('ترجمه ناقص است');
      } else if (ratio > 2.2) {
        score += 2;
        reasons.push('ترجمه پرگو/تکراری');
      }
    }

    // --- ۷. confidence به‌عنوان سیگنال کمکی، نه تنها معیار
    const gate = Number.isFinite(options.confidenceGate) ? options.confidenceGate : -0.09;
    const confidenceWeight = Number.isFinite(options.confidenceWeight) ? options.confidenceWeight : 2;
    if (typeof confidence === 'number' && confidence < gate) {
      score += confidenceWeight;
      reasons.push('اطمینان مدل پایین');
    }

    return { score, reasons: [...new Set(reasons)], suspect: score >= 3, hard };
  }

  const api = {
    assess, missingNumbers, normalizedNumbers, LITERAL_IDIOMS, BROKEN_GRAMMAR
  };
  root.PFSQuality = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
