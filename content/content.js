/**
 * content.js — اسکریپت اصلی افزونه روی صفحات یوتیوب (دنیای ایزوله)
 *
 * جریان کار:
 *   1. از injected.js (دنیای صفحه) لیست ترک‌های زیرنویس ویدیوی فعلی را می‌گیرد.
 *   2. زیرنویس را با یکی از این راهبردها به‌دست می‌آورد (به‌ترتیب):
 *      الف) دانلود مستقیم baseUrl با fmt=json3 (و در صورت امکان tlang=fa تا خود
 *          یوتیوب ترجمه کند) — سریع‌ترین مسیر، ولی ممکن است یوتیوب به‌دلیل
 *          نبود POT token بدنه خالی برگرداند.
 *      ب) استفاده از پاسخ‌های شنودشده‌ی درخواست‌های timedtext خودِ پخش‌کننده
 *          (وقتی کاربر CC را روشن کرده باشد، injected.js آن‌ها را گزارش می‌دهد).
 *      ج) فعال‌سازی برنامه‌ایِ زیرنویس روی player تا خودش با token معتبر
 *          زیرنویس را دانلود کند؛ سپس شنود پاسخ و بازگرداندن حالت قبلی player.
 *   3. اگر متن به‌دست‌آمده فارسی نبود، دسته‌دسته به background.js می‌فرستد تا
 *      با سرویس ترجمه (گوگل یا LibreTranslate) فارسی شود.
 *   4. ترجمه کامل هر ویدیو در chrome.storage.local کش می‌شود.
 *   5. حلقه زمان‌بندی، خط مناسب را هماهنگ با زمان ویدیو در overlay نشان می‌دهد.
 *
 * ارتباط با popup از طریق chrome.runtime.onMessage (GET_STATE / SET_TRACK / RETRY).
 */
(() => {
  'use strict';

  // ---------------------------------------------------------------- ثابت‌ها

  const TARGET_LANG = 'fa';
  const BATCH_SIZE = 80; // تعداد خط زیرنویس در هر پیام ترجمه به background
  const BRIDGE_TIMEOUT_MS = 1500; // مهلت پاسخ injected.js
  const PLAYER_WAIT_TOTAL_MS = 20000; // حداکثر انتظار برای آماده‌شدن player
  const PLAYER_POLL_MS = 700;
  const CAPTURE_WAIT_MS = 8000; // حداکثر انتظار برای شنود پاسخ timedtext
  const TICK_MS = 80; // دوره حلقه همگام‌سازی نمایش (کوتاه، برای نمایش تدریجی دقیق)
  const CACHE_INDEX_KEY = 'pfsCacheIndex';
  const CACHE_MAX_VIDEOS = 30; // حداکثر ویدیوی کش‌شده در storage.local

  const REQ_EVENT = 'PFS_GET_PLAYER_DATA';
  const RES_EVENT = 'PFS_PLAYER_DATA';
  const TT_EVENT = 'PFS_TIMEDTEXT';
  const CMD_EVENT = 'PFS_PLAYER_COMMAND';
  const CMD_RESULT_EVENT = 'PFS_PLAYER_COMMAND_RESULT';

  const DEFAULT_SETTINGS = {
    enabled: true,
    fontSize: 22, // پیکسل
    showBackground: true,
    // پیش‌فرض خاموش: هر «جملهٔ کامل» یکجا و با محوشدگی نرم می‌آید تا معنی
    // یکجا درک شود (روشن کردنش کلمه‌به‌کلمه و همگام با گفتار نمایش می‌دهد)
    progressiveReveal: false,
    engine: 'gemini', // gemini | deepseek | claude | auto | google | libre
    libreUrl: 'https://libretranslate.com',
    // کلیدهای API این‌جا نیستند: در storage.local و فقط در دسترس background.js‌اند
    claudeModel: 'claude-opus-4-8', // claude-opus-4-8 | claude-sonnet-5 | claude-haiku-4-5
    // gemini-3.6-flash | gemini-2.5-flash | gemini-2.5-flash-lite
    geminiModel: 'gemini-3.6-flash',
    deepseekModel: 'deepseek-v4-flash', // deepseek-v4-flash | deepseek-v4-pro
    openrouterModel: 'anthropic/claude-opus-5'
  };

  const LLM_ENGINES = ['gemini', 'claude', 'deepseek', 'openrouter'];

  /*
   * ---- گروه‌بندی تکه‌های زیرنویس به «واحد معنایی» (نمایش در یک خط) ----
   *
   * نکتهٔ مهم برای هماهنگی با تصویر: زیرنویس‌های خودکار یوتیوب هیچ نقطه‌گذاری
   * ندارند، پس شرطِ «پایان جمله» برایشان فعال نمی‌شود و واحدها تا سقفِ زیر بزرگ
   * می‌شوند. چون کل واحد یکجا در لحظهٔ شروعش نمایش داده می‌شود، هر چه این سقف
   * بزرگ‌تر باشد، متنِ انتهای واحد زودتر از گفته‌شدنش روی صفحه می‌آید و حس
   * «ناهماهنگی با صدا» ایجاد می‌کند. پس سقف‌ها عمداً کوتاه نگه داشته شده‌اند تا
   * جلوافتادگی حداکثر حدود ۳ ثانیه بماند.
   */
  const GROUP_MAX_CHARS = 90; // سقف متن هر واحد
  const GROUP_MAX_DUR_MS = 3500; // حداکثر ماندن روی صفحه (و حداکثر جلوافتادگی)
  const GROUP_MAX_GAP_MS = 900; // مکث بیشتر از این = واحد جدید
  // پایان جمله در زبان‌های لاتین و فارسی/عربی (با احتساب گیومه/پرانتز بسته)
  const SENTENCE_END_RE = /[.!?…؟][”"'»)\]]?\s*$/;
  // کف اندازهٔ فونت هنگام کوچک‌کردنِ خودکار برای جا شدنِ جمله در دو خط (px)
  const MIN_SUBTITLE_FONT = 14;
  const MAX_SUBTITLE_LINES = 2; // استاندارد زیرنویس: حداکثر دو خط
  // فاصلهٔ کوتاهِ پیش از خط بعدی، تا زیرنویسِ ماندگار به خط بعدی نچسبد
  const LINGER_GAP_MS = 120;

  // ---- واژه‌نامه و زمینهٔ ویدیو (برای دقتِ بالاترِ ترجمه) ----
  const GLOSSARY_MAX_LINES = 220; // سقف خط‌های نمونه‌برداری‌شده از کل ویدیو
  const GLOSSARY_MAX_CHARS = 11000; // سقف کاراکترِ نمونه
  const PREV_CONTEXT_LINES = 3; // چند خطِ قبل به‌عنوان زمینهٔ پیوستگی
  const NEXT_CONTEXT_LINES = 3; // چند خطِ بعد (ادامهٔ جمله) به‌عنوان زمینه

  // ---- سرعت و پایداری ترجمه ----
  // دستهٔ اول کوچک است تا زیرنویسِ محلِ تماشا زود برسد؛ هم‌زمان با ساخت واژه‌نامه
  const FIRST_BATCH_SIZE = 8;
  // پس از این تعداد شکستِ پیاپی، سرویس احتمالاً از دسترس خارج است؛ ادامه نده
  const MAX_CONSECUTIVE_FAILURES = 3;
  const FAILED_RETRY_DELAY_MS = 4000; // مکث پیش از تلاش دوباره روی دسته‌های شکست‌خورده

  /*
   * موتورهای مدل‌زبانی چند خطِ پیوسته را با هم و با انسجام ترجمه می‌کنند.
   * دستهٔ ۲۵ خطی: هرچه دسته بزرگ‌تر باشد، احتمال اینکه مدل تعداد خط را اشتباه
   * برگرداند (هم‌ترازی به‌هم بخورد) بیشتر می‌شود؛ ۲۵ تعادلِ خوبِ زمینه/دقت است.
   */
  const llmBatchSize = () => 25;

  /**
   * آیا موتور فعلی کلید API لازم دارد و کلید خالی است؟ فقط «بله/نه» از background
   * پرسیده می‌شود؛ خودِ کلید هرگز به این اسکریپت (که روی صفحهٔ یوتیوب است) نمی‌آید.
   */
  async function missingApiKey() {
    if (!LLM_ENGINES.includes(state.settings.engine)) return false;
    try {
      const res = await chrome.runtime.sendMessage({ type: 'KEY_STATUS', engine: state.settings.engine });
      return !!(res && res.ok && !res.hasKey);
    } catch {
      return false; // اگر نشد پرسید، ترجمه خودش خطای «کلید وارد نشده» را برمی‌گرداند
    }
  }

  // ---------------------------------------------------------------- وضعیت

  const state = {
    generation: 0, // با هر اجرای جدید زیاد می‌شود؛ اجراهای قدیمی را باطل می‌کند
    settings: { ...DEFAULT_SETTINGS },
    videoId: null,
    tracks: [], // ترک‌های زیرنویس ویدیوی فعلی
    selectedTrackId: 'auto', // انتخاب کاربر از پاپ‌آپ
    activeTrack: null,
    cues: [], // [{start, end, text, fa}] بر حسب میلی‌ثانیه
    // زمینهٔ ویدیو برای دقتِ ترجمه: موضوع، لحن، و واژه‌نامهٔ اصطلاحات
    glossary: { topic: '', register: '', terms: [] },
    status: 'idle', // idle|waiting|fetching|translating|ready|no_captions|error|disabled
    statusDetail: '',
    progress: 0
  };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function setStatus(status, detail = '', progress = null) {
    state.status = status;
    state.statusDetail = detail;
    if (progress !== null) state.progress = progress;
  }

  // ------------------------------------------------- پل ارتباطی با صفحه

  function requestPlayerData() {
    return new Promise((resolve) => {
      const requestId = 'pfs_' + Math.random().toString(36).slice(2);
      const timer = setTimeout(() => {
        document.removeEventListener(RES_EVENT, onRes);
        resolve(null);
      }, BRIDGE_TIMEOUT_MS);

      function onRes(ev) {
        let data;
        try {
          data = JSON.parse(ev.detail);
        } catch {
          return;
        }
        if (!data || data.requestId !== requestId) return;
        clearTimeout(timer);
        document.removeEventListener(RES_EVENT, onRes);
        resolve(data);
      }

      document.addEventListener(RES_EVENT, onRes);
      document.dispatchEvent(new CustomEvent(REQ_EVENT, { detail: requestId }));
    });
  }

  /** فرمان فعال/غیرفعال‌سازی زیرنویس به player؛ نتیجه شامل captionsWereOn است. */
  function sendPlayerCommand(cmd) {
    return new Promise((resolve) => {
      const requestId = 'pfs_' + Math.random().toString(36).slice(2);
      const timer = setTimeout(() => {
        document.removeEventListener(CMD_RESULT_EVENT, onRes);
        resolve(null);
      }, BRIDGE_TIMEOUT_MS);

      function onRes(ev) {
        let data;
        try {
          data = JSON.parse(ev.detail);
        } catch {
          return;
        }
        if (!data || data.requestId !== requestId) return;
        clearTimeout(timer);
        document.removeEventListener(CMD_RESULT_EVENT, onRes);
        resolve(data);
      }

      document.addEventListener(CMD_RESULT_EVENT, onRes);
      document.dispatchEvent(
        new CustomEvent(CMD_EVENT, { detail: JSON.stringify({ ...cmd, requestId }) })
      );
    });
  }

  /**
   * تا زمانی که player داده‌ی ویدیوی فعلی (مطابق آدرس صفحه) را برگرداند صبر می‌کند.
   * اگر videoId درست باشد ولی ترکی نداشته باشد، بعد از چند تلاش همان را می‌پذیرد
   * (یعنی ویدیو واقعاً زیرنویس ندارد).
   */
  async function waitForPlayerData(expectedVideoId, gen) {
    const deadline = Date.now() + PLAYER_WAIT_TOTAL_MS;
    let matchedButEmpty = 0;
    let lastMatch = null;

    while (Date.now() < deadline) {
      if (gen !== state.generation) return null;
      const data = await requestPlayerData();
      if (data && data.videoId === expectedVideoId) {
        if (data.tracks.length) return data;
        lastMatch = data;
        matchedButEmpty++;
        if (matchedButEmpty >= 4) return lastMatch;
      }
      await sleep(PLAYER_POLL_MS);
    }
    return lastMatch;
  }

  // ------------------------------------- انبار پاسخ‌های شنودشده timedtext

  /** key: `${videoId}|${lang}|${tlang}` → بدنه JSON */
  const capturedTimedtext = new Map();

  document.addEventListener(TT_EVENT, (ev) => {
    let data;
    try {
      data = JSON.parse(ev.detail);
    } catch {
      return;
    }
    if (!data || !data.url || !data.body) return;
    let u;
    try {
      u = new URL(data.url, location.origin);
    } catch {
      return;
    }
    const v = u.searchParams.get('v') || '';
    const lang = (u.searchParams.get('lang') || '').toLowerCase();
    const tlang = (u.searchParams.get('tlang') || '').toLowerCase();
    if (!v) return;
    capturedTimedtext.set(`${v}|${lang}|${tlang}`, data.body);

    // اگر قبلاً به خطا خورده بودیم و حالا زیرنویس همین ویدیو از راه رسید،
    // خودکار دوباره تلاش کن (مثلاً وقتی کاربر CC را دستی روشن می‌کند)
    if (v === state.videoId && (state.status === 'error' || state.status === 'no_captions')) {
      run('timedtext-captured');
    }
  });

  /** جستجوی بدنه شنودشده؛ lang=null یعنی هر زبان مبدأ. */
  function findCaptured(videoId, lang, tlang) {
    const wantLang = lang === null ? null : (lang || '').toLowerCase().split('-')[0];
    const wantTlang = (tlang || '').toLowerCase();
    for (const [key, body] of capturedTimedtext) {
      const [v, l, tl] = key.split('|');
      if (v !== videoId || tl !== wantTlang) continue;
      if (wantLang === null || l.split('-')[0] === wantLang) return body;
    }
    return null;
  }

  async function waitForCapture(videoId, lang, tlang, gen) {
    const deadline = Date.now() + CAPTURE_WAIT_MS;
    while (Date.now() < deadline) {
      if (gen !== state.generation) return null;
      const body = findCaptured(videoId, lang, tlang);
      if (body) return body;
      await sleep(250);
    }
    return null;
  }

  // ------------------------------------------------- زیرنویس: انتخاب و پارس

  /** به هر ترک شناسه‌ی پایدار می‌دهد (vssId گاهی خالی است). */
  function normalizeTracks(tracks) {
    return tracks.map((t, i) => ({
      ...t,
      id: t.vssId || `${t.languageCode}:${t.kind}:${i}`
    }));
  }

  /** اولویت: انتخاب کاربر ← ترک دستی (غیر ASR) ← ترک خودکار. */
  function pickTrack(tracks, preferredId) {
    if (!tracks.length) return null;
    if (preferredId && preferredId !== 'auto') {
      const chosen = tracks.find((t) => t.id === preferredId);
      if (chosen) return chosen;
    }
    const manual = tracks.find((t) => t.kind !== 'asr');
    return manual || tracks[0];
  }

  /**
   * تبدیل JSON فرمت json3 یوتیوب به آرایه خط‌های زمان‌دار.
   * علاوه بر متن، زمان نسبی هر کلمه (wordOffsets، میلی‌ثانیه از شروع خط) هم
   * استخراج می‌شود — در زیرنویس‌های خودکار (ASR) هر seg یک tOffsetMs دارد و
   * همین امکانِ نمایش تدریجیِ هماهنگ با ریتم گفتار را فراهم می‌کند.
   */
  function parseJson3(data) {
    const cues = [];
    for (const ev of (data && data.events) || []) {
      if (!Array.isArray(ev.segs)) continue;
      const words = [];
      for (const seg of ev.segs) {
        const segText = (seg.utf8 || '').replace(/\s+/g, ' ').trim();
        if (!segText) continue;
        const off = typeof seg.tOffsetMs === 'number' ? seg.tOffsetMs : 0;
        for (const w of segText.split(' ')) words.push({ w, t: off });
      }
      if (!words.length) continue;
      cues.push({
        start: ev.tStartMs,
        end: ev.tStartMs + (ev.dDurMs || 4000),
        text: words.map((x) => x.w).join(' '),
        wordOffsets: words.map((x) => x.t),
        fa: null
      });
    }
    cues.sort((a, b) => a.start - b.start);

    // ادغام خط‌هایی که زمان شروع یکسان دارند
    const merged = [];
    for (const c of cues) {
      const prev = merged[merged.length - 1];
      if (prev && prev.start === c.start) {
        prev.text += ' ' + c.text;
        prev.wordOffsets = prev.wordOffsets.concat(c.wordOffsets);
        prev.end = Math.max(prev.end, c.end);
      } else {
        merged.push(c);
      }
    }
    // جلوگیری از هم‌پوشانی (در زیرنویس‌های خودکار رایج است) تا هر لحظه یک خط نمایش یابد
    for (let i = 0; i < merged.length - 1; i++) {
      merged[i].end = Math.min(merged[i].end, merged[i + 1].start);
    }
    return groupCues(merged);
  }

  /**
   * چسباندن تکه‌های کوتاه به «واحدِ معنایی» (تقریباً یک جملهٔ کامل ≈ دو خط).
   *
   * چرا؟ یوتیوب — به‌ویژه در زیرنویس خودکار — جمله را به تکه‌های ۳ تا ۵ کلمه‌ای
   * می‌شکند. اگر همان تکه‌ها ترجمه و نمایش داده شوند، هم ترجمه بی‌انسجام می‌شود
   * و هم بیننده معنی جمله را نمی‌گیرد. با ادغام تا مرزِ جمله، مدل یک جملهٔ کامل
   * را ترجمه می‌کند (فارسیِ به‌مراتب روان‌تر) و بیننده کل مفهوم را یکجا می‌خواند.
   *
   * زمان‌بندی کلمات (wordOffsets) هم با انتقال به مبدأ گروه حفظ می‌شود تا نمایش
   * تدریجی (در صورت روشن بودن) دقیق بماند.
   */
  function groupCues(cues) {
    const out = [];
    let cur = null;

    for (const c of cues) {
      if (!cur) {
        cur = { ...c, wordOffsets: c.wordOffsets.slice() };
        continue;
      }
      const gap = c.start - cur.end;
      const totalDur = c.end - cur.start;
      const joinedLen = cur.text.length + 1 + c.text.length;

      const canMerge =
        !SENTENCE_END_RE.test(cur.text) && // جملهٔ قبلی تمام نشده باشد
        gap <= GROUP_MAX_GAP_MS && // مکث طولانی = جملهٔ جدید
        joinedLen <= GROUP_MAX_CHARS && // بیشتر از دو خط نشود
        totalDur <= GROUP_MAX_DUR_MS; // زیادی روی صفحه نماند

      if (canMerge) {
        const shift = c.start - cur.start; // زمان کلمات نسبت به مبدأ گروه
        cur.text += ' ' + c.text;
        cur.wordOffsets = cur.wordOffsets.concat(c.wordOffsets.map((o) => o + shift));
        cur.end = c.end;
      } else {
        out.push(cur);
        cur = { ...c, wordOffsets: c.wordOffsets.slice() };
      }
    }
    if (cur) out.push(cur);
    return out;
  }

  /**
   * راهبرد الف: دانلود مستقیم زیرنویس با فرمت json3.
   * اگر withYtTranslate=true باشد tlang=fa اضافه می‌شود تا خود یوتیوب ترجمه کند.
   * در صورت هر خطا (از جمله بدنه خالی به‌دلیل POT token) به‌جای استثنا null
   * برمی‌گرداند تا راهبرد بعدی امتحان شود.
   */
  async function tryFetchCues(track, withYtTranslate) {
    try {
      const url = new URL(track.baseUrl, location.origin);
      url.searchParams.set('fmt', 'json3');
      if (withYtTranslate) url.searchParams.set('tlang', TARGET_LANG);

      const res = await fetch(url.toString(), { credentials: 'same-origin' });
      if (!res.ok) return null;
      const body = await res.text();
      if (!body || body[0] !== '{') return null;

      const cues = parseJson3(JSON.parse(body));
      return cues.length ? cues : null;
    } catch {
      return null;
    }
  }

  /**
   * راهبرد ب/ج: استفاده از پاسخ‌های شنودشده از درخواست‌های خود player؛ و اگر
   * هنوز چیزی شنود نشده، فعال‌سازی برنامه‌ای زیرنویس تا player خودش دانلود کند.
   * tlang='' یعنی متن اصلی؛ tlang='fa' یعنی ترجمه‌شده توسط یوتیوب.
   */
  async function captureCuesViaPlayer(videoId, track, tlang, gen) {
    const langFilter = tlang ? null : track.languageCode;

    let body = findCaptured(videoId, langFilter, tlang);
    if (!body) {
      // زیرنویس را برنامه‌ای فعال کن؛ زیرنویس بومی player موقتاً پنهان می‌شود
      const player = getPlayer();
      if (player) player.classList.add('pfs-hide-native');

      const actRes = await sendPlayerCommand({
        action: 'activate',
        languageCode: track.languageCode,
        translationLanguage: tlang || null
      });

      body = await waitForCapture(videoId, langFilter, tlang, gen);

      // بازگرداندن حالت قبلی: اگر CC قبلاً خاموش بود، دوباره خاموشش کن
      if (actRes && actRes.ok && !actRes.captionsWereOn) {
        await sendPlayerCommand({ action: 'deactivate' });
      }
      if (player) player.classList.remove('pfs-hide-native');
    }

    if (!body || gen !== state.generation) return null;
    try {
      const cues = parseJson3(JSON.parse(body));
      return cues.length ? cues : null;
    } catch {
      return null;
    }
  }

  /**
   * به‌دست‌آوردن خط‌های زیرنویس با همه راهبردها.
   * خروجی: { cues, persian } — persian=true یعنی متن همین حالا فارسی است.
   */
  async function obtainCues(videoId, track, gen) {
    const isPersianTrack = (track.languageCode || '').toLowerCase().startsWith('fa');
    const useYtTranslate =
      !isPersianTrack && state.settings.engine === 'auto' && track.isTranslatable;

    // --- راهبرد الف: دانلود مستقیم
    if (isPersianTrack) {
      const cues = await tryFetchCues(track, false);
      if (cues) return { cues, persian: true };
    } else if (useYtTranslate) {
      const cues = await tryFetchCues(track, true);
      if (cues) return { cues, persian: true };
    }
    if (gen !== state.generation) return null;
    let cues = await tryFetchCues(track, false);
    if (cues) return { cues, persian: isPersianTrack };
    if (gen !== state.generation) return null;

    // --- راهبرد ب/ج: شنود از پخش‌کننده
    setStatus('fetching', 'در حال دریافت زیرنویس از پخش‌کننده…');
    if (isPersianTrack || useYtTranslate) {
      cues = await captureCuesViaPlayer(videoId, track, isPersianTrack ? '' : TARGET_LANG, gen);
      if (cues) return { cues, persian: true };
      if (gen !== state.generation) return null;
    }
    cues = await captureCuesViaPlayer(videoId, track, '', gen);
    if (cues) return { cues, persian: isPersianTrack };
    return null;
  }

  // ------------------------------------------------- ترجمه

  /** پارامترهای موتور ترجمه که با هر پیام به background فرستاده می‌شوند. */
  function engineParams() {
    const s = state.settings;
    return {
      engine: s.engine,
      libreUrl: s.libreUrl,
      claudeModel: s.claudeModel,
      geminiModel: s.geminiModel,
      deepseekModel: s.deepseekModel,
      openrouterModel: s.openrouterModel
    };
  }

  const videoTitle = () => document.title.replace(/\s*-\s*YouTube\s*$/i, '').trim();

  /**
   * ساخت واژه‌نامه و تشخیص موضوع ویدیو — با **یک** درخواست.
   *
   * هم‌زمان با دستهٔ اولِ ترجمه اجرا می‌شود (نه پیش از آن) تا زیرنویس زودتر برسد؛
   * دسته‌های بعدی از واژه‌نامه استفاده می‌کنند.
   *
   * نمونهٔ رونوشت به‌صورت یکنواخت از کل ویدیو برداشته می‌شود (نه فقط ابتدای آن)
   * تا مدل تصویر درستی از موضوع و اصطلاحاتِ سراسر ویدیو داشته باشد.
   *
   * اگر این مرحله به هر دلیلی شکست بخورد، ترجمه بدون واژه‌نامه ادامه می‌یابد؛
   * یعنی هرگز مسیر اصلی را متوقف نمی‌کند (هیچ‌وقت استثنا پرتاب نمی‌کند).
   */
  async function buildGlossary(gen) {
    if (!LLM_ENGINES.includes(state.settings.engine)) return;

    // نمونه‌برداری یکنواخت از کل ویدیو تا سقف کاراکترِ تعیین‌شده
    const lines = state.cues.map((c) => c.text);
    const step = Math.max(1, Math.ceil(lines.length / GLOSSARY_MAX_LINES));
    const sampled = [];
    let chars = 0;
    for (let i = 0; i < lines.length; i += step) {
      if (chars + lines[i].length > GLOSSARY_MAX_CHARS) break;
      chars += lines[i].length;
      sampled.push(lines[i]);
    }
    if (!sampled.length) return;

    try {
      const res = await chrome.runtime.sendMessage({
        type: 'BUILD_GLOSSARY',
        sample: sampled.join('\n'),
        videoTitle: videoTitle(),
        ...engineParams()
      });
      if (gen !== state.generation) return;
      if (res && res.ok) {
        state.glossary = {
          topic: res.topic || '',
          register: res.register || '',
          terms: Array.isArray(res.glossary) ? res.glossary : []
        };
      }
    } catch {
      /* واژه‌نامه اختیاری است — ترجمه بدون آن ادامه می‌یابد */
    }
  }

  /** خط‌های «مبدأ → ترجمه» (یا فقط مبدأ، اگر هنوز ترجمه نشده) در بازهٔ [from, to). */
  function contextLines(from, to) {
    const out = [];
    for (let i = Math.max(0, from); i < Math.min(state.cues.length, to); i++) {
      const c = state.cues[i];
      out.push(c.fa ? `${c.text}  →  ${c.fa}` : c.text);
    }
    return out.join('\n');
  }

  /**
   * چند خطِ پیش از این دسته، به‌عنوان زمینهٔ فقط-خواندنی. مرزِ بین دسته‌ها را
   * هموار می‌کند تا ضمیر و ادامهٔ جمله در ابتدای هر دسته درست ترجمه شود.
   */
  const buildPrevContext = (firstIdx) => contextLines(firstIdx - PREV_CONTEXT_LINES, firstIdx);

  /**
   * چند خطِ پس از این دسته: زیرنویس خودکار جمله را وسط می‌شکند، پس خط آخرِ دسته
   * بدون دیدنِ ادامهٔ جمله درست ترجمه نمی‌شود.
   */
  const buildNextContext = (lastIdx) => contextLines(lastIdx + 1, lastIdx + 1 + NEXT_CONTEXT_LINES);

  /**
   * برنامهٔ دسته‌ها: فقط خط‌های ترجمه‌نشده، با شروع از موقعیت فعلی پخش.
   * هر دسته **پیوسته** است (خط‌های پشت‌سرهم)؛ پیش‌تر وقتی ترتیب از انتهای ویدیو
   * به ابتدایش برمی‌گشت، یک دسته می‌توانست خط‌های آخر و اول ویدیو را با هم داشته
   * باشد و زمینهٔ ترجمه بی‌معنا می‌شد.
   */
  function planBatches(nowMs) {
    const cues = state.cues;
    const pending = [];
    for (let i = 0; i < cues.length; i++) if (!cues[i].fa) pending.push(i);
    if (!pending.length) return [];

    let startIdx = cues.findIndex((c) => c.end > nowMs);
    if (startIdx < 0) startIdx = 0;
    const order = pending.filter((i) => i >= startIdx).concat(pending.filter((i) => i < startIdx));

    const isLLM = LLM_ENGINES.includes(state.settings.engine);
    const size = isLLM ? llmBatchSize() : BATCH_SIZE;
    const batches = [];
    let cur = [];
    for (const i of order) {
      const limit = isLLM && batches.length === 0 ? FIRST_BATCH_SIZE : size;
      if (cur.length && (i !== cur[cur.length - 1] + 1 || cur.length >= limit)) {
        batches.push(cur);
        cur = [];
      }
      cur.push(i);
    }
    if (cur.length) batches.push(cur);
    return batches;
  }

  /** [3,4,5,9,10] ← [[3,4,5],[9,10]] */
  function contiguousRuns(idxs) {
    const runs = [];
    for (const i of idxs) {
      const run = runs[runs.length - 1];
      if (run && i === run[run.length - 1] + 1) run.push(i);
      else runs.push([i]);
    }
    return runs;
  }

  /** ترجمهٔ یک دسته؛ در صورت خطا استثنا (با پرچم fatal برای خطاهای قطعی). */
  async function translateBatch(idxs, gen) {
    let res;
    try {
      res = await chrome.runtime.sendMessage({
        type: 'TRANSLATE_BATCH',
        texts: idxs.map((i) => state.cues[i].text),
        // زمینهٔ ویدیو: موضوع، لحن، واژه‌نامه و خط‌های پیش و پس
        topic: state.glossary.topic,
        register: state.glossary.register,
        glossary: state.glossary.terms,
        prevContext: buildPrevContext(idxs[0]),
        nextContext: buildNextContext(idxs[idxs.length - 1]),
        sourceLang: (state.activeTrack && state.activeTrack.languageCode) || 'auto',
        sourceLangName: (state.activeTrack && state.activeTrack.name) || '',
        videoTitle: videoTitle(),
        targetLang: TARGET_LANG,
        ...engineParams()
      });
    } catch (e) {
      // سرویس‌ورکر در دسترس نبود (مثلاً افزونه همین الان به‌روز شد)
      throw new Error('ارتباط با سرویس ترجمهٔ افزونه برقرار نشد' + (e && e.message ? ' — ' + e.message : ''));
    }
    if (gen !== state.generation) return;
    if (!res || !res.ok) {
      const err = new Error((res && res.error) || 'خطای نامشخص در سرویس ترجمه');
      err.fatal = !!(res && res.fatal);
      throw err;
    }
    res.translations.forEach((tr, k) => {
      // فقط ترجمهٔ واقعی پذیرفته می‌شود؛ خطِ ترجمه‌نشده خالی می‌ماند و چیزی
      // نمایش داده نمی‌شود (به‌جای آنکه متن انگلیسی روی صفحه بیاید)
      if (typeof tr === 'string' && tr.trim()) state.cues[idxs[k]].fa = tr;
    });
  }

  /**
   * ترجمهٔ همهٔ خط‌های ترجمه‌نشده — دسته‌دسته، با شروع از موقعیت فعلی پخش.
   *
   * - دستهٔ اول کوچک است و هم‌زمان با ساخت واژه‌نامه فرستاده می‌شود.
   * - شکستِ یک دسته کل کار را متوقف نمی‌کند: بقیه ادامه می‌یابند و دسته‌های
   *   شکست‌خورده در پایان یک‌بار دیگر امتحان می‌شوند.
   * - پس از هر دستهٔ موفق، پیشرفت در کش ذخیره می‌شود تا با ناوبری یا خطا از دست نرود.
   *
   * خروجی: { translated, total, lastError } یا null اگر اجرا باطل شد.
   */
  async function translateCues(gen, videoId, trackId) {
    const total = state.cues.length;
    const video = getVideo();
    const batches = planBatches(video ? video.currentTime * 1000 : 0);
    const countDone = () => state.cues.reduce((n, c) => n + (c.fa ? 1 : 0), 0);
    const report = () => {
      const d = countDone();
      setStatus('translating', `در حال ترجمه… ${Math.round((d / total) * 100)}٪`, d / total);
    };

    let lastError = null;
    let consecutiveFailures = 0;
    const attempt = async (batch) => {
      try {
        await translateBatch(batch, gen);
        consecutiveFailures = 0;
        return true;
      } catch (e) {
        if (e && e.fatal) throw e; // کلید نامعتبر و مانند آن: ادامه بی‌فایده است
        lastError = e;
        consecutiveFailures++;
        return false;
      }
    };
    const afterSuccess = () => {
      report();
      saveCachedTranslations(videoId, trackId, state.cues.map((c) => c.fa || null));
    };

    // واژه‌نامه هم‌زمان با دستهٔ اول؛ دسته‌های بعدی منتظرش می‌مانند
    const glossaryPromise = batches.length ? buildGlossary(gen) : Promise.resolve();

    const failed = [];
    for (let b = 0; b < batches.length; b++) {
      if (gen !== state.generation) return null;
      const ok = await attempt(batches[b]);
      if (b === 0) await glossaryPromise;
      if (gen !== state.generation) return null;
      if (ok) {
        afterSuccess();
        // دسته رسید ولی چند خطش هنوز ترجمه ندارد (مثلاً نیمی از دسته شکست خورد):
        // همان خط‌ها، به‌صورت تکه‌های پیوسته، در دور دوم دوباره فرستاده می‌شوند
        failed.push(...contiguousRuns(batches[b].filter((i) => !state.cues[i].fa)));
      } else {
        failed.push(batches[b]);
      }
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        failed.push(...batches.slice(b + 1));
        break;
      }
    }
    await glossaryPromise;

    // یک فرصت دیگر برای دسته‌های شکست‌خورده (معمولاً محدودیت نرخ گذرا بوده)
    if (failed.length && consecutiveFailures < MAX_CONSECUTIVE_FAILURES) {
      await sleep(FAILED_RETRY_DELAY_MS);
      for (const batch of failed) {
        if (gen !== state.generation) return null;
        if (await attempt(batch)) afterSuccess();
        if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) break;
      }
    }
    if (gen !== state.generation) return null;
    return { translated: countDone(), total, lastError };
  }

  // ------------------------------------------------- کش ترجمه در storage.local

  // برچسب موتور در کلید کش تا ترجمه‌های موتورهای مختلف (مثلاً گوگل و هوش مصنوعی)
  // با هم قاطی نشوند؛ برای مدل هوش مصنوعی نام مدل هم در کلید می‌آید.
  function engineTag() {
    const e = state.settings.engine;
    if (e === 'claude') return 'claude:' + state.settings.claudeModel;
    if (e === 'gemini') return 'gemini:' + state.settings.geminiModel;
    if (e === 'deepseek') return 'deepseek:' + state.settings.deepseekModel;
    if (e === 'openrouter') return 'or:' + state.settings.openrouterModel;
    return e;
  }

  const cacheKey = (videoId, trackId) =>
    `pfsCache:${videoId}:${trackId}:${TARGET_LANG}:${engineTag()}`;

  /**
   * خروجی: { fa, complete } یا null. کش ممکن است ناقص باشد (ترجمهٔ نیمه‌کاره)؛
   * در آن صورت فقط خط‌های باقی‌مانده ترجمه می‌شوند.
   */
  async function loadCachedTranslations(videoId, trackId, expectedCount) {
    try {
      const key = cacheKey(videoId, trackId);
      const obj = await chrome.storage.local.get(key);
      const entry = obj[key];
      if (entry && Array.isArray(entry.fa) && entry.fa.length === expectedCount) {
        const complete = entry.fa.every((x) => typeof x === 'string' && x);
        return { fa: entry.fa, complete };
      }
    } catch { /* کش اختیاری است؛ خطا مسیر اصلی را متوقف نکند */ }
    return null;
  }

  // نوشتن‌ها پشت‌سرهم انجام می‌شوند تا ذخیره‌های پیاپیِ هر دسته روی فهرست کش هم‌پوشانی نکنند
  let cacheWriteChain = Promise.resolve();

  function saveCachedTranslations(videoId, trackId, faList) {
    const key = cacheKey(videoId, trackId);
    cacheWriteChain = cacheWriteChain.then(async () => {
      try {
        await chrome.storage.local.set({ [key]: { t: Date.now(), fa: faList } });

        const stored = await chrome.storage.local.get(CACHE_INDEX_KEY);
        const index = Array.isArray(stored[CACHE_INDEX_KEY]) ? stored[CACHE_INDEX_KEY] : [];
        if (index[0] === key) return; // از قبل جلوی صف است
        const newIndex = [key, ...index.filter((k) => k !== key)];
        const evicted = newIndex.slice(CACHE_MAX_VIDEOS);
        await chrome.storage.local.set({ [CACHE_INDEX_KEY]: newIndex.slice(0, CACHE_MAX_VIDEOS) });
        if (evicted.length) await chrome.storage.local.remove(evicted);
      } catch { /* کش اختیاری است */ }
    });
    return cacheWriteChain;
  }

  // ------------------------------------------------- نمایش (overlay + toast)

  function getPlayer() {
    return document.getElementById('movie_player');
  }

  function getVideo() {
    const player = getPlayer();
    return player ? player.querySelector('video') : null;
  }

  function ensureOverlay() {
    const player = getPlayer();
    if (!player) return null;
    let el = player.querySelector('.pfs-overlay');
    if (!el) {
      el = document.createElement('div');
      el.className = 'pfs-overlay';
      const span = document.createElement('span');
      span.className = 'pfs-text';
      el.appendChild(span);
      player.appendChild(el);
    }
    applyOverlayStyle(el);
    return el;
  }

  function applyOverlayStyle(el) {
    el.style.setProperty('--pfs-font-size', state.settings.fontSize + 'px');
    el.classList.toggle('pfs-no-bg', !state.settings.showBackground);
  }

  let toastTimer = null;
  function showToast(message, durationMs = 4000) {
    const player = getPlayer();
    if (!player) return;
    let toast = player.querySelector('.pfs-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.className = 'pfs-toast';
      player.appendChild(toast);
    }
    toast.textContent = message;
    toast.classList.add('pfs-toast-visible');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('pfs-toast-visible'), durationMs);
  }

  // ------------------------------------------------- حلقه همگام‌سازی

  /** آخرین وضعیت رندرشده تا DOM فقط هنگام تغییر واقعی دستکاری شود. */
  let rendered = { idx: -1, fa: '', count: -1 };

  /** جستجوی دودویی: آخرین خطی که start آن <= زمان فعلی است. */
  function findCueIndex(tMs) {
    const cues = state.cues;
    let lo = 0;
    let hi = cues.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (cues[mid].start <= tMs) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (ans >= 0 && tMs < displayEnd(ans)) return ans;
    return -1;
  }

  /**
   * زیرنویس تا کی روی صفحه بماند؟ دست‌کم تا پایانِ خودش؛ و اگر برای خواندنِ ترجمه
   * (با سرعت حدود ۱۵ نویسه در ثانیه) کوتاه است، در سکوتِ پیش از خط بعدی بیشتر
   * می‌ماند — ولی هرگز روی خط بعدی نمی‌افتد و زمانِ شروعش را جابه‌جا نمی‌کند.
   */
  function displayEnd(idx) {
    const cue = state.cues[idx];
    const wanted = cue.start + PfsText.minDisplayMs(cue.fa || cue.text);
    if (wanted <= cue.end) return cue.end;
    const next = state.cues[idx + 1];
    const limit = next ? next.start - LINGER_GAP_MS : Infinity;
    return Math.max(cue.end, Math.min(wanted, limit));
  }

  function clearRender() {
    if (rendered.idx === -1 && rendered.count === -1) return;
    rendered = { idx: -1, fa: '', count: -1 };
    const overlay = ensureOverlay();
    if (!overlay) return;
    // فقط محو کن؛ متن را پاک نکن تا کل زیرنویس به‌نرمی (opacity) محو شود، نه
    // اینکه ناگهان ناپدید گردد. خط بعدی خودش متن را از نو می‌سازد.
    overlay.classList.remove('pfs-visible');
  }

  /**
   * چه کسری از خط تا این لحظه «گفته شده» است؟
   * اگر زمان‌بندی تک‌تک کلمات مبدأ موجود باشد (زیرنویس خودکار)، دقیقاً بر اساس
   * ریتم گفتار؛ وگرنه خطی نسبت به بازه زمانی خط.
   */
  function computeRevealFraction(cue, tMs) {
    const offs = cue.wordOffsets;
    if (Array.isArray(offs) && offs.length > 1 && offs[offs.length - 1] > 0) {
      const rel = tMs - cue.start;
      let spoken = 0;
      for (const off of offs) {
        if (off <= rel) spoken++;
      }
      return spoken / offs.length;
    }
    const dur = cue.end - cue.start;
    return dur > 0 ? (tMs - cue.start) / dur : 1;
  }

  /**
   * حداکثر دو خط: متن با text-wrap: balance (CSS) در دو خطِ هم‌اندازه شکسته می‌شود.
   * اگر حتی در دو خط جا نشود، اندازهٔ فونت قدم‌به‌قدم کم می‌شود تا کفِ
   * MIN_SUBTITLE_FONT. برای خطی که جا می‌شود کاری نمی‌کند، پس فونتِ اسلایدر و
   * حالت تمام‌صفحه دست‌نخورده می‌مانند.
   */
  function countLines(textEl) {
    const cs = getComputedStyle(textEl);
    const lineH = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.4;
    const contentH = textEl.clientHeight - parseFloat(cs.paddingTop || 0) - parseFloat(cs.paddingBottom || 0);
    return lineH > 0 ? Math.round(contentH / lineH) : 1;
  }

  function fitTwoLines(textEl) {
    let size = parseFloat(getComputedStyle(textEl).fontSize) || state.settings.fontSize;
    for (let guard = 0; guard < 20 && size > MIN_SUBTITLE_FONT; guard++) {
      if (countLines(textEl) <= MAX_SUBTITLE_LINES) return;
      size = Math.max(MIN_SUBTITLE_FONT, size - 1);
      textEl.style.fontSize = size + 'px';
    }
  }

  /**
   * نمایش خط: کلمه‌های فارسی به‌تدریج و هماهنگ با پیشروی گفتار ظاهر می‌شوند.
   * چون ترتیب واژه‌ها در ترجمه عوض می‌شود، تناظرِ دقیق کلمه‌به‌کلمه معنا ندارد؛
   * به‌جای آن همان «کسر گفته‌شده» روی کلمات فارسی اعمال می‌شود.
   */
  function renderCue(cue, idx, tMs) {
    const overlay = ensureOverlay();
    if (!overlay) return;
    const textEl = overlay.querySelector('.pfs-text');

    const words = cue.fa.split(' ');
    let count = words.length;
    if (state.settings.progressiveReveal) {
      // کمی جلوتر از گفتار (۵٪) تا خواندن راحت‌تر باشد؛ حداقل یک کلمه
      const frac = Math.min(1, computeRevealFraction(cue, tMs) + 0.05);
      count = Math.max(1, Math.min(words.length, Math.ceil(frac * words.length)));
    }

    if (rendered.idx !== idx || rendered.fa !== cue.fa) {
      // خط جدید: همهٔ کلمه‌ها یکجا ساخته می‌شوند و از ابتدا فضای‌شان رزرو است
      // (opacity=0). چون چیدمان از همان اول کامل است، آشکار شدنِ کلمات هیچ
      // بازچینش/پرشی ایجاد نمی‌کند.
      textEl.textContent = '';
      textEl.style.fontSize = ''; // بازگشت به اندازهٔ پایه (CSS: font slider + تمام‌صفحه)
      /*
       * کلمه‌ها span درون‌خطیِ معمولی‌اند و فاصله‌ها گرهٔ متنیِ واقعی. این مهم است:
       * پیش‌تر هر کلمه یک آیتمِ flex بود و الگوریتم دوجهتیِ مرورگر بین آیتم‌ها اجرا
       * نمی‌شد، پس عبارتِ لاتینِ چندکلمه‌ای («Visual Studio Code») و اعداد برعکس
       * چیده می‌شدند. حالا کل خط یک پاراگرافِ RTL است و ترتیبِ دیداری درست می‌ماند.
       */
      words.forEach((w, i) => {
        if (i) textEl.appendChild(document.createTextNode(' '));
        const span = document.createElement('span');
        span.className = 'pfs-word';
        span.textContent = w;
        textEl.appendChild(span);
      });
      rendered = { idx, fa: cue.fa, count: -1 };
      overlay.classList.add('pfs-visible');
      // یک بار بازچینش اجباری تا مرورگر حالتِ opacity=0 را ثبت کند و سپس
      // تغییرِ کلاس، محوشدگیِ نرم را مطمئناً اجرا کند (نه پرشِ آنی).
      void textEl.offsetHeight;
      // حداکثر دو خطِ متوازن؛ اگر بیشتر شد، فونت را همین‌جا (پیش از نقاشی) کوچک کن
      fitTwoLines(textEl);
    }

    if (count !== rendered.count) {
      const spans = textEl.children;
      for (let i = 0; i < spans.length; i++) {
        spans[i].classList.toggle('pfs-word-on', i < count);
      }
      rendered.count = count;
    }
  }

  function tick() {
    if (!state.settings.enabled || !state.cues.length) {
      clearRender();
      return;
    }
    const player = getPlayer();
    const video = getVideo();
    if (!player || !video) {
      clearRender();
      return;
    }
    // هنگام پخش تبلیغ، زیرنویس را پنهان کن
    if (player.classList.contains('ad-showing')) {
      clearRender();
      return;
    }
    const tMs = video.currentTime * 1000;
    const idx = findCueIndex(tMs);
    const cue = idx >= 0 ? state.cues[idx] : null;
    if (!cue || !cue.fa) {
      clearRender();
      return;
    }
    renderCue(cue, idx, tMs);
  }

  // ------------------------------------------------- هماهنگ‌کننده اصلی

  async function run(trigger) {
    const gen = ++state.generation;
    lastHref = location.href;

    state.cues = [];
    state.tracks = [];
    state.activeTrack = null;
    state.progress = 0;
    // واژه‌نامهٔ ویدیوی قبلی نباید به ترجمهٔ این ویدیو نشت کند
    state.glossary = { topic: '', register: '', terms: [] };
    clearRender();

    const videoId = new URLSearchParams(location.search).get('v');
    if (!location.pathname.startsWith('/watch') || !videoId) {
      setStatus('idle', '');
      return;
    }
    state.videoId = videoId;

    if (!state.settings.enabled) {
      setStatus('disabled', 'ترجمه فارسی غیرفعال است');
      return;
    }

    setStatus('waiting', 'در انتظار بارگذاری پخش‌کننده…');
    const data = await waitForPlayerData(videoId, gen);
    if (gen !== state.generation) return;

    if (!data) {
      setStatus('error', 'دسترسی به اطلاعات پخش‌کننده ممکن نشد. صفحه را رفرش کنید.');
      showToast('زیرنویس فارسی: خطا در دسترسی به پخش‌کننده');
      return;
    }

    state.tracks = normalizeTracks(data.tracks);
    if (!state.tracks.length) {
      setStatus('no_captions', 'این ویدیو زیرنویس (CC) ندارد');
      showToast('این ویدیو زیرنویس (CC) ندارد — ترجمه فارسی ممکن نیست');
      return;
    }

    const track = pickTrack(state.tracks, state.selectedTrackId);
    state.activeTrack = track;
    setStatus('fetching', 'در حال دریافت زیرنویس…');

    try {
      const result = await obtainCues(videoId, track, gen);
      if (gen !== state.generation) return;

      if (!result) {
        setStatus(
          'error',
          'دریافت زیرنویس ممکن نشد. زیرنویس (CC) را یک‌بار از خود پخش‌کننده روشن کنید یا «تلاش دوباره» را بزنید.'
        );
        showToast('دریافت زیرنویس ممکن نشد — CC را از پخش‌کننده روشن کنید');
        return;
      }

      state.cues = result.cues;

      // متن از قبل فارسی است (ترک فارسی یا ترجمه داخلی یوتیوب) — ترجمه لازم نیست
      if (result.persian) {
        // ترک فارسیِ یوتیوب هم همان یکدست‌سازیِ نگارش را می‌گیرد
        result.cues.forEach((c) => (c.fa = PfsText.normalizePersian(c.text)));
        setStatus('ready', `آماده — ${result.cues.length} خط`, 1);
        showToast('زیرنویس فارسی آماده شد ✓', 2500);
        return;
      }

      // کش ترجمه‌های قبلی همین ویدیو (ممکن است نیمه‌کاره باشد؛ آن‌وقت فقط بقیه ترجمه می‌شود)
      const cached = await loadCachedTranslations(videoId, track.id, result.cues.length);
      if (gen !== state.generation) return;
      if (cached) {
        result.cues.forEach((c, i) => {
          const fa = cached.fa[i];
          c.fa = typeof fa === 'string' && fa ? fa : null;
        });
        if (cached.complete) {
          setStatus('ready', `آماده — ${result.cues.length} خط (از کش)`, 1);
          return;
        }
      }

      // موتورهای مدل‌زبانی نیاز به کلید API دارند
      if (await missingApiKey()) {
        if (gen !== state.generation) return;
        const where =
          state.settings.engine === 'gemini' ? 'Gemini (رایگان)'
            : state.settings.engine === 'deepseek' ? 'DeepSeek'
              : state.settings.engine === 'openrouter' ? 'OpenRouter'
              : 'Anthropic';
        setStatus(
          'error',
          `برای ترجمهٔ حرفه‌ای، کلید ${where} API را در پنل افزونه وارد کنید (یا موتور را به «گوگل رایگان» تغییر دهید).`
        );
        showToast('کلید API وارد نشده — روی آیکون افزونه بزنید');
        return;
      }

      // ترجمه با سرویس خارجی (واژه‌نامه هم‌زمان با دستهٔ اول ساخته می‌شود)
      setStatus('translating', 'در حال ترجمه…', 0);
      const outcome = await translateCues(gen, videoId, track.id);
      if (!outcome || gen !== state.generation) return;

      const { translated, total, lastError } = outcome;
      if (translated === total) {
        setStatus('ready', `آماده — ${total} خط`, 1);
        showToast('زیرنویس فارسی آماده شد ✓', 2500);
      } else if (translated === 0) {
        throw lastError || new Error('ترجمه انجام نشد');
      } else {
        // ترجمهٔ ناقص قابل استفاده است و در کش مانده؛ «تلاش دوباره» فقط بقیه را ترجمه می‌کند
        const why = lastError && lastError.message ? ` (${lastError.message})` : '';
        setStatus(
          'ready',
          `${translated} از ${total} خط ترجمه شد${why}. «تلاش دوباره» فقط خط‌های باقی‌مانده را ترجمه می‌کند.`,
          translated / total
        );
        showToast('بخشی از زیرنویس ترجمه نشد — «تلاش دوباره» را بزنید', 4000);
      }
    } catch (e) {
      if (gen !== state.generation) return;
      setStatus('error', (e && e.message) || String(e));
      showToast('خطا در دریافت یا ترجمه زیرنویس');
    }
  }

  // ------------------------------------------------- تنظیمات

  async function loadSettings() {
    try {
      const stored = await chrome.storage.sync.get(DEFAULT_SETTINGS);
      state.settings = { ...DEFAULT_SETTINGS, ...stored };
    } catch { /* با پیش‌فرض‌ها ادامه بده */ }
  }

  /*
   * فقط به تغییرات storage.sync گوش می‌دهیم (نه chrome.storage.onChanged کلی):
   * رویدادِ کلی تغییرات storage.local — از جمله مقدارِ کلیدهای API — را هم به این
   * اسکریپت تحویل می‌داد. تغییر کلید را پاپ‌آپ با پیام KEYS_CHANGED خبر می‌دهد.
   */
  chrome.storage.sync.onChanged.addListener((changes) => {
    let needRerun = false;
    for (const [key, change] of Object.entries(changes)) {
      if (!(key in state.settings)) continue;
      const old = state.settings[key];
      state.settings[key] = change.newValue;
      if (
        ['enabled', 'engine', 'libreUrl', 'claudeModel', 'geminiModel', 'deepseekModel',
          'openrouterModel'].includes(key) &&
        old !== change.newValue
      ) {
        needRerun = true;
      }
    }
    const overlay = document.querySelector('.pfs-overlay');
    if (overlay) applyOverlayStyle(overlay);
    if (needRerun) run('settings-changed');
  });

  // ------------------------------------------------- پیام‌های پاپ‌آپ

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg.type !== 'string') return false;

    if (msg.type === 'GET_STATE') {
      sendResponse({
        ok: true,
        onWatchPage: location.pathname.startsWith('/watch'),
        status: state.status,
        statusDetail: state.statusDetail,
        progress: state.progress,
        videoId: state.videoId,
        selectedTrackId: state.selectedTrackId,
        activeTrackId: state.activeTrack ? state.activeTrack.id : null,
        tracks: state.tracks.map((t) => ({
          id: t.id,
          name: t.name,
          languageCode: t.languageCode,
          kind: t.kind
        }))
      });
    } else if (msg.type === 'SET_TRACK') {
      state.selectedTrackId = msg.trackId || 'auto';
      run('track-changed');
      sendResponse({ ok: true });
    } else if (msg.type === 'KEYS_CHANGED') {
      // کلید تازه وارد شد: اگر ترجمه به‌خاطر نبودِ کلید یا خطا متوقف مانده، از نو شروع کن
      if (state.status === 'error' || (state.status === 'ready' && state.cues.some((c) => !c.fa))) {
        run('keys-changed');
      }
      sendResponse({ ok: true });
    } else if (msg.type === 'RETRY') {
      run('retry');
      sendResponse({ ok: true });
    }
    return false; // همه پاسخ‌ها همگام هستند
  });

  // ------------------------------------------------- ناوبری SPA و راه‌اندازی

  let lastHref = location.href;

  document.addEventListener('yt-navigate-finish', () => {
    // کمی تأخیر تا player ویدیوی جدید جایگزین شود
    setTimeout(() => run('yt-navigate'), 300);
  });

  // پشتیبان: اگر رویداد ناوبری یوتیوب دریافت نشد، تغییر آدرس را خودمان تشخیص بده
  setInterval(() => {
    if (location.href !== lastHref) {
      lastHref = location.href;
      run('url-changed');
    }
  }, 1000);

  (async function init() {
    await loadSettings();
    setInterval(tick, TICK_MS);
    if (location.pathname.startsWith('/watch')) run('init');
  })();
})();
