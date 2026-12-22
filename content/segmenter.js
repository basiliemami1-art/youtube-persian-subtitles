/**
 * segmenter.js — مرزبندی جمله و پخش ترجمه روی تکه‌های نمایش
 *
 * چرا این فایل وجود دارد؟
 * ------------------------
 * زیرنویس خودکار یوتیوب جمله را به تکه‌های ۳ تا ۵ کلمه‌ای می‌شکند و هیچ
 * نقطه‌گذاری هم ندارد:
 *
 *     so the thing that I really want to
 *     talk about today is how these models
 *
 * اگر هر تکه جدا ترجمه شود، مترجم فعل اصلی جمله را نمی‌بیند و خروجی
 * نیمه‌کاره و تحت‌اللفظی می‌شود (اندازه‌گیری واقعی: conf = -0.09).
 * وقتی همان محتوا به‌صورت یک جملهٔ کامل ترجمه شود، conf به -0.011
 * می‌رسد — یعنی هشت برابر مطمئن‌تر — و ترجمه روان می‌شود.
 *
 * راهکار: «ترجمه بلند، نمایش کوتاه».
 *   ۱. buildTranslationUnits: تکه‌های نمایش را به جملهٔ کامل می‌چسباند.
 *   ۲. ترجمه روی همان جملهٔ کامل انجام می‌شود.
 *   ۳. splitPersianAcross: ترجمهٔ فارسی را دوباره روی تکه‌های نمایش پخش
 *      می‌کند تا هماهنگی با صدا حفظ شود.
 *
 * این فایل عمداً از DOM و chrome.* مستقل است تا مستقیم با node تست شود.
 */
(function (root) {
  'use strict';

  // ------------------------------------------------------------ مرز جمله

  /** پایان جملهٔ صریح با نشانه‌گذاری (زیرنویس دستی). */
  const SENTENCE_END_RE = /[.!?…؟][”"'»)\]]?\s*$/;

  /**
   * کلماتی که در گفتار انگلیسی «شروع جملهٔ تازه» را نشان می‌دهند.
   *
   * زیرنویس خودکار نقطه ندارد، پس بدون این فهرست هیچ مرزی پیدا نمی‌شود.
   * فهرست عمداً **کوتاه** است: کلماتی مثل «actually»، «you»، «that» یا «how»
   * در وسط جمله هم زیاد می‌آیند و اگر مرز حساب شوند، جمله را دقیقاً همان‌جا
   * می‌شکنند که نباید. اینجا فقط کلماتی می‌آیند که تقریباً همیشه آغازگرند.
   */
  const DISCOURSE_STARTERS = new Set([
    'so', 'now', 'okay', 'ok', 'alright', 'anyway', 'however',
    'but', 'meanwhile', 'finally', 'firstly', 'secondly', 'lastly',
    'basically', 'honestly', 'obviously', 'thankfully', 'unfortunately'
  ]);

  /**
   * فعل‌های کمکی، حروف اضافه و کلمات ربطی که اگر تکه با آنها تمام شود،
   * جمله قطعاً ناتمام است و تکهٔ بعدی ادامهٔ همان جمله است.
   */
  const DANGLING_TAIL = new Set([
    // حرف تعریف و حرف اضافه
    'a', 'an', 'the', 'to', 'of', 'in', 'on', 'at', 'for', 'with', 'by',
    'from', 'into', 'about', 'over', 'under', 'through', 'between',
    'against', 'during', 'without', 'within', 'upon', 'onto', 'off',
    // فعل کمکی و ربطی
    'is', 'are', 'was', 'were', 'be', 'been', 'being', 'am',
    'do', 'does', 'did', 'has', 'have', 'had',
    'will', 'would', 'can', 'could', 'should', 'may', 'might', 'must',
    'shall', 'going', 'gonna', 'wanna',
    // ربط و موصول
    'and', 'or', 'but', 'nor', 'yet', 'so', 'that', 'which', 'who',
    'whom', 'whose', 'what', 'when', 'where', 'why', 'how', 'if',
    'than', 'then', 'as', 'because', 'while', 'since', 'unless',
    'whether', 'though', 'although',
    // ضمیر ملکی و اشاره (قبل از اسم می‌آیند)
    'my', 'your', 'his', 'her', 'its', 'our', 'their',
    'this', 'these', 'those', 'some', 'any', 'no', 'every', 'each',
    // قید و کمیت‌نما
    'very', 'really', 'just', 'not', 'more', 'most', 'less', 'much',
    'too', 'quite', 'rather', 'pretty', 'still', 'even', 'also',
    // فعل‌های پرکاربردی که مفعول می‌خواهند
    'want', 'wants', 'go', 'get', 'got', 'make', 'made', 'take',
    'takes', 'keep', 'keeps', 'let', 'lets', 'put', 'give', 'gives',
    'need', 'needs', 'try', 'tries', 'start', 'starts'
  ]);

  const lastWord = (text) => {
    const m = String(text).trim().toLowerCase().match(/([a-z']+)[^a-z']*$/);
    return m ? m[1] : '';
  };

  const firstWord = (text) => {
    const m = String(text).trim().toLowerCase().match(/^[^a-z']*([a-z']+)/);
    return m ? m[1] : '';
  };

  /** آیا متن با یک کلمهٔ آویزان تمام شده و قطعاً ادامه دارد؟ */
  function endsDangling(text) {
    return DANGLING_TAIL.has(lastWord(text));
  }

  /** آیا این تکه به‌احتمال زیاد جملهٔ تازه‌ای را شروع می‌کند؟ */
  function looksLikeNewSentence(text) {
    return DISCOURSE_STARTERS.has(firstWord(text));
  }

  // -------------------------------------------------- ساخت واحدهای ترجمه

  /**
   * تکه‌های نمایش را به «واحد ترجمه» (تقریباً یک جملهٔ کامل) می‌چسباند.
   *
   * خروجی: آرایه‌ای از { text, members }
   *   text    : متن کامل جمله که به مترجم داده می‌شود
   *   members : اندیس تکه‌های نمایشی که این جمله را تشکیل داده‌اند
   *
   * @param {Array<{text:string,start:number,end:number}>} cues تکه‌های نمایش
   * @param {{maxChars?:number, maxGapMs?:number}} [opts]
   */
  function buildTranslationUnits(cues, opts) {
    const maxChars = (opts && opts.maxChars) || 320;
    const maxGapMs = (opts && opts.maxGapMs) || 1600;
    // زیر این طول، مرزِ حدسی (کلمهٔ نشانه) نادیده گرفته می‌شود تا جمله‌های
    // واقعی وسط راه تکه نشوند.
    const minChars = (opts && opts.minChars) || 60;

    const units = [];
    let cur = null;

    const flush = () => { if (cur) { units.push(cur); cur = null; } };

    for (let i = 0; i < cues.length; i++) {
      const cue = cues[i];
      const text = String(cue.text || '').trim();
      if (!text) continue;

      if (!cur) {
        cur = { text, members: [i], start: cue.start, end: cue.end };
        continue;
      }

      const gap = cue.start - cur.end;
      const joinedLen = cur.text.length + 1 + text.length;

      // شرط‌های «باید ببندیم»
      const prevEnded = SENTENCE_END_RE.test(cur.text);
      const tooLong = joinedLen > maxChars;
      const longPause = gap > maxGapMs;

      // شرط «احتمالاً جملهٔ جدید» — فقط وقتی واحد فعلی جا افتاده باشد و
      // با کلمهٔ آویزان تمام نشده باشد.
      const guessedBoundary =
        cur.text.length >= minChars &&
        !endsDangling(cur.text) &&
        looksLikeNewSentence(text);

      if (prevEnded || tooLong || longPause || guessedBoundary) {
        flush();
        cur = { text, members: [i], start: cue.start, end: cue.end };
      } else {
        cur.text += ' ' + text;
        cur.members.push(i);
        cur.end = cue.end;
      }
    }
    flush();
    return units;
  }

  // -------------------------------------- دسته‌بندی برای نمایش مرحله‌ای

  /**
   * صف ترجمه را طوری دسته‌بندی می‌کند که دقیقاً پس از آماده‌شدن کسر اولیه،
   * یک مرز دسته داشته باشیم. ترجمه‌گر می‌تواند تا آن مرز صبر کند، نمایش را
   * فعال کند و سپس باقی دسته‌ها را در پس‌زمینه ادامه دهد.
   *
   * @returns {{batches:Array<Array<*>>, initialBatchCount:number, initialItemCount:number}}
   */
  function buildStreamingBatches(order, batchSize, initialFraction) {
    const items = Array.isArray(order) ? order : [];
    const size = Math.max(1, Math.floor(Number(batchSize) || 1));
    const fraction = Math.min(1, Math.max(0, Number(initialFraction) || 0));
    const initialItemCount = items.length
      ? Math.max(1, Math.ceil(items.length * fraction))
      : 0;

    const batches = [];
    let off = 0;
    let initialBatchCount = 0;
    while (off < items.length) {
      // اجازه نده یک دسته از مرز نمایش اولیه عبور کند؛ وگرنه «۲۰٪» ممکن است
      // با batch بزرگ عملاً ۲۵٪ یا ۴۰٪ شود.
      const phaseEnd = off < initialItemCount ? initialItemCount : items.length;
      const take = Math.min(size, phaseEnd - off);
      batches.push(items.slice(off, off + take));
      off += take;
      if (off <= initialItemCount) initialBatchCount = batches.length;
    }

    return { batches, initialBatchCount, initialItemCount };
  }

  // ------------------------------------------ پخش ترجمه روی تکه‌های نمایش

  /*
   * نقاط شکست طبیعی در فارسی. ترجیح می‌دهیم جمله را جایی ببریم که خواننده
   * مکث طبیعی دارد، نه وسط یک عبارت.
   */
  const BREAK_AFTER = ['،', '؛', '.', '!', '؟', ':', '…'];
  const BREAK_BEFORE = [
    'که', 'تا', 'اما', 'ولی', 'چون', 'زیرا', 'اگر', 'وقتی', 'پس',
    'یعنی', 'چراکه', 'درحالی', 'بنابراین', 'و'
  ];

  /**
   * امتیاز یک مرز بین دو کلمه؛ هرچه بیشتر، شکستن آنجا طبیعی‌تر.
   */
  function breakScore(words, index) {
    if (index <= 0 || index >= words.length) return -1;
    const prev = words[index - 1];
    const next = words[index];
    let score = 0;
    if (BREAK_AFTER.some((p) => prev.endsWith(p))) score += 10;
    if (BREAK_BEFORE.includes(next)) score += 4;
    // شکستن بعد از کلمهٔ خیلی کوتاه (حرف اضافه) نامطلوب است
    if (prev.length <= 2) score -= 3;
    return score;
  }

  /**
   * متن فارسیِ یک جمله را روی چند تکهٔ نمایش پخش می‌کند.
   *
   * سهم هر تکه متناسب با طول متن انگلیسی‌اش است (تقریب خوبی از زمان گفتار)،
   * و مرز نهایی به نزدیک‌ترین نقطهٔ شکستِ طبیعی جابه‌جا می‌شود.
   *
   * @param {string} fa متن فارسی کل جمله
   * @param {number[]} weights وزن هر تکه (طول متن مبدأ)
   * @returns {string[]} به تعداد weights، هرکدام بخشی از fa
   */
  function splitPersianAcross(fa, weights) {
    const text = String(fa || '').trim();
    const n = weights.length;
    if (n <= 1) return [text];
    if (!text) return new Array(n).fill('');

    const words = text.split(/\s+/).filter(Boolean);

    /*
     * وقتی کلمات کمتر از تکه‌ها باشند نمی‌توان به هر تکه یک کلمه داد.
     * قبلاً همه را در تکهٔ اول می‌گذاشتیم و بقیه خالی می‌ماند — نتیجه این
     * بود که صفحه چند ثانیه بدون زیرنویس می‌ماند. حالا به‌جای آن، همان متن
     * کوتاه روی تکه‌هایی که پوشش می‌دهد **تکرار** می‌شود تا بیننده همیشه
     * چیزی ببیند و متن با صدا هم‌زمان بماند.
     */
    if (words.length < n) {
      const out = new Array(n).fill('');
      if (words.length === 0) return out;
      // متن را به همان تعداد کلمه تقسیم و روی تکه‌ها گسترده می‌کنیم
      const per = Math.ceil(n / words.length);
      words.forEach((w, i) => {
        for (let k = i * per; k < Math.min((i + 1) * per, n); k++) out[k] = w;
      });
      // اگر جای خالی ماند، با آخرین کلمه پر شود
      for (let i = 0; i < n; i++) {
        if (!out[i]) out[i] = words[words.length - 1];
      }
      return out;
    }

    const totalWeight = weights.reduce((a, b) => a + b, 0) || n;

    // مرزهای ایده‌آل بر حسب اندیس کلمه
    const ideal = [];
    let acc = 0;
    for (let i = 0; i < n - 1; i++) {
      acc += weights[i];
      ideal.push(Math.round((acc / totalWeight) * words.length));
    }

    // هر مرز را در پنجره‌ای کوچک به بهترین نقطهٔ شکست می‌بریم
    const WINDOW = 3;
    const cuts = [];
    let lowBound = 1;
    for (let i = 0; i < ideal.length; i++) {
      const target = Math.min(Math.max(ideal[i], lowBound), words.length - 1);
      let best = target;
      let bestScore = breakScore(words, target);
      for (let d = 1; d <= WINDOW; d++) {
        for (const cand of [target - d, target + d]) {
          if (cand <= lowBound - 1 || cand >= words.length) continue;
          const s = breakScore(words, cand);
          // امتیاز برابر → به هدف نزدیک‌تر برنده است
          if (s > bestScore) { best = cand; bestScore = s; }
        }
      }
      cuts.push(best);
      lowBound = best + 1;
    }

    const out = [];
    let prev = 0;
    for (let i = 0; i < n; i++) {
      const end = i === n - 1 ? words.length : Math.max(prev, cuts[i]);
      out.push(words.slice(prev, end).join(' '));
      prev = end;
    }
    return out;
  }

  // ------------------------------------------------------------- خروجی

  const api = {
    SENTENCE_END_RE,
    buildTranslationUnits,
    buildStreamingBatches,
    splitPersianAcross,
    endsDangling,
    looksLikeNewSentence
  };

  root.PFSSegmenter = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
