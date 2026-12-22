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

  // certain: الگویی که در فارسیِ درست تقریباً دیده نمی‌شود و به‌تنهایی برای بازبینیِ
  // خروجی مستقیم مدل کافی است. بقیه جملهٔ درست را هم می‌گیرند («به شما نشان
  // می‌دهم»، «خیلی خیلی») و فقط امتیاز می‌دهند تا درخواست اضافه نفرستیم.
  const BROKEN_GRAMMAR = [
    // فعل صرف‌شده و بلافاصله مصدر: «نگه می‌دارد شکستن»
    {
      re: new RegExp(`(می${P}*|است|بود|شد)\\s+(شکستن|رفتن|آمدن|کردن|شدن|دادن|گرفتن|بودن|ساختن|دیدن)${E}`, 'u'),
      weight: 3,
      // فقط فعلِ «می‌…»؛ وگرنه «قدیمی شدن» و «قرار بود رفتن ما» هم گرفته می‌شوند
      certain: new RegExp(`(?<!${P})ن?می\\u200c${P}+\\s+(شکستن|رفتن|آمدن|کردن|شدن|دادن|گرفتن|بودن|ساختن|دیدن)${E}`, 'u'),
      label: 'مصدر بعد از فعل صرف‌شده'
    },
    // «را» بلافاصله پس از فعل صرف‌شده — مفعول بعد از فعل (ترتیب انگلیسی)
    {
      re: new RegExp(`می${P}+(د|ند|م|یم|ی|ید)\\s+را${E}`, 'u'),
      weight: 3,
      // «چیزی که می‌گوید را باور دارم» و «میزبانی را» درست‌اند
      certain: new RegExp(`^(?!.*${B}(?:که|هرچه|هرچی|آنچه|هرکه|هرکس)${E}).*(?<!${P})ن?می\\u200c${P}+(د|ند|م|یم|ی|ید)\\s+را${E}`, 'su'),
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
  /*
   * عبارت‌هایی که در انگلیسی منفی‌اند ولی ترجمهٔ طبیعی‌شان مثبت است:
   * «can't wait» = بی‌صبرانه منتظرم، «nothing but» = فقط.
   */
  const POSITIVE_IDIOMS = /\b(?:can't|cannot|can not) (?:wait (?:to|for|until)|help but)\b|\bnothing but\b|\bnot only\b/gi;

  /*
   * نفی در فارسی پیشوند «ن» روی خود فعل است، نه یک واژهٔ جدا: ندیدم، نرفت،
   * دست نزن، نیامده. پس ریشهٔ فعل‌های پرکاربرد لازم است؛ هر واژه‌ای که با «ن»
   * شروع شود منفی نیست (نگاه، نفر، نمونه).
   */
  const VERB_STEMS = [
    'کرد', 'کن', 'شد', 'شو', 'ش', 'بود', 'باش', 'داشت', 'دار', 'داد', 'ده', 'دید', 'بین', 'رفت', 'رو',
    'گفت', 'گو', 'گرفت', 'گیر', 'زد', 'زن', 'خورد', 'خور', 'خواست', 'خواه', 'خوا', 'خوابید', 'خواب',
    'خواند', 'خوان', 'خرید', 'خر', 'دانست', 'دان', 'دون', 'توانست', 'توان', 'تونست', 'تون', 'بایست', 'باید', 'رسید', 'رس',
    'ماند', 'مان', 'موند', 'مون', 'گذاشت', 'گذار', 'ذاشت', 'ذار', 'ساخت', 'ساز', 'شناخت', 'شناس',
    'فهمید', 'فهم', 'پرسید', 'پرس', 'ترسید', 'ترس', 'کشید', 'کش', 'برد', 'بر', 'بست', 'بند',
    'شکست', 'شکن', 'فروخت', 'فروش', 'فرستاد', 'فرست', 'نوشت', 'نویس', 'نشست', 'نشین', 'گذشت', 'گذر',
    'گشت', 'گرد', 'باخت', 'باز', 'پذیرفت', 'پذیر', 'پرداخت', 'پرداز', 'چسبید', 'چسب', 'سوخت', 'سوز',
    'شنید', 'شنو', 'مرد', 'میر', 'ریخت', 'ریز', 'پوشید', 'پوش', 'پیچید', 'پیچ', 'جنگید', 'جنگ', 'دوید', 'دو',
    'یامد', 'یا', 'یومد', 'یاورد', 'یاور', 'یار', 'یفتاد', 'یفت', 'ینداخت', 'ینداز', 'یاموخت', 'یاموز', 'یستاد', 'یست', 'ایستاد', 'ایست'
  ].sort((a, b) => b.length - a.length).join('|');
  const VERB_ENDING = '(?:\\u200c?(?:ام|ای|است|ایم|اید|اند|م|ی|د|ه|ن|یم|ید|ین|ند|ش|شون|شان))';
  // مرز آغاز لازم است: «خانه» به «نه» ختم می‌شود و «می‌نشیند» شامل «نشیند» است.
  // ویرگول و علامت سؤال فارسی در همان بازهٔ یونیکدند ولی حرف نیستند.
  const LETTER = '[\\u0620-\\u065F\\u066E-\\u06D3\\u06D5]';
  const NOT_NEGATED = '(?!(?:نمون(?!د)|نشان|نشین|نشست|نوشت|نویس|نرخ|نزد|نبرد(?!م|ی|ه|ن))' + LETTER + '*)';
  const PERSIAN_NEGATION = new RegExp(
    '(?<!' + LETTER + '|\\u200c)' + NOT_NEGATED + '(?:' + [
      'نمی',  // نمی‌رود، نمی رود
      '(?:بر|در|باز|وا|فرو)?\\u200c?ن(?:' + VERB_STEMS + ')' + VERB_ENDING + '{0,3}(?!' + LETTER + ')',
      '(?:نه|خیر)(?!' + LETTER + '|\\u200c)',
      '(?:نیست|نبود)' + VERB_ENDING + '{0,2}(?!' + LETTER + ')',
      'هرگز', 'هیچ', 'بدون', 'عدم', 'غیر', 'بی\\u200c',
      'نا(?:راحت|راضی|ممکن|معلوم|درست|موفق|مشخص|توان|پذیر|امید)'
    ].join('|') + ')', 'u');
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

  const NUMBER_WORDS = new Map(Object.entries({
    'صفر': 0, 'یک': 1, 'یه': 1, 'دو': 2, 'سه': 3, 'چهار': 4, 'چار': 4, 'پنج': 5, 'شش': 6, 'شیش': 6,
    'هفت': 7, 'هشت': 8, 'نه': 9, 'ده': 10, 'یازده': 11, 'دوازده': 12, 'سیزده': 13, 'چهارده': 14,
    'پانزده': 15, 'پونزده': 15, 'شانزده': 16, 'شونزده': 16, 'هفده': 17, 'هجده': 18, 'هیجده': 18, 'نوزده': 19,
    'بیست': 20, 'سی': 30, 'چهل': 40, 'پنجاه': 50, 'شصت': 60, 'هفتاد': 70, 'هشتاد': 80, 'نود': 90,
    'صد': 100, 'یکصد': 100, 'دویست': 200, 'سیصد': 300, 'چهارصد': 400, 'پانصد': 500, 'پونصد': 500,
    'ششصد': 600, 'هفتصد': 700, 'هشتصد': 800, 'نهصد': 900, 'نیم': 0.5,
    'اول': 1, 'اولین': 1, 'سوم': 3, 'سومین': 3
  }));
  const NUMBER_SCALES = new Map(Object.entries({
    'هزار': 1e3, 'میلیون': 1e6, 'میلیارد': 1e9, 'تریلیون': 1e12
  }));

  /** مقدار یک واژهٔ عددی: «پنج»، «دوتا»، «چهارم»، «دومین»؛ وگرنه undefined. */
  function numberWordValue(word) {
    if (NUMBER_WORDS.has(word)) return NUMBER_WORDS.get(word);
    const base = word.replace(/\u200c/g, '').replace(/(?:تایی|تا|مین|می|ام|م)$/, '');
    return NUMBER_WORDS.get(base);
  }

  /**
   * همهٔ عددهای متن فارسی، چه با رقم چه با حروف: «۲۰ هزار» هم ۲۰ است هم ۲۰۰۰۰
   * و «بیست و پنج» هم ۲۵ است هم ۲۰ و ۵. زیرنویس خوب عدد کوچک را با حروف می‌نویسد
   * و این حذف عدد نیست.
   */
  function persianNumberValues(text) {
    const values = normalizedNumbers(text).map(Number);
    const words = String(text || '')
      .replace(/[۰-۹٠-٩]/g, d => String(d.charCodeAt(0) - (d >= '۰' ? 0x06f0 : 0x0660)))
      .replace(/[٬,](?=\d{3}(?:\D|$))/g, '').replace(/٫/g, '.')
      .match(/\d+(?:\.\d+)?|[\u0620-\u065F\u066E-\u06D3\u06D5\u200c]+/g) || [];
    let total = 0, group = 0, parts = 0, joined = true;
    const flush = () => {
      if (parts > 1) values.push(total + group);
      total = 0; group = 0; parts = 0; joined = true;
    };
    for (const word of words) {
      if (word === 'و') { joined = true; continue; }
      const scale = NUMBER_SCALES.get(word);
      if (scale) {
        if (parts > 1 && group) values.push(group);
        if (parts && group) { total += group * scale; } else { flush(); total = scale; values.push(scale); }
        group = 0; parts++; joined = false;
        continue;
      }
      const digits = /^\d/.test(word);
      const value = digits ? Number(word) : numberWordValue(word);
      if (value === undefined) { flush(); continue; }
      if (!joined) flush();
      if (!digits) values.push(value);
      group += value; parts++; joined = false;
    }
    flush();
    return values;
  }

  function missingNumbers(source, target) {
    const remaining = persianNumberValues(target);
    return normalizedNumbers(source).filter(number => {
      const index = remaining.indexOf(Number(number));
      if (index < 0) return true;
      remaining.splice(index, 1);
      return false;
    });
  }

  function includesFolded(haystack, needle) {
    const fold = value => String(value || '').toLowerCase()
      .replace(/[يى]/g, 'ی').replace(/ك/g, 'ک')
      .replace(/[۰-۹٠-٩]/g, d => String(d.charCodeAt(0) - (d >= '۰' ? 0x06f0 : 0x0660)))
      .replace(/[\u200c\u200e\u200f]/g, ' ').replace(/\s+/g, ' ').trim();
    return fold(haystack).includes(fold(needle));
  }

  /**
   * ارزیابی کیفیت یک ترجمه.
   *
   * @param {string} source متن مبدأ (انگلیسی)
   * @param {string} target متن مقصد (فارسی)
   * @param {number} [confidence] امتیاز مدل، اگر موجود باشد
   * @returns {{score:number, reasons:string[], suspect:boolean, hard:boolean, brokenGrammar:boolean}}
   *   score هرچه بیشتر، مشکوک‌تر. آستانهٔ پیشنهادی: ۳
   */
  function assess(source, target, confidence, options = {}) {
    const src = String(source || '');
    const tgt = String(target || '');
    const reasons = [];
    let score = 0;
    let hard = false;

    if (!tgt.trim()) {
      return { score: 99, reasons: ['ترجمهٔ خالی'], suspect: true, hard: true, brokenGrammar: false };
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
    let brokenGrammar = false;
    for (const pattern of BROKEN_GRAMMAR) {
      if (pattern.re.test(tgt)) {
        if (pattern.certain && pattern.certain.test(tgt)) brokenGrammar = true;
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
    const negatable = src.replace(/’/g, "'").replace(POSITIVE_IDIOMS, ' ');
    if (SOURCE_NEGATION.test(negatable) && !PERSIAN_NEGATION.test(tgt)) {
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

    return { score, reasons: [...new Set(reasons)], suspect: score >= 3, hard, brokenGrammar };
  }

  const api = {
    assess, missingNumbers, normalizedNumbers, LITERAL_IDIOMS, BROKEN_GRAMMAR
  };
  root.PFSQuality = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
