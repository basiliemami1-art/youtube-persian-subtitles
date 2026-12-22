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
 *   4. هر دستهٔ آماده و وضعیت بازبینی در chrome.storage.local ذخیره می‌شود.
 *   5. حلقه زمان‌بندی، خط مناسب را هماهنگ با زمان ویدیو در overlay نشان می‌دهد.
 *
 * ارتباط با popup از طریق chrome.runtime.onMessage (GET_STATE / SET_TRACK / RETRY).
 */
(() => {
  'use strict';

  // ---------------------------------------------------------------- ثابت‌ها

  const TARGET_LANG = 'fa';
  const BRIDGE_TIMEOUT_MS = 1500; // مهلت پاسخ injected.js
  const PLAYER_WAIT_TOTAL_MS = 20000; // حداکثر انتظار برای آماده‌شدن player
  const PLAYER_POLL_MS = 700;
  const CAPTURE_WAIT_MS = 8000; // حداکثر انتظار برای شنود پاسخ timedtext
  const TICK_MS = 80; // دوره حلقه همگام‌سازی نمایش (کوتاه، برای نمایش تدریجی دقیق)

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
    subtitleLines: 2,
    subtitleDelay: 0,
    bilingual: false,
    translationStyle: 'auto',
    customGlossary: '',
    // hybrid | local | gemini | deepseek | openrouter | huggingface | aihubmix | bai | claude | auto | google | libre
    engine: 'gemini',
    libreUrl: 'https://libretranslate.com',
    libreApiKey: '',
    claudeApiKey: '', // کلید Anthropic برای ترجمه هوش مصنوعی (پولی، بالاترین کیفیت)
    claudeModel: 'claude-opus-4-8', // claude-opus-4-8 | claude-sonnet-5 | claude-haiku-4-5
    geminiApiKey: '', // کلید Google Gemini (رایگان، یا پولی با اعتبار اشتراک Pro)
    // auto (همیشه جدیدترین مدل همه‌منظوره) یا شناسهٔ یک مدل مشخص مثل gemini-4-hydrogen
    geminiModel: 'auto',
    // در حالت خودکار، مدل تازه‌ای که افزونه هنوز نامش را نمی‌شناسد هم امتحان شود
    geminiAutoNew: true,
    // «low» اقتصادی است؛ «medium» اصطلاحات را بهتر درمی‌آورد؛ «high» برای کلید پولی
    geminiThinking: 'low',
    // وقتی سهمیهٔ روزانهٔ مدل تمام شد، با مدل بعدی (که سهمیهٔ جدا دارد) ادامه بده
    geminiFallback: true,
    // یک‌بار: کاربرانی که پیش‌فرض قدیمی (3.8 Flash) را داشتند به «خودکار» منتقل می‌شوند
    geminiModelMigratedAuto: false,
    deepseekApiKey: '', // کلید DeepSeek (ارزان، باکیفیت)
    deepseekModel: 'deepseek-v4-flash', // deepseek-v4-flash | deepseek-v4-pro
    openrouterApiKey: '', // توکن OpenRouter (دسترسی به مدل‌های همهٔ شرکت‌ها)
    openrouterModel: 'anthropic/claude-opus-5',
    huggingfaceApiKey: '', // توکن Fine-grained با مجوز Inference Providers
    huggingfaceModel: '', // از فهرست زندهٔ /v1/models انتخاب می‌شود
    aihubmixApiKey: '', // کلید AiHubMix (درگاه واحد به ۴۰۰+ مدل، سازگار OpenAI)
    aihubmixModel: 'claude-opus-5',
    // دو دامنهٔ رسمیِ معادل؛ اگر یکی در دسترس نبود دیگری انتخاب می‌شود
    aihubmixBaseUrl: 'https://api.inferera.com',
    baiApiKey: '', // کلید B.AI (از chat.b.ai گرفته می‌شود، درخواست به api.b.ai)
    // عمداً خالی: فهرست مدل‌های B.AI از پیش معلوم نیست و کاربر آن را با
    // دکمهٔ «دریافت فهرست مدل‌ها» در پنل می‌گیرد.
    baiModel: '',
    codecraftApiKey: '', // کلید CodeCraft (از codecraftapi.com/dashboard/api-keys)
    codecraftModel: 'claude-opus-4.8',
    routewayApiKey: '', // کلید Routeway (از routeway.ai) — مدل‌های :free رایگان‌اند
    routewayModel: 'deepseek-v4-flash:free',
    /*
     * نمایش فوری: پیش از آنکه مدل زبانی جواب بدهد، کل زیرنویس با مترجم رایگان
     * گوگل پر می‌شود تا صفحه خالی نماند. این خط‌ها «پیش‌نویس» علامت می‌خورند و
     * موتور اصلی بعداً جای همه‌شان را می‌گیرد.
     */
    fastStart: true,
    // --- موتور محلی (quickmt-en-fa روی سرور کوچک پایتونی) ---
    localUrl: 'http://127.0.0.1:8765',
    // در حالت hybrid، خط‌های کم‌اطمینان با این موتور بازبینی می‌شوند
    repairEngine: 'gemini',
    /*
     * آستانهٔ اطمینان برای فرستادن خط به بازبینی.
     * نزدیک‌تر به صفر = سخت‌گیرتر = خط‌های بیشتری به مدل بزرگ می‌روند.
     * اندازه‌گیری روی نمونهٔ واقعی: جملات سالم بدترین حالت ≈ -۰٫۰۸،
     * اصطلاحاتِ تحت‌اللفظی‌شده همه بدتر از -۰٫۰۹ بودند.
     */
    confidenceGate: -0.09,

    /*
     * --- دوبلهٔ صوتی فارسی (Piper روی همان سرور محلی) ---
     * مستقل از موتور ترجمه است: می‌شود ترجمه با Gemini باشد و صدا محلی.
     * تنها چیزی که لازم دارد localUrl و اجرای server.py است.
     */
    dubEnabled: false,
    dubVoice: '', // خالی یعنی صدای پیش‌فرض سرور
    dubSpeed: 1.0, // ۰٫۷ (کندتر) تا ۱٫۵ (تندتر)
    // صدای اصلی ویدیو هنگام حرف زدن فارسی به این نسبت کم می‌شود
    dubDuck: 0.15,
    // سقف تندکردن کلیپ تا در بازهٔ خط جا شود؛ بیشتر از این نامفهوم می‌شود
    dubMaxRate: 1.6
  };
  const SECRET_SETTING_KEYS = [
    'libreApiKey', 'claudeApiKey', 'geminiApiKey', 'deepseekApiKey',
    'openrouterApiKey', 'huggingfaceApiKey', 'aihubmixApiKey', 'baiApiKey',
    'codecraftApiKey', 'routewayApiKey'
  ];

  const LLM_ENGINES = [
    'gemini', 'claude', 'deepseek', 'openrouter', 'huggingface', 'aihubmix', 'bai',
    'codecraft', 'routeway'
  ];
  // موتورهایی که از سرور محلی استفاده می‌کنند
  const LOCAL_ENGINES = ['local', 'hybrid'];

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

  /*
   * ---- چقدر روی صفحه بماند؟ ----
   *
   * زمان‌بندی یوتیوب مدت **گفتار** را می‌گوید، نه مدت لازم برای **خواندن**.
   * پیش‌تر خط دقیقاً در cue.end محو می‌شد، پس:
   *   • خط کوتاه قبل از اینکه چشم برسد می‌پرید،
   *   • و در مکث بین دو جمله صفحه خالی می‌شد (حس «چشمک زدن»).
   * حالا خط تا شروع خط بعدی می‌ماند، با کفِ زمانِ خواندن.
   */
  const READ_CPS = 15; // نویسه بر ثانیه — سرعت خواندن زیرنویس فارسی
  const MIN_ON_SCREEN_MS = 1100; // هیچ خطی کمتر از این روی صفحه نماند
  const MAX_HOLD_AFTER_END_MS = 2200; // ولی بیش از این هم بعد از گفتار نماند
  const MAX_ON_SCREEN_MS = 7000; // سقف مطلق ماندن (عرف زیرنویس‌نویسی)
  const MIN_PAGE_MS = 850; // کف زمان هر «صفحه» وقتی متن چندصفحه‌ای است

  /*
   * ---- واحد «ترجمه» (متفاوت با واحد «نمایش» بالا) ----
   *
   * ثابت‌های بالا اندازهٔ چیزی را تعیین می‌کنند که روی صفحه دیده می‌شود و
   * عمداً کوچک‌اند تا زیرنویس با صدا هماهنگ بماند.
   *
   * ولی مترجم برای ترجمهٔ درست به **جملهٔ کامل** نیاز دارد. اندازه‌گیری
   * واقعی روی مدل محلی نشان داد ترجمهٔ تکه‌تکه conf = -0.082 می‌دهد
   * (خروجی نیمه‌کاره و تحت‌اللفظی) ولی همان محتوا به‌صورت جملهٔ کامل
   * conf = -0.011 می‌دهد — ۷٫۷ برابر مطمئن‌تر.
   *
   * پس این سقف‌ها عمداً بزرگ‌ترند: ترجمه روی جملهٔ کامل انجام می‌شود و
   * نتیجه بعداً روی تکه‌های نمایشیِ کوچک پخش می‌شود.
   */
  const TRANSLATION_UNIT_MAX_CHARS = 320; // سقف طول یک واحد ترجمه
  const TRANSLATION_UNIT_MAX_GAP_MS = 1600; // مکث بیشتر = جملهٔ جدید
  const TRANSLATION_UNIT_MIN_CHARS = 60; // زیر این طول، مرزِ حدسی نادیده گرفته می‌شود
  // پایان جمله در زبان‌های لاتین و فارسی/عربی (با احتساب گیومه/پرانتز بسته)
  const SENTENCE_END_RE = /[.!?…؟][”"'»)\]]?\s*$/;

  // ---- واژه‌نامه و زمینهٔ ویدیو (برای دقتِ بالاترِ ترجمه) ----
  const GLOSSARY_MAX_LINES = 220; // سقف خط‌های نمونه‌برداری‌شده از کل ویدیو
  const GLOSSARY_MAX_CHARS = 11000; // سقف کاراکترِ نمونه
  const PREV_CONTEXT_LINES = 3; // چند خطِ قبل به‌عنوان زمینهٔ پیوستگی
  const NEXT_CONTEXT_LINES = 2; // چند خطِ بعد: جملهٔ نیمه‌تمام را درست‌تر می‌بندد
  /*
   * پس از بافر شروع، تا ۳۲ واحد معنایی در هر درخواست Gemini می‌رود.
   * هر واحد حداکثر ۳۲۰ کاراکتر دارد؛ سقف ورودی background هم رعایت می‌شود.
   * تعداد درخواست کمتر است؛ کاهش هزینهٔ واقعی به توکن‌های ورودی/خروجی بستگی دارد.
   */
  const GEMINI_BATCH_SIZE = 32;
  /*
   * مدل‌های سنگین (Carbon، Argon، Pro) برای هر دسته چند برابر کندترند. دستهٔ
   * کوچک‌تر یعنی خط‌های نزدیک محل پخش زودتر می‌رسند و درخواستی به مهلت نمی‌خورد.
   * همان فهرست‌های GEMINI_GENERAL_MODELS و GEMINI_HEAVY_MODELS در background.js.
   */
  const GEMINI_AUTO = 'auto';
  const GEMINI_GENERAL_MODELS = ['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.6-flash'];
  const GEMINI_HEAVY_MODELS = ['gemini-4-carbon', 'gemini-4-argon', 'gemini-3.1-pro-preview'];
  const GEMINI_HEAVY_BATCH_SIZE = 16;
  /** انتخابِ ذخیره‌شده هنوز معتبر است؟ (همان قاعدهٔ isGeminiModelUsable در background.js) */
  function geminiModelUsable(id) {
    if (id === GEMINI_AUTO || GEMINI_GENERAL_MODELS.includes(id) || GEMINI_HEAVY_MODELS.includes(id)) return true;
    const m = /^gemini-(\d+)(?:\.\d+)?-[a-z0-9.-]+$/.exec(String(id || ''));
    return !!m && Number(m[1]) >= 4;
  }
  /*
   * مدل‌های رایگان Routeway فقط ۵ درخواست در دقیقه و ۲۰۰ در روز دارند، پس هر
   * درخواست باید پُر باشد. ۲۰ (نه ۳۲ مثل Gemini) چون مدل رایگان کندتر است و
   * پاسخِ خیلی طولانی خطر گذشتن از مهلت را بالا می‌برد.
   */
  const ROUTEWAY_BATCH_SIZE = 20;

  /*
   * نامِ فیلدِ کلید API و نامِ نمایشیِ هر موتور مدل‌زبانی، در یک جا.
   * پیش‌تر همین نگاشت به‌صورت زنجیرهٔ if در سه نقطه تکرار می‌شد (بررسی کلید،
   * بررسی کلیدِ موتور بازبین، و متنِ پیام خطا) و اضافه‌شدن هر موتور یعنی
   * سه ویرایش هماهنگ. حالا یک منبع حقیقت دارند.
   */
  const LLM_ENGINE_INFO = {
    gemini: { keyField: 'geminiApiKey', label: 'Gemini' },
    claude: { keyField: 'claudeApiKey', label: 'Anthropic' },
    deepseek: { keyField: 'deepseekApiKey', label: 'DeepSeek' },
    openrouter: { keyField: 'openrouterApiKey', label: 'OpenRouter' },
    huggingface: { keyField: 'huggingfaceApiKey', label: 'Hugging Face' },
    aihubmix: { keyField: 'aihubmixApiKey', label: 'AiHubMix' },
    bai: { keyField: 'baiApiKey', label: 'B.AI' },
    codecraft: { keyField: 'codecraftApiKey', label: 'CodeCraft' },
    routeway: { keyField: 'routewayApiKey', label: 'Routeway' }
  };

  /**
   * موتوری که واقعاً به مدل زبانی درخواست می‌زند.
   * در حالت ترکیبی این موتورِ **بازبین** است، نه خودِ hybrid.
   * برای موتورهای ماشینی (google/libre/auto) و local خالص، مقدارِ برگشتی
   * در LLM_ENGINE_INFO نیست و همین یعنی «کلیدی لازم نیست».
   */
  function activeLlmEngine() {
    const s = state.settings;
    return s.engine === 'hybrid' ? (s.repairEngine || 'gemini') : s.engine;
  }

  /*
   * کلید و مدلِ همهٔ موتورهای مدل‌زبانی، برای پیوست‌شدن به پیام‌های سرویس‌ورکر.
   * سرویس‌ورکر تنظیمات را نمی‌خواند، پس هر درخواست باید آنچه لازم دارد را
   * همراه ببرد. یک تابع مشترک تضمین می‌کند مسیر «ترجمه» و مسیر «واژه‌نامه»
   * هرگز از هم جدا نیفتند — وگرنه ممکن بود موتوری فقط در یکی کار کند.
   */
  function llmCredentials() {
    const s = state.settings;
    return {
      claudeApiKey: s.claudeApiKey,
      claudeModel: s.claudeModel,
      geminiApiKey: s.geminiApiKey,
      geminiModel: s.geminiModel,
      geminiThinking: s.geminiThinking,
      geminiFallback: s.geminiFallback,
      geminiAutoNew: s.geminiAutoNew,
      deepseekApiKey: s.deepseekApiKey,
      deepseekModel: s.deepseekModel,
      openrouterApiKey: s.openrouterApiKey,
      openrouterModel: s.openrouterModel,
      huggingfaceApiKey: s.huggingfaceApiKey,
      huggingfaceModel: s.huggingfaceModel,
      aihubmixApiKey: s.aihubmixApiKey,
      aihubmixModel: s.aihubmixModel,
      aihubmixBaseUrl: s.aihubmixBaseUrl,
      baiApiKey: s.baiApiKey,
      baiModel: s.baiModel,
      codecraftApiKey: s.codecraftApiKey,
      codecraftModel: s.codecraftModel,
      routewayApiKey: s.routewayApiKey,
      routewayModel: s.routewayModel
    };
  }

  // آیا موتور فعلی برای کار کردن به کلید API نیاز دارد و کلید خالی است؟
  function missingApiKey() {
    const info = LLM_ENGINE_INFO[activeLlmEngine()];
    if (!info) return false;
    return !String(state.settings[info.keyField] || '').trim();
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
    progress: 0,
    partialDisplayReady: false,
    // سهمیهٔ موتور اصلی تمام شده؛ ادامهٔ خودکار بعد از جابه‌جایی فقط پیش‌نویس می‌فرستد
    quotaExhausted: false,
    cacheId: null,
    revision: 0,
    retranslating: new Set(),
    checkpointError: false,
    nativePersian: false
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
    const captureKey = `${v}|${lang}|${tlang}`;
    if (capturedTimedtext.has(captureKey)) capturedTimedtext.delete(captureKey);
    capturedTimedtext.set(captureKey, data.body);
    // بدنهٔ json3 یک ویدیوی طولانی می‌تواند صدها کیلوبایت باشد. در ناوبری SPA
    // نگه‌داشتن همهٔ ویدیوهای دیده‌شده باعث رشد بی‌حد حافظه می‌شد.
    while (capturedTimedtext.size > 8) {
      capturedTimedtext.delete(capturedTimedtext.keys().next().value);
    }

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

  /** انتخاب صریح کاربر حفظ می‌شود؛ انتخاب خودکار باید با موتور سازگار باشد. */
  function pickTrack(tracks, preferredId, engine = state.settings.engine) {
    if (!tracks.length) return null;
    if (preferredId && preferredId !== 'auto') {
      const chosen = tracks.find((t) => t.id === preferredId);
      if (chosen) return chosen;
    }
    let candidates = tracks;
    if (LOCAL_ENGINES.includes(engine)) {
      const compatible = tracks.filter(t => ['en', 'fa'].includes(trackLanguage(t)));
      if (compatible.length) candidates = compatible;
    }
    const manual = candidates.find((t) => t.kind !== 'asr');
    return manual || candidates[0];
  }

  function trackLanguage(track) {
    return String(track?.languageCode || 'auto').split('-')[0].toLowerCase();
  }

  function localTrackError(track = state.activeTrack) {
    if (!LOCAL_ENGINES.includes(state.settings.engine) || ['en', 'fa', 'auto'].includes(trackLanguage(track))) return '';
    const hasCompatible = state.tracks.some(t => ['en', 'fa'].includes(trackLanguage(t)));
    return hasCompatible
      ? 'زبان زیرنویس انتخاب‌شده با موتور محلی سازگار نیست. در «زبان مبدأ»، «خودکار» یا زیرنویس انگلیسی/فارسی را انتخاب کنید.'
      : 'این ویدیو زیرنویس انگلیسی یا فارسی ندارد. مدل محلی فقط انگلیسی به فارسی را پشتیبانی می‌کند؛ موتور ترجمه را به «Google Translate» یا یکی از موتورهای هوش مصنوعی تغییر دهید.';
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

    // Preserve source text for bilingual view, search and SRT.
    const original = await tryFetchCues(track, false);
    if (gen !== state.generation) return null;
    if (original) return { cues: original, persian: isPersianTrack };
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

  /**
   * ترجمه همه خط‌ها از طریق background.js — دسته‌دسته، با شروع از موقعیت فعلی
   * پخش تا کاربر سریع‌تر زیرنویس محل تماشایش را ببیند.
   */
  /**
   * ساخت واژه‌نامه و تشخیص موضوع ویدیو — با یک درخواست، پس از دستهٔ نخست.
   *
   * نمونهٔ رونوشت به‌صورت یکنواخت از کل ویدیو برداشته می‌شود (نه فقط ابتدای آن)
   * تا مدل تصویر درستی از موضوع و اصطلاحاتِ سراسر ویدیو داشته باشد.
   *
   * اگر این مرحله به هر دلیلی شکست بخورد، ترجمه بدون واژه‌نامه ادامه می‌یابد؛
   * یعنی هرگز مسیر اصلی را متوقف نمی‌کند.
   */
  async function buildGlossary(gen) {
    state.glossary = { topic: '', register: '', terms: [] };
    // واژه‌نامه با موتور مدل‌زبانی ساخته می‌شود. در حالت ترکیبی از موتورِ
    // بازبین استفاده می‌کنیم، چون همان موتور بعداً خط‌های مشکوک را اصلاح
    // می‌کند و باید همان اصطلاحات را بشناسد.
    const glossaryEngine = activeLlmEngine();
    if (!LLM_ENGINES.includes(glossaryEngine)) return;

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

    setStatus('translating', 'در حال تحلیل موضوع و ساخت واژه‌نامه…', 0);
    try {
      const res = await sendRuntime({
        type: 'BUILD_GLOSSARY',
        sample: sampled.join('\n'),
        videoTitle: videoTitle(),
        engine: glossaryEngine,
        ...llmCredentials()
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

  /**
   * چند خطِ پیش از این دسته، به‌عنوان زمینهٔ فقط-خواندنی. مرزِ بین دسته‌ها را
   * هموار می‌کند تا ضمیر و ادامهٔ جمله در ابتدای هر دسته درست ترجمه شود.
   */
  /**
   * چند خطِ بعد از این دسته، فقط به‌عنوان زمینه. زیرنویس خودکار جمله را وسط
   * می‌بُرد؛ دیدنِ ادامه به مدل می‌گوید جملهٔ نیمه‌تمام کجا می‌رود.
   * فقط متن مبدأ فرستاده می‌شود: کافی است و توکن کمتری مصرف می‌کند.
   */
  function buildNextContext(lastIdx) {
    const out = [];
    const seen = new Set();
    for (let i = lastIdx + 1; i < state.cues.length && out.length < NEXT_CONTEXT_LINES; i++) {
      const c = state.cues[i];
      if (!c) continue;
      const key = c.unitKey || `cue:${i}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const text = c.unitSource || c.text;
      if (text) out.push(text);
    }
    return out.join('\n');
  }

  function buildPrevContext(firstIdx) {
    const out = [];
    const seen = new Set();
    for (let i = firstIdx - 1; i >= 0 && out.length < PREV_CONTEXT_LINES; i--) {
      const c = state.cues[i];
      if (!c) continue;
      const key = c.unitKey || `cue:${i}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const source = c.unitSource || c.text;
      const translated = c.unitFa || c.fa;
      out.unshift(translated && !c.reviewPending ? `${source}  →  ${translated}` : source);
    }
    return out.join('\n');
  }

  /**
   * ترجمهٔ همهٔ خط‌ها — با مرزبندی جمله.
   *
   * ---- چرا این تابع دو لایه دارد؟ ----
   * زیرنویس خودکار یوتیوب جمله را وسط فعل می‌شکند:
   *
   *     [۰] so the thing that I really want to
   *     [۱] talk about today is how these models
   *
   * اگر هر تکه جدا ترجمه شود، مترجم فعل اصلی را نمی‌بیند و خروجی نیمه‌کاره
   * و تحت‌اللفظی می‌شود. اندازه‌گیری واقعی روی همین مدل:
   *     تکه‌تکه  → conf میانگین -0.082  (ترجمهٔ خراب)
   *     جملهٔ کامل → conf میانگین -0.011  (۷٫۷ برابر مطمئن‌تر، ترجمهٔ روان)
   *
   * پس: **ترجمه روی جملهٔ کامل، نمایش روی تکهٔ کوتاه.**
   *   ۱. تکه‌ها به واحد معنایی چسبانده می‌شوند (segmenter)
   *   ۲. واحد کامل ترجمه می‌شود
   *   ۳. ترجمهٔ فارسی دوباره روی تکه‌ها پخش می‌شود تا با صدا هماهنگ بماند
   */
  function translationMessage(texts, firstMember, forceRefresh = false, lastMember) {
    const s = state.settings;
    const manual = PFSWorkflow.parseGlossary(s.customGlossary);
    return {
      type: 'TRANSLATE_BATCH', texts,
      topic: state.glossary.topic,
      register: s.translationStyle === 'auto' ? state.glossary.register : s.translationStyle,
      translationStyle: s.translationStyle,
      glossary: PFSWorkflow.mergeGlossary(state.glossary.terms, manual), manualGlossary: manual,
      prevContext: buildPrevContext(firstMember),
      nextContext: Number.isInteger(lastMember) ? buildNextContext(lastMember) : '',
      sourceLang: state.activeTrack?.languageCode || 'auto', targetLang: TARGET_LANG,
      videoTitle: videoTitle(),
      cacheScope: state.cacheId, engine: s.engine,
      libreUrl: s.libreUrl, libreApiKey: s.libreApiKey,
      localUrl: s.localUrl, repairEngine: s.repairEngine, confidenceGate: s.confidenceGate,
      forceRefresh, ...llmCredentials()
    };
  }

  /*
   * پیش‌نویسِ فوری.
   *
   * چرا لازم شد؟ موتورهای ابری کند یا سقف‌دار (مثل مدل‌های رایگان Routeway با
   * ۵ درخواست در دقیقه) تا اولین پاسخ ده‌ها ثانیه طول می‌کشند و در این مدت
   * صفحه هیچ زیرنویسی ندارد. مترجم گوگل رایگان است، کلید نمی‌خواهد و کل ویدیو
   * را آماده می‌کند؛ پس هم‌زمان با موتور اصلی درخواست می‌شود.
   *
   * هر خط با reviewPending علامت می‌خورد، یعنی صف ترجمه همچنان آن را «انجام‌نشده»
   * می‌بیند و با ترجمهٔ موتور اصلی جایگزینش می‌کند.
   */
  const DRAFT_SLICE = 24;
  const DRAFT_LOOKAHEAD_MS = 180000;
  async function quickDraft(gen) {
    if (!state.settings.fastStart || state.nativePersian) return;
    // موتورهای دیگر یا خودشان سریع‌اند یا همین مترجم گوگل‌اند
    if (!LLM_ENGINES.includes(state.settings.engine)) return;

    let pending = translationUnits().filter(u => u.members.some(i => !state.cues[i].fa));
    let firstBatch = true;
    while (pending.length) {
      if (gen !== state.generation) return;
      // Recheck both playback and completed work after every network response.
      pending = pending.filter(u => u.members.some(i => !state.cues[i].fa));
      if (!pending.length) return;
      const nowMs = (getVideo()?.currentTime || 0) * 1000 - state.settings.subtitleDelay;
      const rank = u => u.end > nowMs ? u.start - nowMs : 1e12 + nowMs - u.end;
      pending.sort((a, b) => rank(a) - rank(b));
      // فقط پنجرهٔ نزدیک محل پخش را پیش‌نویس کن. ترجمهٔ کل یک ویدیوی طولانی
      // با Google هم‌زمان با موتور اصلی، شبکه و CPU را برای متن‌هایی مصرف می‌کرد
      // که پیش از رسیدن بیننده با نسخهٔ حرفه‌ای جایگزین می‌شدند.
      const nearby = pending.filter(unit =>
        unit.end >= nowMs - 5000 && unit.start <= nowMs + DRAFT_LOOKAHEAD_MS
      );
      if (!nearby.length) return;
      const take = firstBatch ? 3 : DRAFT_SLICE;
      const chosen = new Set(nearby.slice(0, take));
      const slice = pending.filter(unit => chosen.has(unit));
      pending = pending.filter(unit => !chosen.has(unit));
      firstBatch = false;
      const revisions = slice.map(u => u.members.map(m => state.cues[m].editVersion || 0));
      let res;
      try {
        res = await sendRuntime({
          ...translationMessage(slice.map(u => u.text), slice[0].members[0]),
          engine: 'google'
        }, 30000);
      } catch {
        return; // پیش‌نویس اختیاری است؛ شکستش نباید مسیر اصلی را بخواباند
      }
      if (gen !== state.generation || !res?.ok) return;

      const changed = [];
      slice.forEach((unit, k) => {
        const tr = res.translations?.[k];
        if (typeof tr !== 'string' || !tr.trim()) return;
        if (unit.members.some((m, j) => (state.cues[m].editVersion || 0) !== revisions[k][j])) return;
        // ترجمهٔ آمادهٔ قبلی (از کش یا موتور اصلی) نباید با پیش‌نویس خراب شود
        if (unit.members.some(m => state.cues[m].fa && !state.cues[m].reviewPending)) return;
        applyUnit(unit, tr.trim(), true);
        changed.push(...unit.members);
      });
      if (changed.length) { tick(); await checkpoint(changed, gen); }
    }
  }

  /** عنوان ویدیو برای پرامپت، بدون تعداد اعلان‌ها و پسوند یوتیوب. */
  function videoTitle() {
    return PFSWorkflow.stripNotificationCount(document.title)
      .replace(/\s*-\s*YouTube\s*$/i, '').trim();
  }

  function translationUnits() {
    return PFSSegmenter.buildTranslationUnits(state.cues, {
      maxChars: TRANSLATION_UNIT_MAX_CHARS, maxGapMs: TRANSLATION_UNIT_MAX_GAP_MS,
      minChars: TRANSLATION_UNIT_MIN_CHARS
    });
  }

  async function sendRuntime(message, timeout = 120000) {
    let timer;
    try {
      return await Promise.race([
        chrome.runtime.sendMessage(message),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('پاسخ سرویس طول کشید؛ بخش‌های آماده حفظ شده‌اند.')), timeout); })
      ]);
    } finally { clearTimeout(timer); }
  }

  function applyUnit(unit, text, reviewPending) {
    // زمان گفتار معیار بهتری از طول متن انگلیسی برای تقسیمِ نسخهٔ سازگاری است.
    // رندر اصلی از unitFa استفاده می‌کند و جملهٔ طبیعی فارسی را دوباره بر اساس
    // ترتیب واژه‌های انگلیسی خرد نمی‌کند؛ parts فقط برای transcript قدیمی و
    // بازیابی تدریجی هر cue نگه داشته می‌شود.
    const weights = unit.members.map(i => Math.max(1, state.cues[i].end - state.cues[i].start));
    const parts = PFSSegmenter.splitPersianAcross(text, weights);
    unit.members.forEach((i, k) => {
      state.cues[i].fa = parts[k] || text;
      state.cues[i].reviewPending = reviewPending;
    });
    attachUnit(unit, text);
    state.revision++;
    state.partialDisplayReady = true;
  }

  /** جملهٔ کامل و بازهٔ آن را روی همهٔ خط‌های واحد می‌گذارد؛ نمایش و SRT از همین می‌خوانند. */
  function attachUnit(unit, text) {
    const first = unit.members[0];
    const last = unit.members[unit.members.length - 1];
    unit.members.forEach(i => {
      const cue = state.cues[i];
      cue.unitKey = `${first}:${last}`;
      cue.unitFa = text;
      cue.unitSource = unit.text;
      cue.unitStart = unit.start;
      cue.unitEnd = unit.end;
      cue.unitFirst = first;
      cue.unitLast = last;
    });
  }

  /**
   * بازسازی جملهٔ کامل بعد از خواندن کش.
   *
   * مرز واحدها از متن مبدأ قطعی به دست می‌آید، پس فقط خود جمله ذخیره می‌شود.
   * کش‌های قدیمی همان را هم ندارند؛ آنجا تکه‌ها به هم چسبانده می‌شوند تا
   * ویدیوهای قبلی بدون خرج دوبارهٔ سهمیه درست نمایش داده شوند. وقتی جمله از
   * تعداد خط‌ها کوتاه‌تر بوده، splitPersianAcross یک واژه را تکرار کرده است.
   */
  function restoreUnits(rows) {
    for (const unit of translationUnits()) {
      const parts = unit.members.map(i => state.cues[i].fa);
      if (!parts.every(part => typeof part === 'string' && part.trim())) continue;
      const saved = rows[unit.members[0]]?.unitFa;
      const singleWords = parts.every(part => !/\s/.test(part.trim()));
      const text = saved || parts
        .filter((part, k) => !singleWords || k === 0 || part !== parts[k - 1])
        .join(' ');
      attachUnit(unit, text);
    }
  }

  async function translateWithDraft(gen) {
    // پیش‌نویسِ سریع فوراً راه می‌افتد، اما ترجمهٔ نهایی تا آماده‌شدن واژه‌نامه
    // صبر می‌کند تا اصطلاحاتِ ابتدای ویدیو با ادامه ناسازگار نشوند. در عمل کاربر
    // متن موقت را می‌بیند و نخستین خروجی حرفه‌ای از همان ابتدا یکدست است.
    const draftWork = trackDraft(gen);
    const glossaryEngine = activeLlmEngine();
    if (LLM_ENGINES.includes(glossaryEngine) &&
        !state.glossary.topic && !state.glossary.terms.length) {
      await buildGlossary(gen);
      if (gen !== state.generation) return false;
      await checkpoint([], gen);
      if (gen !== state.generation) return false;
    }
    const finished = await translateCues(gen, false);
    await draftWork;
    return finished;
  }

  async function translateCues(gen, prepareGlossary = false) {
    const languageError = localTrackError();
    if (languageError) {
      setStatus('error', languageError);
      return false;
    }
    const units = translationUnits();
    const queue = new PFSWorkflow.TranslationQueue(units, state.cues);
    if (!queue.remaining) return true;
    let lastError = '', consecutiveFailures = 0, stopped = false, notice = '';
    const revisions = new Map();
    const engine = state.settings.engine;
    const maxBatch = LOCAL_ENGINES.includes(engine) ? 32
      : engine === 'gemini'
        ? (GEMINI_HEAVY_MODELS.includes(state.settings.geminiModel) ? GEMINI_HEAVY_BATCH_SIZE : GEMINI_BATCH_SIZE)
        : engine === 'routeway' ? ROUTEWAY_BATCH_SIZE : 8;
    // Gemini batches run in order: the next batch can use the completed Persian
    // context, and this tab does not burst requests into the minute quota.
    // Routeway هم ترتیبی: با سقف ۵ در دقیقه، موازی‌سازی فقط صف را در
    // سرویس‌ورکر جابه‌جا می‌کند و دسته‌ها را به مهلتِ انتظار نزدیک‌تر.
    const concurrency = engine === 'gemini' || engine === 'routeway' ? 1
      : LLM_ENGINES.includes(engine) ? 2 : 1;
    async function worker(once = false) {
      do {
        if (gen !== state.generation || stopped) return;
        const nowMs = (getVideo()?.currentTime || 0) * 1000 - state.settings.subtitleDelay;
        const ids = queue.take(nowMs, once ? 3 : maxBatch);
        if (!ids.length) return;
        const changed = [], succeeded = ids.map(() => false);
        ids.forEach(i => revisions.set(i, state.cues[units[i].members[0]].editVersion || 0));
        try {
          // Show local drafts before waiting for the cloud reviewer. A failed
          // review must never hide translations already available on the CPU.
          if (engine === 'hybrid' && ids.some(i => units[i].members.some(m => !state.cues[m].fa))) {
            const draft = await sendRuntime({
              ...translationMessage(ids.map(i => units[i].text), units[ids[0]].members[0], false, units[ids[ids.length - 1]].members.slice(-1)[0]), engine: 'local'
            }, 150000);
            if (gen !== state.generation) return;
            if (!draft?.ok) throw new Error(draft?.error || 'ترجمهٔ محلی آماده نشد');
            const draftChanged = [];
            ids.forEach((i, k) => {
              const unit = units[i], text = draft.translations?.[k];
              if ((state.cues[unit.members[0]].editVersion || 0) !== revisions.get(i)) return;
              if (typeof text !== 'string' || !text.trim()) return;
              applyUnit(unit, text.trim(), true);
              draftChanged.push(...unit.members);
            });
            if (draftChanged.length) { tick(); await checkpoint(draftChanged, gen); }
            if (gen !== state.generation) return;
          }
          const res = await sendRuntime(translationMessage(ids.map(i => units[i].text), units[ids[0]].members[0], false, units[ids[ids.length - 1]].members.slice(-1)[0]), LOCAL_ENGINES.includes(engine) ? 180000 : engine === 'routeway' || engine === 'gemini' ? 240000 : 120000);
          if (gen !== state.generation) return;
          if (!res?.ok) {
            const failure = new Error(res?.error || 'ارتباط با سرویس ترجمه برقرار نشد');
            failure.quotaExhausted = !!res?.quotaExhausted;
            throw failure;
          }
          if (res.fallbackNotice) notice = res.fallbackNotice;
          const pending = new Set(res.reviewPending || []);
          ids.forEach((i, k) => {
            const unit = units[i];
            // A manual retranslation wins over a request that started earlier.
            if ((state.cues[unit.members[0]].editVersion || 0) !== revisions.get(i)) {
              succeeded[k] = unit.members.every(m => state.cues[m].fa && !state.cues[m].reviewPending);
              return;
            }
            const tr = res.translations?.[k];
            if (typeof tr !== 'string' || !tr.trim()) return;
            applyUnit(unit, tr.trim(), pending.has(k));
            changed.push(...unit.members);
            succeeded[k] = !pending.has(k);
          });
          if (changed.length) { tick(); await checkpoint(changed, gen); }
          consecutiveFailures = succeeded.some(Boolean) ? 0 : consecutiveFailures + 1;
          if (succeeded.some(v => !v)) lastError = res.reviewError || 'بعضی بخش‌ها هنوز ترجمه یا بازبینی کامل ندارند.';
        } catch (err) {
          if (gen !== state.generation) return;
          lastError = err.message || String(err);
          consecutiveFailures++;
          // سهمیهٔ روزانه تمام شده: ادامهٔ صف فقط درخواستِ محکوم‌به‌شکست می‌فرستد.
          // در وضعیت هم ثبت می‌شود تا ادامهٔ خودکار بعد از جلو زدن، سهمیه را هدر ندهد.
          if (err && err.quotaExhausted) { stopped = true; state.quotaExhausted = true; }
        }
        if (gen !== state.generation) return;
        queue.finish(ids, succeeded);
        const ready = state.cues.filter(c => c.fa).length;
        setStatus('translating', 'در حال ترجمه؛ ' + ready.toLocaleString('fa-IR') + ' بخش آماده' + (notice ? ' — ' + notice : ''), 1 - queue.remaining / units.length);
        // Prevent a bad API key or offline server from triggering requests for every batch.
        if (consecutiveFailures >= 3) stopped = true;
        if (succeeded.some(v => !v) && !stopped) await sleep(800);
      } while (!once);
    }
    // First request covers only a few sentences around the playhead; show it immediately.
    await worker(true);
    if (gen !== state.generation) return false;
    // Spend the first provider slot on visible subtitles, then build terminology
    // for the remaining batches. Existing/manual terminology is used from the start.
    if (prepareGlossary && !stopped && queue.remaining &&
        !state.glossary.topic && !state.glossary.terms.length) {
      await buildGlossary(gen);
      if (gen !== state.generation) return false;
      await checkpoint([], gen);
      if (gen !== state.generation) return false;
    }
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    if (gen !== state.generation) return false;
    if (queue.remaining) {
      const kept = state.cues.filter(c => c.fa).length;
      const prefix = kept ? kept.toLocaleString('fa-IR') + ' بخش آماده حفظ شد. ' : 'ترجمه هنوز آماده نیست. ';
      setStatus('partial', prefix + 'برای بخش‌های باقی‌مانده «ادامهٔ ترجمه» را بزنید. ' + lastError, 1 - queue.remaining / units.length);
      return false;
    }
    return true;
  }

  // Checkpoints are serialized and merged by the service worker across tabs.
  async function loadCheckpoint(gen) {
    try {
      const res = await sendRuntime({ type: 'CACHE_READ', key: state.cacheId }, 10000);
      if (gen !== state.generation || !res?.entry || res.entry.total !== state.cues.length) return;
      for (const [index, row] of Object.entries(res.entry.rows || {})) {
        const cue = state.cues[Number(index)];
        if (cue && typeof row.fa === 'string') {
          cue.fa = row.fa;
          cue.reviewPending = !!row.reviewPending;
        }
      }
      restoreUnits(res.entry.rows || {});
      if (res.entry.glossary) state.glossary = res.entry.glossary;
      state.partialDisplayReady = state.cues.some(c => c.fa);
      state.revision++;
    } catch { /* Translation remains usable if storage is unavailable. */ }
  }

  async function checkpoint(indices, gen) {
    if (gen !== state.generation || !state.cacheId) return;
    const updates = [...new Set(indices)].map(i => {
      const cue = state.cues[i];
      return {
        i,
        fa: cue.fa || '',
        reviewPending: !!cue.reviewPending,
        // یک‌بار برای هر واحد؛ بقیه هنگام خواندن از translationUnits بازسازی می‌شود
        unitFa: cue.unitFirst === i ? cue.unitFa : undefined,
        at: Date.now()
      };
    });
    const msg = { type: 'CACHE_SAVE', key: state.cacheId, total: state.cues.length, updates, glossary: state.glossary };
    try {
      const res = await sendRuntime(msg, 15000);
      if (!res?.ok) throw new Error(res?.error || 'ذخیره نشد');
    } catch {
      if (gen === state.generation && !state.checkpointError) {
        state.checkpointError = true;
        showToast('فضای ذخیره یا ارتباط افزونه در دسترس نیست؛ ادامه پس از بستن صفحه ممکن است حفظ نشود.', 6000);
      }
    }
  }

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
      const original = document.createElement('div');
      original.className = 'pfs-original'; original.dir = 'auto';
      el.appendChild(original);
      player.appendChild(el);
    }
    applyOverlayStyle(el);
    return el;
  }

  function applyOverlayStyle(el) {
    metricsCache = null; // اندازهٔ فونت عوض شد؛ چیدمان باید تازه اندازه‌گیری شود
    el.style.setProperty('--pfs-font-size', state.settings.fontSize + 'px');
    el.classList.toggle('pfs-no-bg', !state.settings.showBackground);
    el.classList.toggle('pfs-bilingual', !!state.settings.bilingual && !state.nativePersian);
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
    if (ans >= 0 && tMs < cues[ans].end) return ans;
    return -1;
  }

  /** زمان لازم برای خواندن یک متن فارسی (میلی‌ثانیه). */
  function readingTimeMs(text) {
    const n = String(text || '').trim().length;
    if (!n) return MIN_ON_SCREEN_MS;
    return Math.max(MIN_ON_SCREEN_MS, Math.round((n / READ_CPS) * 1000));
  }

  /** نمای واحد معنایی برای رندر؛ دادهٔ cue اصلی را برای مسیرهای قدیمی حفظ می‌کند. */
  function displayShape(i) {
    const cue = state.cues[i];
    if (!cue) return null;
    if (!cue.unitFa || !Number.isInteger(cue.unitFirst) || !Number.isInteger(cue.unitLast)) {
      return { cue, first: i, last: i, start: cue.start, end: cue.end, fa: cue.fa, text: cue.text };
    }
    return {
      cue,
      first: cue.unitFirst,
      last: cue.unitLast,
      start: Number.isFinite(cue.unitStart) ? cue.unitStart : state.cues[cue.unitFirst]?.start ?? cue.start,
      end: Number.isFinite(cue.unitEnd) ? cue.unitEnd : state.cues[cue.unitLast]?.end ?? cue.end,
      fa: cue.unitFa,
      text: cue.unitSource || state.cues.slice(cue.unitFirst, cue.unitLast + 1).map(item => item.text).join(' ')
    };
  }

  /**
   * لحظه‌ای که خط باید از صفحه برود.
   *
   * از پایان گفتار شروع می‌کنیم و تا جایی که لازم است کش می‌آید تا خواندنش
   * تمام شود — ولی هرگز روی خط بعدی نمی‌افتد و بیش از سقف هم نمی‌ماند
   * (وگرنه در سکوتِ طولانی، جملهٔ قدیمی روی صفحه جا خوش می‌کند).
   */
  function displayEndMs(i) {
    const shape = displayShape(i);
    if (!shape) return 0;
    const need = readingTimeMs(shape.fa || shape.text);
    /*
     * بعد از پایان گفتار هم بمان — چه خواندن لازم داشته باشد چه نه.
     * (نسخهٔ اول فقط وقتی کش می‌آمد که خواندن از گفتار طولانی‌تر بود؛ ولی
     *  خالی‌شدن صفحه در مکث‌ها ربطی به سرعت خواندن ندارد. جملهٔ کوتاهی که
     *  دو ثانیه سکوت بعدش دارد، باز هم چشمک می‌زد.)
     */
    let end = Math.max(shape.end + MAX_HOLD_AFTER_END_MS, shape.start + need);
    end = Math.min(end, shape.start + MAX_ON_SCREEN_MS); // سقف مطلق
    const next = state.cues[shape.last + 1];
    if (next) end = Math.min(end, next.start); // هرگز روی خط بعدی نیفت
    return Math.max(end, shape.end); // دست‌کم تا پایان گفتار
  }

  /**
   * اندیس خطی که همین حالا باید دیده شود.
   *
   * با findCueIndex فرق دارد: آن یکی فقط «کدام خط در حال گفته‌شدن است» را
   * می‌گوید (که برای دوبله درست است)، این یکی «کدام خط باید روی صفحه باشد».
   */
  function findDisplayIndex(tMs) {
    const idx = findCueIndex(tMs);
    if (idx >= 0) return idx;
    // بین دو خط: اگر هنوز در پنجرهٔ نمایشِ خط قبلی هستیم، همان بماند
    const cues = state.cues;
    let lo = 0;
    let hi = cues.length - 1;
    let prev = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (cues[mid].start <= tMs) { prev = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return prev >= 0 && tMs < displayEndMs(prev) ? prev : -1;
  }

  /**
   * کدام «صفحه» از متن باید الان دیده شود.
   *
   * پیش‌تر صفحه با کسرِ خطیِ زمانِ گفتار انتخاب می‌شد؛ یعنی اگر ترجمه سه
   * صفحه می‌شد، هر صفحه یک‌سومِ مدت گفتار را می‌گرفت — گاهی کمتر از نیم
   * ثانیه، که عملاً خوانده نمی‌شد و شبیه «پریدن به خط بعد» دیده می‌شد.
   * حالا سهم هر صفحه روی **پنجرهٔ نمایش** (شاملِ زمانِ نگه‌داشتن) پخش
   * می‌شود و کفِ MIN_PAGE_MS دارد.
   */
  function pickPage(pages, startMs, endMs, tMs) {
    if (pages.length <= 1) return 0;
    const span = Math.max(1, endMs - startMs);
    const total = pages[0].total || 1;
    const even = span / pages.length; // وقتی پنجره برای همه کم است
    let acc = startMs;
    for (let i = 0; i < pages.length; i++) {
      const words = pages[i].end - pages[i].start;
      acc += Math.max(Math.min(MIN_PAGE_MS, even), span * (words / total));
      if (tMs < acc) return i;
    }
    return pages.length - 1;
  }

  /** نخستین خطی که هنوز شروع نشده — برای پیش‌ساخت صدا در فاصلهٔ بین خطوط. */
  function findNextCueIndex(tMs) {
    const cues = state.cues;
    let lo = 0;
    let hi = cues.length - 1;
    let ans = cues.length; // چیزی جلوتر نیست
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (cues[mid].start >= tMs) {
        ans = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    return ans;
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

  const measureCanvas = document.createElement('canvas');
  const measureContext = measureCanvas.getContext('2d');

  /*
   * کشِ مشخصات چیدمان (عرض، فونت، حاشیه).
   *
   * خواندنشان گران است: getComputedStyle سبک را بازمحاسبه می‌کند و
   * clientWidth صفحه را reflow. حلقهٔ نمایش هر ۸۰ms اجرا می‌شود، پس این کار
   * حدود ۱۲ بار در ثانیه تکرار می‌شد — درحالی‌که این مقدارها فقط با تغییر
   * اندازهٔ پخش‌کننده (تمام‌صفحه، تغییر اندازهٔ پنجره) یا تنظیمات فونت عوض
   * می‌شوند.
   *
   * افزونه شنوندهٔ resize ندارد. بی‌اعتبارسازی صریح یعنی اگر مسیری جا بیفتد،
   * چیدمانِ کهنه روی صفحه می‌ماند — که باگِ دیدنی است. پس عمداً کشِ
   * کوتاه‌عمر: حداکثر ۴۰۰ms کهنگی که به چشم نمی‌آید و خودش جبران می‌شود.
   * تغییر تنظیمات هم بی‌درنگ کش را می‌اندازد (applyOverlayStyle).
   */
  const METRICS_TTL_MS = 5000;
  let metricsCache = null;
  let observedOverlay = null;
  const overlayResizeObserver = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => { metricsCache = null; clearRender(); tick(); })
    : null;

  function overlayMetrics(overlay, textEl, originalEl) {
    if (overlayResizeObserver && observedOverlay !== overlay) {
      if (observedOverlay) overlayResizeObserver.unobserve(observedOverlay);
      overlayResizeObserver.observe(overlay);
      observedOverlay = overlay;
    }
    const now = Date.now();
    if (metricsCache && metricsCache.overlay === overlay
      && now - metricsCache.at < METRICS_TTL_MS) {
      return metricsCache;
    }
    const style = getComputedStyle(textEl);
    metricsCache = {
      overlay,
      at: now,
      width: Math.max(40, overlay.clientWidth
        - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 8),
      fontSize: style.fontSize,
      font: style.font,
      originalFont: getComputedStyle(originalEl).font
    };
    return metricsCache;
  }
  function renderCue(cue, idx, tMs) {
    const overlay = ensureOverlay();
    if (!overlay) return;
    const shape = displayShape(idx);
    if (shape && shape.fa) {
      cue = {
        ...cue,
        fa: shape.fa,
        text: shape.text,
        start: shape.start,
        end: shape.end,
        // ترتیب کلمات فارسی با انگلیسی یکی نیست؛ نمایش تدریجی در سطح جمله
        // باید خطی باشد، نه بر اساس offset واژه‌های متن مبدأ.
        wordOffsets: null
      };
      idx = shape.first;
    }
    const textEl = overlay.querySelector('.pfs-text');
    const originalEl = overlay.querySelector('.pfs-original');
    const metrics = overlayMetrics(overlay, textEl, originalEl);
    const width = metrics.width;
    const layoutKey = [idx, cue.fa, cue.text, width, metrics.fontSize, state.settings.subtitleLines, state.settings.bilingual].join('|');
    if (rendered.layoutKey !== layoutKey) {
      measureContext.font = metrics.font;
      const measure = text => measureContext.measureText(text).width;
      const pages = PFSWorkflow.layoutPages(cue.fa, width, measure, Number(state.settings.subtitleLines) === 1 ? 1 : 2);
      measureContext.font = metrics.originalFont;
      const originalPages = PFSWorkflow.layoutPages(cue.text, width, measure, 1);
      rendered = { idx, fa: cue.fa, count: -1, page: -1, originalPage: -1, pages, originalPages, layoutKey };
    }
    const fraction = Math.max(0, Math.min(0.99999, (tMs - cue.start) / Math.max(1, cue.end - cue.start)));
    const pages = rendered.pages;
    if (!pages.length) return;
    const pageIndex = pickPage(pages, cue.start, displayEndMs(shape ? shape.first : idx), tMs);
    const page = pages[pageIndex];
    if (rendered.page !== pageIndex) {
      textEl.replaceChildren();
      for (const words of page.lines) {
        const line = document.createElement('span'); line.className = 'pfs-line';
        words.forEach((word, i) => {
          if (i) line.append(document.createTextNode(' '));
          const span = document.createElement('span'); span.className = 'pfs-word'; span.textContent = word; line.append(span);
        });
        textEl.append(line);
      }
      rendered.page = pageIndex; rendered.count = -1;
    }
    const visible = state.settings.progressiveReveal
      ? Math.max(1, Math.min(page.end - page.start, Math.ceil((computeRevealFraction(cue, tMs) + 0.05) * page.total) - page.start))
      : page.end - page.start;
    if (rendered.count !== visible) {
      textEl.querySelectorAll('.pfs-word').forEach((span, i) => span.classList.toggle('pfs-word-on', i < visible));
      rendered.count = visible;
    }
    const sourceIndex = Math.min(rendered.originalPages.length - 1, Math.floor(fraction * rendered.originalPages.length));
    if (sourceIndex !== rendered.originalPage) {
      originalEl.textContent = rendered.originalPages[sourceIndex]?.lines[0].join(' ') || '';
      rendered.originalPage = sourceIndex;
    }
    overlay.classList.add('pfs-visible');
  }

  let transcript = null;
  function ensureTranscript() {
    if (!transcript) transcript = PFSTranscript.create({
      getState: () => state,
      onSeek: start => { const video = getVideo(); if (video) { video.currentTime = Math.max(0, (start + state.settings.subtitleDelay) / 1000); tick(); } },
      onRetranslate: retranslateCue, onExport: exportSrt, onRetry: () => run('retry')
    });
    transcript.refresh();
    return transcript;
  }
  function exportSrt(bilingual = state.settings.bilingual) {
    const text = PFSWorkflow.toSrt(state.cues, Number(state.settings.subtitleDelay) || 0, bilingual && !state.nativePersian);
    if (!text) throw new Error('هنوز ترجمه‌ای برای دریافت آماده نیست.');
    const partial = state.cues.some(c => !c.fa || c.reviewPending);
    const url = URL.createObjectURL(new Blob(['\uFEFF' + text], { type: 'application/x-subrip;charset=utf-8' }));
    const a = document.createElement('a'); a.href = url;
    a.download = (state.videoId || 'subtitles') + (bilingual ? '.fa-original' : '.fa') + (partial ? '.partial' : '') + '.srt';
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    showToast(partial ? 'فایل شامل ترجمه‌های آماده است؛ بعضی بخش‌ها هنوز کامل نیستند.' : 'فایل زیرنویس آمادهٔ دریافت است.');
  }
  async function retranslateCue(index) {
    if (state.nativePersian) throw new Error('این ترک از قبل فارسی است؛ برای بازترجمه، ترک زبان اصلی را انتخاب کنید.');
    if (!state.cacheId || !Number.isInteger(index) || !state.cues[index]) throw new Error('جمله‌ای برای بازترجمه انتخاب نشده است.');
    const unit = translationUnits().find(u => u.members.includes(index));
    if (!unit || unit.members.some(i => state.retranslating.has(i))) throw new Error('بازترجمهٔ این جمله در حال انجام است.');
    const gen = state.generation;
    unit.members.forEach(i => { state.retranslating.add(i); state.cues[i].editVersion = (state.cues[i].editVersion || 0) + 1; });
    state.revision++; transcript?.refresh();
    try {
      const res = await sendRuntime(translationMessage([unit.text], unit.members[0], true, unit.members[unit.members.length - 1]));
      if (gen !== state.generation) throw new Error('ویدیو یا تنظیمات تغییر کرده است.');
      const tr = res?.translations?.[0];
      if (!res?.ok || typeof tr !== 'string' || !tr.trim()) throw new Error(res?.error || 'بازترجمه انجام نشد؛ ترجمهٔ قبلی حفظ شد.');
      if (res.reviewPending?.includes(0)) throw new Error('بازبین پاسخ نداد؛ ترجمهٔ قبلی حفظ شد.');
      applyUnit(unit, tr.trim(), false);
      dubReset(); clearRender();
      await checkpoint(unit.members, gen);
      tick();
    } finally {
      if (gen === state.generation) { unit.members.forEach(i => state.retranslating.delete(i)); state.revision++; transcript?.refresh(); }
    }
  }

  // ------------------------------------------------- دوبلهٔ صوتی فارسی

  /*
   * هر خط زیرنویس یک کلیپ صوتی جدا است که کمی جلوتر از زمان پخش ساخته
   * می‌شود. سه نکتهٔ اصلی:
   *
   *   ۱. طول گفتار فارسی با بازهٔ خط یکی نیست. کلیپ تا سقف dubMaxRate تند
   *      می‌شود تا تا شروع خط بعد تمام شود؛ بیش از آن نامفهوم می‌شود و
   *      ترجیح می‌دهیم کمی سرریز کند.
   *   ۲. همه‌چیز از حلقهٔ tick هدایت می‌شود، نه از رویدادهای video. با
   *      ناوبری SPA یوتیوب عنصر video عوض می‌شود و listenerها نشت می‌کنند.
   *   ۳. پرش زمانی (seek) با مقایسهٔ زمان دو تیک تشخیص داده می‌شود؛ بعد از
   *      آن نشانه‌های «گفته شد» پاک می‌شوند تا خط دوباره خوانده شود.
   */

  const DUB_PREFETCH = 6; // چند خط جلوتر صدا آماده شود
  const DUB_BATCH = 6; // حداکثر خط در هر درخواست به سرور
  const DUB_CACHE_MAX = 48; // کلیپ‌های نگه‌داشته‌شده در حافظه
  const DUB_SEEK_MS = 1000; // اختلاف زمانی بیشتر از این یعنی کاربر پرش کرده
  // اگر بیشتر از این مقدار از شروع خط گذشته باشد، دیگر خوانده نمی‌شود
  const DUB_LATE_MS = 1500;

  const dub = {
    clips: new Map(), // idx -> {url, duration}
    pending: new Set(), // idxهایی که درخواستشان در راه است
    order: [], // ترتیب ساخت، برای حذف قدیمی‌ترها
    audio: null,
    playingIdx: -1,
    spoken: new Set(),
    duck: null, // {saved, applied}
    lastTMs: -1,
    gen: -1, // نسل اجرای فعلی؛ پاسخ‌های کهنه دور ریخته می‌شوند
    warned: false // پیام خطا فقط یک‌بار نشان داده شود
  };

  function dubOn() {
    return state.settings.enabled && state.settings.dubEnabled;
  }

  function b64ToBlobUrl(b64, mime) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return URL.createObjectURL(new Blob([bytes], { type: mime || 'audio/wav' }));
  }

  function dubStopAudio() {
    if (dub.audio) {
      dub.audio.pause();
      dub.audio.src = '';
      dub.audio = null;
    }
    dub.playingIdx = -1;
  }

  function dubDuckOn(video) {
    if (dub.duck || video.muted) return;
    const saved = video.volume;
    const target = Math.max(0, Math.min(1, saved * state.settings.dubDuck));
    video.volume = target;
    dub.duck = { saved, applied: target };
  }

  function dubDuckOff(video) {
    if (!dub.duck) return;
    // اگر کاربر خودش لغزندهٔ صدا را جابه‌جا کرده، انتخابش را خراب نکن
    if (Math.abs(video.volume - dub.duck.applied) < 0.02) {
      video.volume = dub.duck.saved;
    }
    dub.duck = null;
  }

  /** توقف کامل دوبله و برگرداندن صدای اصلی — بدون پاک کردن کش. */
  function dubSilence() {
    dubStopAudio();
    const video = getVideo();
    if (video) dubDuckOff(video);
  }

  /** پاک‌سازی کامل هنگام تغییر ویدیو یا خاموش شدن دوبله. */
  function dubReset() {
    dubSilence();
    for (const clip of dub.clips.values()) URL.revokeObjectURL(clip.url);
    dub.clips.clear();
    dub.pending.clear();
    dub.order.length = 0;
    dub.spoken.clear();
    dub.lastTMs = -1;
    dub.warned = false;
  }

  function dubEvict() {
    while (dub.order.length > DUB_CACHE_MAX) {
      const old = dub.order.shift();
      if (old === dub.playingIdx) {
        dub.order.push(old); // در حال پخش است؛ بعداً حذفش کن
        break;
      }
      const clip = dub.clips.get(old);
      if (clip) {
        URL.revokeObjectURL(clip.url);
        dub.clips.delete(old);
      }
    }
  }

  /** ساخت صدای خطوط [idx, idx+DUB_PREFETCH) که هنوز آماده نیستند. */
  function dubPrefetch(idx) {
    const wanted = [];
    const upto = Math.min(state.cues.length, idx + DUB_PREFETCH);
    for (let i = Math.max(0, idx); i < upto; i++) {
      if (dub.clips.has(i) || dub.pending.has(i)) continue;
      const cue = state.cues[i];
      if (!cue || !cue.fa || !cue.fa.trim()) continue;
      wanted.push(i);
      if (wanted.length >= DUB_BATCH) break;
    }
    if (!wanted.length) return;

    const gen = state.generation;
    for (const i of wanted) dub.pending.add(i);

    chrome.runtime.sendMessage({
      type: 'LOCAL_SPEAK',
      localUrl: state.settings.localUrl,
      voice: state.settings.dubVoice || '',
      // length_scale در Piper معکوس سرعت است: بزرگ‌تر = کندتر
      lengthScale: 1 / (state.settings.dubSpeed || 1),
      lines: wanted.map((i) => state.cues[i].fa)
    }, (res) => {
      for (const i of wanted) dub.pending.delete(i);
      if (chrome.runtime.lastError) return;
      if (gen !== state.generation) return; // ویدیو عوض شده
      if (!res || !res.ok) {
        if (!dub.warned) {
          dub.warned = true;
          showToast('دوبله ناموفق: ' + ((res && res.error) || 'سرور محلی'), 6000);
        }
        return;
      }
      const clips = res.clips || [];
      for (let k = 0; k < wanted.length; k++) {
        const clip = clips[k];
        if (!clip || clip.empty || !clip.audio) continue;
        const i = wanted[k];
        if (dub.clips.has(i)) continue;
        dub.clips.set(i, {
          url: b64ToBlobUrl(clip.audio, res.mime),
          duration: clip.duration || 0
        });
        dub.order.push(i);
      }
      dubEvict();
    });
  }

  /**
   * ضریب تندکردن کلیپ تا در فاصلهٔ تا خط بعد جا شود.
   * سرعت پخش خود ویدیو هم ضرب می‌شود تا در حالت ۱٫۵× دوبله عقب نماند.
   */
  function dubRate(idx, duration, video) {
    const cue = state.cues[idx];
    const next = state.cues[idx + 1];
    const budgetMs = ((next ? next.start : cue.end) - cue.start) || 0;
    const base = video.playbackRate || 1;
    if (budgetMs <= 0 || duration <= 0) return base;
    const need = (duration * 1000) / budgetMs;
    return base * Math.max(1, Math.min(state.settings.dubMaxRate, need));
  }

  function dubPlay(idx, video) {
    const clip = dub.clips.get(idx);
    if (!clip) return;
    dubStopAudio();
    const audio = new Audio(clip.url);
    audio.playbackRate = dubRate(idx, clip.duration, video);
    audio.onended = () => {
      if (dub.playingIdx === idx) {
        dub.playingIdx = -1;
        dubDuckOff(video);
      }
    };
    dub.audio = audio;
    dub.playingIdx = idx;
    dub.spoken.add(idx);
    dubDuckOn(video);
    audio.play().catch(() => {
      // سیاست پخش خودکار مرورگر جلویش را گرفت — صدای اصلی را برگردان
      dubStopAudio();
      dubDuckOff(video);
    });
  }

  function dubTick(tMs, idx, video) {
    if (!dubOn()) {
      if (dub.audio || dub.duck) dubSilence();
      return;
    }

    // پرش زمانی: خط‌های گفته‌شده را از نو قابل خواندن کن
    if (dub.lastTMs >= 0 && Math.abs(tMs - dub.lastTMs) > DUB_SEEK_MS) {
      dubStopAudio();
      dub.spoken.clear();
    }
    dub.lastTMs = tMs;

    // مکث/پخش ویدیو را آینه کن
    if (dub.audio) {
      if (video.paused && !dub.audio.paused) dub.audio.pause();
      else if (!video.paused && dub.audio.paused) dub.audio.play().catch(() => {});
    }

    if (idx < 0) {
      // بین دو خط: اگر کلیپ هنوز در حال پخش است بگذار تمام شود
      if (!dub.audio) dubDuckOff(video);
      dubPrefetch(findNextCueIndex(tMs));
      return;
    }

    dubPrefetch(idx);

    if (dub.playingIdx === idx || dub.spoken.has(idx)) return;
    const cue = state.cues[idx];
    // اگر کاربر وسط خط وارد شده، خواندن کاملِ آن گیج‌کننده است
    if (tMs - cue.start > DUB_LATE_MS) {
      dub.spoken.add(idx);
      return;
    }
    if (dub.clips.has(idx)) dubPlay(idx, video);
  }

  function tick() {
    if (state.cues.length || transcript) ensureTranscript();
    const canDisplay = state.status === 'ready' || state.partialDisplayReady;
    if (!state.settings.enabled || !state.cues.length || !canDisplay) {
      clearRender();
      dubSilence();
      return;
    }
    const player = getPlayer();
    const video = getVideo();
    if (!player || !video) {
      clearRender();
      return;
    }
    // هنگام پخش تبلیغ، زیرنویس را پنهان کن و دوبله را ساکت نگه دار
    if (player.classList.contains('ad-showing')) {
      clearRender();
      dubSilence();
      return;
    }
    const tMs = video.currentTime * 1000 - (Number(state.settings.subtitleDelay) || 0);
    const idx = findCueIndex(tMs);

    // دوبله پیش از رندر: حتی وقتی خطی برای نمایش نیست (فاصلهٔ بین خطوط)
    // باید کلیپ در حال پخش ادامه یابد و خط‌های بعدی پیش‌ساخته شوند.
    dubTick(tMs, idx, video);

    transcript?.highlight(idx);

    // نمایش پنجرهٔ خودش را دارد: خط تا شروع خط بعدی می‌ماند تا در مکث‌ها
    // صفحه خالی نشود. دوبله همچنان از idxِ گفتار پیروی می‌کند.
    const displayIdx = findDisplayIndex(tMs);
    const cue = displayIdx >= 0 ? state.cues[displayIdx] : null;
    if (!cue || !cue.fa) {
      clearRender();
      return;
    }
    renderCue(cue, displayIdx, tMs);
  }

  // ------------------------------------------------- هماهنگ‌کننده اصلی

  async function run(trigger) {
    const gen = ++state.generation;
    lastHref = location.href;

    state.cues = [];
    state.tracks = [];
    state.activeTrack = null;
    state.progress = 0;
    state.partialDisplayReady = false;
    state.quotaExhausted = false;
    lastAutoResumeAt = 0;
    state.cacheId = null;
    state.nativePersian = false;
    state.glossary = { topic: '', register: '', terms: [] };
    state.retranslating = new Set();
    state.checkpointError = false;
    state.revision++;
    clearRender();
    dubReset(); // کلیپ‌های ویدیوی قبلی به درد این یکی نمی‌خورند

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
    const languageError = localTrackError(track);
    if (languageError) {
      setStatus('error', languageError);
      return;
    }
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
        state.nativePersian = true;
        result.cues.forEach((c) => (c.fa = c.text));
        setStatus('ready', `آماده — ${result.cues.length} خط`, 1);
        showToast('زیرنویس فارسی آماده شد ✓', 2500);
        return;
      }

      const cacheId = await PFSWorkflow.fingerprint(videoId, track.id, state.cues, state.settings, document.title);
      if (gen !== state.generation) return;
      state.cacheId = cacheId;
      await loadCheckpoint(gen);
      if (gen !== state.generation) return;
      tick();
      if (state.cues.every(c => c.fa && !c.reviewPending)) {
        setStatus('ready', 'آماده — از ترجمهٔ ذخیره‌شده', 1);
        return;
      }

      // موتورهای مدل‌زبانی نیاز به کلید API دارند
      if (missingApiKey()) {
        const info = LLM_ENGINE_INFO[activeLlmEngine()];
        const where = (info && info.label) || 'هوش مصنوعی';
        setStatus(
          'error',
          `برای ترجمهٔ حرفه‌ای، کلید ${where} API را در پنل افزونه وارد کنید (یا موتور را به «گوگل رایگان» تغییر دهید).`
        );
        showToast('کلید API وارد نشده — روی آیکون افزونه بزنید');
        return;
      }

      // ترجمه با سرویس خارجی
      setStatus('translating', 'در حال ترجمه…', 0);
      const finished = await trackTranslation(translateWithDraft(gen));
      if (!finished || gen !== state.generation) return;

      setStatus('ready', `آماده — ${result.cues.length} خط`, 1);
      showToast('زیرنویس فارسی آماده شد ✓', 2500);
    } catch (e) {
      if (gen !== state.generation) return;
      setStatus('error', (e && e.message) || String(e));
      showToast('خطا در دریافت یا ترجمه زیرنویس');
    }
  }

  // ------------------------------------------------- تنظیمات

  /*
   * مهاجرت یک‌باره به «خودکار» (همیشه جدیدترین مدل). فقط کسانی که هنوز
   * پیش‌فرضِ قدیمی (3.8 Flash) را داشتند منتقل می‌شوند؛ پرچم تضمین می‌کند اگر
   * کاربر بعداً عمداً 3.8 را برگزید، دوباره عوض نشود. مدلِ بازنشسته (2.5، 3.5،
   * 3.7 و…) همیشه به خودکار برمی‌گردد.
   */
  function migrateGeminiDefault(settings) {
    const usable = geminiModelUsable(settings.geminiModel);
    if (settings.geminiModelMigratedAuto && usable) return;
    if (!usable || settings.geminiModel === 'gemini-3.8-flash') settings.geminiModel = GEMINI_AUTO;
    settings.geminiModelMigratedAuto = true;
    try {
      Promise.resolve(chrome.storage.sync.set({
        geminiModel: settings.geminiModel, geminiModelMigratedAuto: true
      })).catch(() => {});
    } catch { /* ذخیره اختیاری است */ }
  }

  async function loadSettings() {
    try {
      const stored = await chrome.storage.sync.get(DEFAULT_SETTINGS);
      const localDefaults = { customGlossary: '', secretsMigratedLocal: false };
      SECRET_SETTING_KEYS.forEach(key => { localDefaults[key] = ''; });
      const local = await chrome.storage.local.get(localDefaults);
      if (!local.secretsMigratedLocal) {
        const migrated = {};
        SECRET_SETTING_KEYS.forEach(key => {
          if (!local[key] && stored[key]) migrated[key] = stored[key];
        });
        await chrome.storage.local.set({ ...migrated, secretsMigratedLocal: true });
        await chrome.storage.sync.remove(SECRET_SETTING_KEYS);
        Object.assign(local, migrated, { secretsMigratedLocal: true });
      }
      const localSecrets = {};
      SECRET_SETTING_KEYS.forEach(key => { localSecrets[key] = local[key] || ''; });
      state.settings = {
        ...DEFAULT_SETTINGS, ...stored, ...localSecrets,
        customGlossary: local.customGlossary
      };
      migrateGeminiDefault(state.settings);
    } catch { /* با پیش‌فرض‌ها ادامه بده */ }
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync' && area !== 'local') return;
    if (area === 'local') {
      changes = Object.fromEntries(Object.entries(changes).filter(([key]) =>
        key === 'customGlossary' || SECRET_SETTING_KEYS.includes(key)
      ));
      if (!Object.keys(changes).length) return;
    }
    let needRerun = false;
    for (const [key, change] of Object.entries(changes)) {
      if (!(key in state.settings)) continue;
      const old = state.settings[key];
      state.settings[key] = change.newValue === undefined ? DEFAULT_SETTINGS[key] : change.newValue;
      if (
        ['enabled', 'engine', 'libreUrl', 'libreApiKey', 'claudeApiKey', 'claudeModel',
          'geminiApiKey', 'geminiModel', 'geminiThinking', 'geminiAutoNew', 'deepseekApiKey', 'deepseekModel',
          'openrouterApiKey', 'openrouterModel', 'huggingfaceApiKey', 'huggingfaceModel',
          'aihubmixApiKey', 'aihubmixModel',
          'aihubmixBaseUrl', 'baiApiKey', 'baiModel',
          'codecraftApiKey', 'codecraftModel', 'routewayApiKey', 'routewayModel',
          'localUrl', 'repairEngine',
          'confidenceGate', 'translationStyle', 'customGlossary'].includes(key) &&
        old !== change.newValue
      ) {
        needRerun = true;
      }
      // صدا و سرعت داخل خودِ کلیپ پخته شده‌اند؛ با تغییرشان کش بی‌اعتبار است
      if (['dubVoice', 'dubSpeed', 'subtitleDelay'].includes(key) && old !== change.newValue) {
        dubReset();
      } else if (key === 'dubEnabled' && !change.newValue) {
        dubSilence();
      }
    }
    const overlay = document.querySelector('.pfs-overlay');
    if (overlay) applyOverlayStyle(overlay);
    clearRender();
    state.revision++;
    tick();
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
        readyCount: state.cues.filter(c => c.fa).length,
        totalCount: state.cues.length,
        pendingCount: state.cues.filter(c => !c.fa || c.reviewPending).length,
        nativePersian: state.nativePersian,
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
    } else if (msg.type === 'OPEN_TRANSCRIPT') {
      ensureTranscript().toggle(true); sendResponse({ ok: true });
    } else if (msg.type === 'EXPORT_SRT') {
      try { exportSrt(msg.bilingual); sendResponse({ ok: true }); }
      catch (err) { sendResponse({ ok: false, error: err.message }); }
    } else if (msg.type === 'RETRANSLATE_CURRENT') {
      const index = findCueIndex((getVideo()?.currentTime || 0) * 1000 - state.settings.subtitleDelay);
      retranslateCue(index).then(() => sendResponse({ ok: true })).catch(err => sendResponse({ ok: false, error: err.message }));
      return true;
    } else if (msg.type === 'SET_TRACK') {
      state.selectedTrackId = msg.trackId || 'auto';
      run('track-changed');
      sendResponse({ ok: true });
    } else if (msg.type === 'RETRY') {
      run('retry');
      sendResponse({ ok: true });
    }
    return false; // همه پاسخ‌ها همگام هستند
  });

  // ------------------------------------------------- ناوبری SPA و راه‌اندازی

  let lastHref = location.href;
  /*
   * واکنش فوری به جابه‌جایی ویدیو (عقب/جلو زدن یا کشیدن نوار پیشرفت).
   *
   * حلقهٔ نمایش هنگام پخش هر ۸۰ میلی‌ثانیه و هنگام توقف هر ۳۰۰ میلی‌ثانیه اجرا
   * می‌شود و افزونه هیچ واکنشی به خودِ جابه‌جایی نداشت. اندازه‌گیری روی کد واقعی:
   *   • در حالت توقف، خط قبلی تا ۲۶۰ میلی‌ثانیه روی تصویر جدید می‌ماند؛
   *   • هنگام کشیدن نوار، در ۸۸٪ مدت خطِ اشتباه دیده می‌شد و زیرنویس بین
   *     خط‌های کهنه می‌پرید (۱۰ ← ۱۱ ← ۱۷، وقتی تصویر روی ۲۳ بود).
   * حالا هر جابه‌جایی بی‌درنگ یک tick می‌زند.
   *
   * محو/ظاهرشدنِ نرم برای پخش عادی خوب است، ولی بعد از جابه‌جایی فقط خط کهنه را
   * بیشتر روی صفحه نگه می‌دارد؛ پس تا جابه‌جایی آرام نگیرد، تعویض بی‌درنگ است.
   *
   * رویدادهای رسانه حباب نمی‌زنند ولی از فاز capture می‌گذرند؛ یک شنونده روی
   * document کافی است، حتی اگر یوتیوب عنصر ویدیو را عوض کند.
   */
  /*
   * ادامهٔ خودکار ترجمه بعد از جلو/عقب زدن ویدیو.
   *
   * باگ گزارش‌شده: با جلو زدن، زیرنویس قطع می‌شد و فقط با «ادامهٔ ترجمه»
   * برمی‌گشت. دو علت با هم این رفتار را می‌ساختند:
   *   ۱. پیش‌نویس فوری فقط اطراف محلِ اولیهٔ پخش را پر می‌کرد و تمام می‌شد.
   *   ۲. ترجمهٔ اصلی بعد از چند شکست پیاپی یا تمام‌شدن سهمیه می‌ایستاد و هیچ
   *      چیز دوباره راهش نمی‌انداخت. اطراف محل پخش ترجمه شده بود، پس کاربر
   *      تا جلو نمی‌زد متوجه توقف نمی‌شد.
   *
   * حالا وقتی جابه‌جایی آرام گرفت و محل تازه زیرنویس ندارد:
   *   • پیش‌نویس رایگان برای همان‌جا فرستاده می‌شود (مستقل از سهمیهٔ موتور اصلی)؛
   *   • اگر ترجمهٔ اصلی ایستاده بود، از محل تازه ادامه می‌یابد — مگر سهمیه
   *     تمام شده باشد، که تلاش دوباره فقط درخواست هدر می‌دهد.
   * اگر ترجمهٔ اصلی در جریان است کاری با آن نمی‌شود؛ صفِ آن در هر دسته محل
   * پخش را دوباره می‌سنجد و خودش به محل تازه می‌رود.
   */
  const SEEK_RESUME_DEBOUNCE_MS = 400; // کشیدن نوار = چند جابه‌جایی؛ فقط محل نهایی مهم است
  const SEEK_RESUME_WINDOW_MS = 60000; // «محل تازه» = از کمی قبل تا یک دقیقه بعدِ محل پخش
  const AUTO_RESUME_MIN_GAP_MS = 15000; // سرویسِ خراب با هر جابه‌جایی دوباره کوبیده نشود
  let activeTranslation = null;
  let activeDraft = null;
  let lastAutoResumeAt = 0;
  let seekResumeTimer = null;

  /** ترجمهٔ اصلیِ در جریان را ثبت می‌کند تا اجرای دومی همزمان راه نیفتد. */
  function trackTranslation(promise) {
    activeTranslation = promise;
    const clear = () => { if (activeTranslation === promise) activeTranslation = null; };
    promise.then(clear, clear);
    return promise;
  }

  /** پیش‌نویس فوری؛ اگر یکی در جریان است همان کافی است (محل پخش را خودش دنبال می‌کند). */
  function trackDraft(gen) {
    if (activeDraft) return activeDraft;
    const promise = quickDraft(gen).catch(() => {});
    activeDraft = promise;
    promise.then(() => { if (activeDraft === promise) activeDraft = null; });
    return promise;
  }

  function untranslatedNear(nowMs) {
    return state.cues.some(c =>
      !c.fa && c.end >= nowMs - 2000 && c.start <= nowMs + SEEK_RESUME_WINDOW_MS);
  }

  async function resumeTranslation(gen) {
    setStatus('translating', 'ادامهٔ ترجمه از محل جدید…', state.progress || 0);
    try {
      const finished = await trackTranslation(translateWithDraft(gen));
      if (!finished || gen !== state.generation) return;
      setStatus('ready', 'آماده — ' + state.cues.length.toLocaleString('fa-IR') + ' خط', 1);
    } catch (e) {
      if (gen === state.generation) setStatus('partial', (e && e.message) || String(e));
    }
  }

  function resumeAfterSeek() {
    const gen = state.generation;
    if (!state.settings.enabled || state.nativePersian) return;
    // هنوز زیرنویس و کشِ این ویدیو آماده نشده؛ run() خودش کار را پیش می‌برد
    if (!state.cacheId || !state.cues.length) return;
    if (state.status !== 'partial' && state.status !== 'translating' && state.status !== 'ready') return;
    const nowMs = (getVideo()?.currentTime || 0) * 1000 - (Number(state.settings.subtitleDelay) || 0);
    if (!untranslatedNear(nowMs)) return;

    if (state.settings.fastStart && LLM_ENGINES.includes(state.settings.engine)) trackDraft(gen);

    if (activeTranslation || state.quotaExhausted || missingApiKey()) return;
    if (Date.now() - lastAutoResumeAt < AUTO_RESUME_MIN_GAP_MS) return;
    lastAutoResumeAt = Date.now();
    resumeTranslation(gen);
  }

  const SEEK_SETTLE_MS = 350;
  let seekSettleTimer = null;
  function setInstantRender(on) {
    const overlay = document.querySelector('#movie_player .pfs-overlay');
    if (overlay) overlay.classList.toggle('pfs-instant', on);
  }
  function onVideoSeek(event) {
    const video = getVideo();
    if (!video || event.target !== video) return;
    setInstantRender(true);
    tick();
    setInstantRender(true); // اگر tick تازه overlay را ساخته باشد
    clearTimeout(seekSettleTimer);
    seekSettleTimer = setTimeout(() => setInstantRender(false), SEEK_SETTLE_MS);
    if (event.type === 'seeked') {
      clearTimeout(seekResumeTimer);
      seekResumeTimer = setTimeout(resumeAfterSeek, SEEK_RESUME_DEBOUNCE_MS);
    }
  }
  document.addEventListener('seeking', onVideoSeek, true);
  document.addEventListener('seeked', onVideoSeek, true);

  window.addEventListener('online', () => { if (state.status === 'partial' && state.settings.enabled) run('online'); });

  document.addEventListener('yt-navigate-finish', () => {
    // کمی تأخیر تا player ویدیوی جدید جایگزین شود
    setTimeout(() => { if (location.href !== lastHref) run('yt-navigate'); }, 300);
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
    // هنگام پخش همان دقت ۸۰ms حفظ می‌شود؛ در pause و تب پس‌زمینه حلقه آرام
    // می‌شود تا بدون افت کیفیت، مصرف CPU دائمی نداشته باشیم.
    const tickLoop = () => {
      tick();
      const video = getVideo();
      const hidden = typeof document.hidden === 'boolean' && document.hidden;
      setTimeout(tickLoop, hidden ? 1000 : video && !video.paused ? TICK_MS : 300);
    };
    tickLoop();
    if (location.pathname.startsWith('/watch')) run('init');
  })();
})();
