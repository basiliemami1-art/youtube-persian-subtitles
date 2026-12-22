/**
 * popup.js — منطق پاپ‌آپ افزونه
 *
 * - تنظیمات را از chrome.storage.sync می‌خواند/می‌نویسد (content.js خودش
 *   به تغییرات storage گوش می‌دهد؛ نیازی به پیام مستقیم برای تنظیمات نیست).
 * - وضعیت و لیست ترک‌ها را با پیام GET_STATE از content script تب فعال می‌گیرد
 *   و هر ثانیه تازه می‌کند.
 */
'use strict';

const DEFAULT_SETTINGS = {
  enabled: true,
  fontSize: 22,
  showBackground: true,
  progressiveReveal: false,
  subtitleLines: 2,
  subtitleDelay: 0,
  bilingual: false,
  translationStyle: 'auto',
  customGlossary: '',
  engine: 'gemini',
  libreUrl: 'https://libretranslate.com',
  libreApiKey: '',
  claudeApiKey: '',
  claudeModel: 'claude-opus-4-8',
  geminiApiKey: '',
  geminiModel: 'auto',
  geminiAutoNew: true,
  geminiThinking: 'low',
  geminiFallback: true,
  geminiModelMigratedAuto: false,
  deepseekApiKey: '',
  deepseekModel: 'deepseek-v4-flash',
  openrouterApiKey: '',
  openrouterModel: 'anthropic/claude-opus-5',
  huggingfaceApiKey: '',
  huggingfaceModel: '',
  aihubmixApiKey: '',
  aihubmixModel: 'claude-opus-5',
  aihubmixBaseUrl: 'https://api.inferera.com',
  baiApiKey: '',
  baiModel: '',
  codecraftApiKey: '',
  codecraftModel: 'claude-opus-4.8',
  routewayApiKey: '',
  routewayModel: 'deepseek-v4-flash:free',
  fastStart: true,
  localUrl: 'http://127.0.0.1:8765',
  repairEngine: 'gemini',
  confidenceGate: -0.09,
  // دوبلهٔ صوتی فارسی — مستقل از موتور ترجمه، فقط به سرور محلی نیاز دارد
  dubEnabled: false,
  dubVoice: '',
  dubSpeed: 1.0,
  dubDuck: 0.15,
  dubMaxRate: 1.6
};
// همان فهرست‌های background.js. برچسب فارسی فقط برای مدل‌های شناخته‌شده است؛
// مدل تازه‌ای که از API بیاید با شناسهٔ خودش نمایش داده می‌شود.
const GEMINI_AUTO = 'auto';
const GEMINI_MODEL_LABELS = {
  'gemini-4-hydrogen': 'Gemini 4 Hydrogen — جدیدترین، سریع، لایهٔ رایگان دارد',
  'gemini-3.8-flash': 'Gemini 3.8 Flash — نسل قبل',
  'gemini-3.6-flash': 'Gemini 3.6 Flash — قدیمی‌تر',
  'gemini-4-carbon': 'Gemini 4 Carbon — قوی‌ترین؛ فقط کلید پولی، کند و گران',
  'gemini-4-argon': 'Gemini 4 Argon — قوی؛ فقط کلید پولی',
  'gemini-3.1-pro-preview': 'Gemini 3.1 Pro — نسل قبل؛ فقط کلید پولی'
};
/** همان قاعدهٔ isGeminiModelUsable در background.js. */
function geminiModelUsable(id) {
  if (id === GEMINI_AUTO || id in GEMINI_MODEL_LABELS) return true;
  const m = /^gemini-(\d+)(?:\.\d+)?-[a-z0-9.-]+$/.exec(String(id || ''));
  return !!m && Number(m[1]) >= 4;
}
/** سطح تفکر معتبر؛ مقدار ناشناخته به «اقتصادی» برمی‌گردد. */
const geminiThinkingValue = (v) => (v === 'medium' || v === 'high' ? v : 'low');
const SECRET_SETTING_KEYS = [
  'libreApiKey', 'claudeApiKey', 'geminiApiKey', 'deepseekApiKey',
  'openrouterApiKey', 'huggingfaceApiKey', 'aihubmixApiKey', 'baiApiKey',
  'codecraftApiKey', 'routewayApiKey'
];

const STATUS_FA = {
  idle: 'در انتظار ویدیو',
  waiting: 'در انتظار بارگذاری پخش‌کننده…',
  fetching: 'در حال دریافت زیرنویس…',
  translating: 'در حال ترجمه…',
  ready: 'آماده ✓',
  partial: 'ترجمهٔ بخشی از ویدیو آماده است',
  no_captions: 'این ویدیو زیرنویس (CC) ندارد',
  error: 'خطا',
  disabled: 'غیرفعال'
};

const STATUS_DOT = {
  idle: 'dot-idle',
  waiting: 'dot-busy',
  fetching: 'dot-busy',
  translating: 'dot-busy',
  ready: 'dot-ok',
  partial: 'dot-warn',
  no_captions: 'dot-warn',
  error: 'dot-error',
  disabled: 'dot-idle'
};

const $ = (id) => document.getElementById(id);

let activeTabId = null;
let lastTracksJson = ''; // برای جلوگیری از بازسازی بی‌مورد لیست ترک‌ها

// ---------------------------------------------------------------- ارتباط با تب

async function findYouTubeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab && /^https:\/\/www\.youtube\.com\//.test(tab.url || '')) {
    activeTabId = tab.id;
    return tab;
  }
  activeTabId = null;
  return null;
}

async function sendToContent(message) {
  if (activeTabId === null) return null;
  try {
    return await chrome.tabs.sendMessage(activeTabId, message);
  } catch {
    // content script تزریق نشده (مثلاً تب قبل از نصب افزونه باز بوده)
    return null;
  }
}

// ---------------------------------------------------------------- نمایش وضعیت

function setStatusUI(dotClass, text) {
  const dot = $('statusDot');
  dot.className = 'dot ' + dotClass;
  $('statusText').textContent = text;
}

function updateTrackList(tracks, selectedTrackId, activeTrackId) {
  const json = JSON.stringify([tracks, selectedTrackId, activeTrackId]);
  if (json === lastTracksJson) return;
  lastTracksJson = json;

  const select = $('trackSelect');
  select.innerHTML = '';

  const autoOpt = document.createElement('option');
  autoOpt.value = 'auto';
  autoOpt.textContent = 'خودکار (پیشنهادی)';
  select.appendChild(autoOpt);

  for (const t of tracks) {
    const opt = document.createElement('option');
    opt.value = t.id;
    let label = t.name || t.languageCode;
    if (t.kind === 'asr') label += ' — تولید خودکار';
    if (t.id === activeTrackId && selectedTrackId === 'auto') label += ' (فعال)';
    opt.textContent = label;
    select.appendChild(opt);
  }
  select.value = selectedTrackId || 'auto';
  select.disabled = tracks.length === 0;
}

async function refreshState() {
  const tab = await findYouTubeTab();
  if (!tab) {
    setStatusUI('dot-idle', 'این افزونه فقط روی صفحات یوتیوب کار می‌کند');
    $('trackSelect').disabled = true;
    $('progressTrack').hidden = true;
    return;
  }

  const res = await sendToContent({ type: 'GET_STATE' });
  if (!res || !res.ok) {
    setStatusUI('dot-warn', 'صفحه یوتیوب را یک بار رفرش کنید (F5)');
    $('trackSelect').disabled = true;
    $('progressTrack').hidden = true;
    return;
  }

  if (!res.onWatchPage) {
    setStatusUI('dot-idle', 'یک صفحه ویدیو (watch) باز کنید');
    $('trackSelect').disabled = true;
    $('progressTrack').hidden = true;
    return;
  }

  const text = res.statusDetail || STATUS_FA[res.status] || res.status;
  setStatusUI(STATUS_DOT[res.status] || 'dot-idle', text);

  // نوار پیشرفت فقط هنگام ترجمه
  const showProgress = res.status === 'translating' || res.status === 'partial';
  $('exportBtn').disabled = !res.readyCount;
  $('transcriptBtn').disabled = !res.totalCount;
  $('retranslateBtn').disabled = !res.totalCount || res.nativePersian;
  $('exportBtn').textContent = res.pendingCount ? 'دریافت SRT آماده‌ها (' + faNum(res.readyCount || 0) + ')' : 'دریافت SRT کامل';
  $('progressTrack').hidden = !showProgress;
  if (showProgress) {
    $('progressBar').style.width = Math.round((res.progress || 0) * 100) + '%';
  }

  updateTrackList(res.tracks || [], res.selectedTrackId, res.activeTrackId);
}

// ---------------------------------------------------------------- تنظیمات

async function loadSettingsIntoUI() {
  const synced = await chrome.storage.sync.get(DEFAULT_SETTINGS);
  const localDefaults = { customGlossary: '', secretsMigratedLocal: false };
  SECRET_SETTING_KEYS.forEach(key => { localDefaults[key] = ''; });
  const local = await chrome.storage.local.get(localDefaults);
  if (!local.secretsMigratedLocal) {
    const migrated = {};
    SECRET_SETTING_KEYS.forEach(key => {
      if (!local[key] && synced[key]) migrated[key] = synced[key];
    });
    await chrome.storage.local.set({ ...migrated, secretsMigratedLocal: true });
    await chrome.storage.sync.remove(SECRET_SETTING_KEYS);
    Object.assign(local, migrated, { secretsMigratedLocal: true });
  }
  const localSecrets = {};
  SECRET_SETTING_KEYS.forEach(key => { localSecrets[key] = local[key] || ''; });
  const s = { ...DEFAULT_SETTINGS, ...synced, ...localSecrets, customGlossary: local.customGlossary };
  // مهاجرت یک‌باره از پیش‌فرض قدیمی (همان قاعدهٔ migrateGeminiDefault در content.js)
  const supportedGeminiModel = geminiModelUsable(s.geminiModel);
  if (!s.geminiModelMigratedAuto || !supportedGeminiModel) {
    if (!supportedGeminiModel || s.geminiModel === 'gemini-3.8-flash') s.geminiModel = GEMINI_AUTO;
    s.geminiModelMigratedAuto = true;
    saveSetting({ geminiModel: s.geminiModel, geminiModelMigratedAuto: true });
  }
  $('subtitleLines').value = s.subtitleLines;
  $('subtitleDelay').value = s.subtitleDelay;
  $('subtitleDelayValue').textContent = faNum((s.subtitleDelay / 1000).toFixed(1));
  $('bilingualToggle').checked = !!s.bilingual;
  $('translationStyle').value = s.translationStyle;
  $('customGlossary').value = s.customGlossary;
  $('enabledToggle').checked = !!s.enabled;
  $('fontSizeRange').value = s.fontSize;
  $('fontSizeValue').textContent = s.fontSize;
  $('bgToggle').checked = !!s.showBackground;
  $('revealToggle').checked = !!s.progressiveReveal;
  $('engineSelect').value = s.engine;
  $('libreUrl').value = s.libreUrl;
  $('libreApiKey').value = s.libreApiKey;
  $('claudeApiKey').value = s.claudeApiKey;
  $('claudeModel').value = s.claudeModel;
  $('geminiApiKey').value = s.geminiApiKey;
  renderGeminiModels(null, s.geminiModel);
  $('geminiAutoNew').checked = s.geminiAutoNew !== false;
  refreshGeminiModelList(false);
  $('geminiThinking').value = geminiThinkingValue(s.geminiThinking);
  $('geminiFallback').checked = s.geminiFallback !== false;
  $('deepseekApiKey').value = s.deepseekApiKey;
  $('deepseekModel').value = s.deepseekModel;
  $('openrouterApiKey').value = s.openrouterApiKey;
  $('openrouterModel').value = s.openrouterModel;
  $('openrouterModelSelect').value = s.openrouterModel;
  $('huggingfaceApiKey').value = s.huggingfaceApiKey;
  $('huggingfaceModel').value = s.huggingfaceModel;
  await restoreModelList('huggingface');
  $('aihubmixApiKey').value = s.aihubmixApiKey;
  $('aihubmixModel').value = s.aihubmixModel;
  // اگر مدل فعلی جزو پیشنهادهاست، در فهرست هم همان انتخاب بماند
  $('aihubmixModelSelect').value = s.aihubmixModel;
  // اگر مقدار ذخیره‌شده دیگر جزو دامنه‌های مجاز نباشد، select خالی می‌ماند؛
  // پس صراحتاً به پیش‌فرض برمی‌گردیم تا کاربر با فیلدِ خالی روبه‌رو نشود.
  $('aihubmixBaseUrl').value = s.aihubmixBaseUrl;
  if (!$('aihubmixBaseUrl').value) {
    $('aihubmixBaseUrl').value = DEFAULT_SETTINGS.aihubmixBaseUrl;
  }
  $('baiApiKey').value = s.baiApiKey;
  $('baiModel').value = s.baiModel;
  $('codecraftApiKey').value = s.codecraftApiKey;
  $('codecraftModel').value = s.codecraftModel;
  $('fastStartToggle').checked = s.fastStart !== false;
  $('routewayApiKey').value = s.routewayApiKey;
  $('routewayModel').value = s.routewayModel;
  $('routewayModelSelect').value = s.routewayModel;
  // فهرستِ مدل‌های B.AI در storage.local می‌ماند تا با هر بار باز شدن پاپ‌آپ
  // دوباره از شبکه گرفته نشود؛ کاربر هر وقت خواست با دکمه تازه‌اش می‌کند.
  await restoreModelList('bai');
  await restoreModelList('codecraft');
  await restoreModelList('routeway');
  $('localUrl').value = s.localUrl;
  $('repairEngineSelect').value = s.repairEngine;
  $('gateRange').value = s.confidenceGate;
  $('gateValue').textContent = Number(s.confidenceGate).toFixed(2);

  $('dubToggle').checked = !!s.dubEnabled;
  $('dubSpeedRange').value = s.dubSpeed;
  $('dubSpeedValue').textContent = faNum(Number(s.dubSpeed).toFixed(2).replace(/0$/, ''));
  $('dubDuckRange').value = s.dubDuck;
  $('dubDuckValue').textContent = faNum(String(Math.round(s.dubDuck * 100)));
  // گزینهٔ ذخیره‌شده ممکن است هنوز در فهرست نباشد (سرور خاموش است)؛
  // آن را دستی اضافه می‌کنیم تا انتخاب کاربر گم نشود.
  ensureVoiceOption(s.dubVoice);
  $('dubVoiceSelect').value = s.dubVoice || '';
  applyDubPanel(s.dubEnabled);

  applyEnginePanels(s.engine);
}

/** ارقام لاتین → فارسی، برای برچسب‌های عددی رابط. */
function faNum(text) {
  return String(text).replace(/[0-9]/g, (d) => '۰۱۲۳۴۵۶۷۸۹'[d]).replace('.', '٫');
}

function applyDubPanel(on) {
  $('dubConfig').hidden = !on;
  if (on) loadDubVoices();
}

/** اگر صدایی در فهرست نیست، به‌عنوان گزینه اضافه‌اش کن. */
function ensureVoiceOption(name) {
  if (!name) return;
  const select = $('dubVoiceSelect');
  if ([...select.options].some((o) => o.value === name)) return;
  const opt = document.createElement('option');
  opt.value = name;
  opt.textContent = name;
  select.appendChild(opt);
}

/** نمایش/پنهان‌سازی پنل تنظیمات هر موتور. */
function applyEnginePanels(engine) {
  const supportsQuality = ['hybrid', 'gemini', 'claude', 'deepseek', 'openrouter',
    'huggingface', 'aihubmix', 'bai', 'codecraft', 'routeway'].includes(engine);
  for (const id of ['translationStyle', 'customGlossary', 'saveGlossary']) $(id).disabled = !supportsQuality;
  $('qualityHint').textContent = supportsQuality
    ? 'لحن و معادل‌های شما در ترجمه اعمال می‌شوند. لحن مشخص در حالت ترکیبی به بازبینی همهٔ جمله‌ها نیاز دارد و مصرف بیشتری دارد.'
    : 'برای اعمال لحن و واژه‌نامه، موتور هوش مصنوعی یا حالت ترکیبی را انتخاب کنید.';
  $('libreConfig').hidden = engine !== 'libre';
  const provider = engine === 'hybrid' ? ($('repairEngineSelect').value || 'gemini') : engine;
  for (const name of ['claude', 'gemini', 'deepseek', 'openrouter', 'huggingface',
    'aihubmix', 'bai', 'codecraft', 'routeway']) {
    $(name + 'Config').hidden = provider !== name;
  }
  // پنل محلی برای هر دو حالت local و hybrid دیده می‌شود،
  // ولی تنظیمات بازبینی فقط در حالت ترکیبی معنا دارد.
  $('localConfig').hidden = engine !== 'local' && engine !== 'hybrid';
  $('hybridOnly').hidden = engine !== 'hybrid';
}

function saveSetting(patch) {
  const localPatch = {};
  const syncPatch = {};
  for (const [key, value] of Object.entries(patch)) {
    (SECRET_SETTING_KEYS.includes(key) ? localPatch : syncPatch)[key] = value;
  }
  if (Object.keys(localPatch).length) chrome.storage.local.set(localPatch);
  if (Object.keys(syncPatch).length) chrome.storage.sync.set(syncPatch);
}

let libreSaveTimer = null;
function debouncedSaveLibre() {
  if (libreSaveTimer) clearTimeout(libreSaveTimer);
  libreSaveTimer = setTimeout(() => {
    saveSetting({
      libreUrl: $('libreUrl').value.trim() || DEFAULT_SETTINGS.libreUrl,
      libreApiKey: $('libreApiKey').value.trim()
    });
  }, 600);
}

let claudeSaveTimer = null;
function debouncedSaveClaudeKey() {
  if (claudeSaveTimer) clearTimeout(claudeSaveTimer);
  claudeSaveTimer = setTimeout(() => {
    saveSetting({ claudeApiKey: $('claudeApiKey').value.trim() });
  }, 600);
}

let geminiSaveTimer = null;
function debouncedSaveGeminiKey() {
  if (geminiSaveTimer) clearTimeout(geminiSaveTimer);
  geminiSaveTimer = setTimeout(() => {
    saveSetting({ geminiApiKey: $('geminiApiKey').value.trim() });
    // کلید تازه ممکن است به مدل‌های دیگری دسترسی داشته باشد
    if ($('geminiApiKey').value.trim()) refreshGeminiModelList(true);
  }, 600);
}

let openrouterSaveTimer = null;
function debouncedSaveOpenrouter() {
  if (openrouterSaveTimer) clearTimeout(openrouterSaveTimer);
  openrouterSaveTimer = setTimeout(() => {
    saveSetting({
      openrouterApiKey: $('openrouterApiKey').value.trim(),
      openrouterModel: $('openrouterModel').value.trim() || DEFAULT_SETTINGS.openrouterModel
    });
  }, 600);
}

let huggingfaceSaveTimer = null;
function debouncedSaveHuggingFace() {
  if (huggingfaceSaveTimer) clearTimeout(huggingfaceSaveTimer);
  huggingfaceSaveTimer = setTimeout(() => {
    saveSetting({
      huggingfaceApiKey: $('huggingfaceApiKey').value.trim(),
      huggingfaceModel: $('huggingfaceModel').value.trim()
    });
  }, 600);
}

let aihubmixSaveTimer = null;
function debouncedSaveAihubmix() {
  if (aihubmixSaveTimer) clearTimeout(aihubmixSaveTimer);
  aihubmixSaveTimer = setTimeout(() => {
    saveSetting({
      aihubmixApiKey: $('aihubmixApiKey').value.trim(),
      aihubmixModel: $('aihubmixModel').value.trim() || DEFAULT_SETTINGS.aihubmixModel
    });
  }, 600);
}

let baiSaveTimer = null;
let routewaySaveTimer = null;
function debouncedSaveRouteway() {
  if (routewaySaveTimer) clearTimeout(routewaySaveTimer);
  routewaySaveTimer = setTimeout(() => {
    saveSetting({
      routewayApiKey: $('routewayApiKey').value.trim(),
      routewayModel: $('routewayModel').value.trim() || DEFAULT_SETTINGS.routewayModel
    });
  }, 600);
}

let codecraftSaveTimer = null;
function debouncedSaveCodecraft() {
  if (codecraftSaveTimer) clearTimeout(codecraftSaveTimer);
  codecraftSaveTimer = setTimeout(() => {
    saveSetting({
      codecraftApiKey: $('codecraftApiKey').value.trim(),
      codecraftModel: $('codecraftModel').value.trim()
        || DEFAULT_SETTINGS.codecraftModel
    });
  }, 600);
}

function debouncedSaveBai() {
  if (baiSaveTimer) clearTimeout(baiSaveTimer);
  baiSaveTimer = setTimeout(() => {
    saveSetting({
      baiApiKey: $('baiApiKey').value.trim(),
      baiModel: $('baiModel').value.trim()
    });
  }, 600);
}

/*
 * پر کردن فهرست مدل‌های درگاه‌هایی که /v1/models دارند.
 *
 * چرا select و نه datalist؟ در datalist وقتی کادر متنی مقدار دارد، مرورگر
 * فهرست را به گزینه‌هایی که با همان متن می‌خوانند فیلتر می‌کند — یعنی به‌محض
 * انتخاب یک مدل، عملاً فقط همان یکی دیده می‌شود و کاربر فکر می‌کند فهرست
 * ناقص است یا نمی‌تواند مدل دیگری انتخاب کند. select همیشه کل فهرست را
 * نشان می‌دهد.
 *
 * کادر متنی همچنان «منبع حقیقت» است تا مدلی که در فهرست سرویس نیست هم
 * بشود دستی نوشت؛ select فقط یک انتخابگرِ سریع است.
 */
const MODEL_LIST_PROVIDERS = {
  huggingface: { message: 'HUGGINGFACE_MODELS', keyField: 'huggingfaceApiKey', keyWord: 'توکن' },
  bai: { message: 'BAI_MODELS', keyField: 'baiApiKey', keyWord: 'کلید' },
  codecraft: { message: 'CODECRAFT_MODELS', keyField: 'codecraftApiKey', keyWord: 'کلید' },
  routeway: { message: 'ROUTEWAY_MODELS', keyField: 'routewayApiKey', keyWord: 'کلید' }
};

/*
 * فهرست مدل‌ها خودکار تازه می‌شود:
 *   • وقتی کلید وارد یا عوض شد (کمی بعد از آخرین تایپ)
 *   • وقتی پاپ‌آپ باز شد یا موتور عوض شد، اگر فهرستِ موتورِ فعال کهنه بود
 * دکمهٔ «به‌روزرسانی» همیشه بی‌درنگ از سرویس می‌گیرد.
 *
 * کهنگی ۱۰ دقیقه است، نه صفر: پاپ‌آپ بارها باز و بسته می‌شود و هر بار
 * گرفتنِ فهرست فقط درخواستِ تکراری است.
 */
const MODEL_LIST_TTL_MS = 10 * 60 * 1000;
const MODEL_KEY_DEBOUNCE_MS = 1200;
const modelListInFlight = new Set();
const modelKeyTimers = {};

/** فهرست ذخیره‌شده؛ شکل قدیمی (آرایهٔ خالی از زمان) هم پذیرفته می‌شود. */
async function readStoredModelList(name) {
  const storageKey = name + 'ModelList';
  try {
    const obj = await chrome.storage.local.get([storageKey, storageKey + 'At']);
    const models = Array.isArray(obj && obj[storageKey]) ? obj[storageKey] : [];
    const at = Number(obj && obj[storageKey + 'At']) || 0;
    return { models, at };
  } catch {
    return { models: [], at: 0 };
  }
}

function formatListTime(at) {
  if (!at) return '';
  try {
    return new Date(at).toLocaleTimeString('fa-IR', { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function setModelListStatus(name, text, color) {
  const out = $(name + 'ModelsResult');
  out.textContent = text;
  out.style.color = color || '';
}

/** نوشتن مدل انتخاب‌شده در کادر، فهرست کشویی و ذخیره. */
function chooseModel(name, id) {
  $(name + 'Model').value = id;
  const select = $(name + 'ModelSelect');
  if ([...select.options].some((o) => o.value === id)) select.value = id;
  saveSetting({ [name + 'Model']: id });
  renderModelListView(name);
}

/*
 * خودِ فهرست، زیر کادر انتخاب، همیشه دیده می‌شود — نه فقط داخل یک select
 * بسته. هر مدل دکمه‌ای است که با یک کلیک انتخاب می‌شود و مدل فعلی مشخص است.
 * ظرف فهرست اگر در HTML نباشد ساخته می‌شود تا هر سرویسِ تازه‌ای در جدول بالا
 * بدون ویرایش HTML همین رفتار را بگیرد.
 */
function ensureModelListView(name) {
  const id = name + 'ModelListView';
  let view = document.getElementById(id);
  if (view) return view;
  const select = $(name + 'ModelSelect');
  if (!select) return null;
  const row = select.closest('.row') || select.parentElement;
  view = document.createElement('div');
  view.id = id;
  view.className = 'model-list';
  view.setAttribute('role', 'list');
  view.setAttribute('aria-label', 'فهرست مدل‌ها');
  row.insertAdjacentElement('afterend', view);
  return view;
}

function renderModelListView(name, modelsArg) {
  const view = ensureModelListView(name);
  if (!view) return;
  const models = modelsArg || view._models || [];
  view._models = models;
  view.replaceChildren();
  view.hidden = !models.length;
  const current = $(name + 'Model').value.trim();
  for (const id of models) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'model-chip';
    button.dir = 'ltr';
    button.textContent = id;
    button.setAttribute('role', 'listitem');
    button.setAttribute('aria-pressed', String(id === current));
    button.title = id === current ? 'مدل فعلی' : 'انتخاب این مدل';
    button.addEventListener('click', () => chooseModel(name, id));
    view.appendChild(button);
  }
}

function renderModelList(name, models) {
  const select = $(name + 'ModelSelect');
  const current = $(name + 'Model').value.trim();
  select.innerHTML = '';

  const head = document.createElement('option');
  head.value = '';
  head.textContent = models.length
    ? '— یکی از ' + models.length + ' مدل را انتخاب کنید —'
    : '— اول فهرست را دریافت کنید —';
  select.appendChild(head);

  for (const id of models) {
    const opt = document.createElement('option');
    opt.value = id;
    opt.textContent = id;
    select.appendChild(opt);
  }
  // اگر مدل فعلی در فهرست هست، همان انتخاب بماند
  select.value = models.includes(current) ? current : '';
  renderModelListView(name, models);
}

/** فهرستِ ذخیره‌شدهٔ قبلی را برمی‌گرداند (اگر باشد). */
async function restoreModelList(name) {
  const { models, at } = await readStoredModelList(name);
  if (!models.length) return;
  renderModelList(name, models);
  const when = formatListTime(at);
  setModelListStatus(name, models.length + ' مدل' + (when ? ' — به‌روزرسانی ' + when : ' (ذخیره‌شده)'));
}

/**
 * گرفتن فهرست مدل‌های در دسترسِ کلید کاربر از سرویس.
 * در حالت خودکار، نبودن کلید پیام خطا نمی‌دهد (کاربر هنوز چیزی وارد نکرده).
 */
async function loadModels(name, { auto = false } = {}) {
  const provider = MODEL_LIST_PROVIDERS[name];
  const key = $(provider.keyField).value.trim();
  if (!key) {
    if (!auto) setModelListStatus(name, '✕ اول ' + provider.keyWord + ' را وارد کنید', '#f85149');
    return;
  }
  if (modelListInFlight.has(name)) return; // درخواست تکراری نفرست
  modelListInFlight.add(name);
  setModelListStatus(name, auto ? 'در حال به‌روزرسانی خودکار فهرست…' : 'در حال دریافت…');
  try {
    const res = await chrome.runtime.sendMessage({
      type: provider.message, [provider.keyField]: key
    });
    if (res && res.ok && Array.isArray(res.models) && res.models.length) {
      const at = Date.now();
      renderModelList(name, res.models);
      await chrome.storage.local.set({ [name + 'ModelList']: res.models, [name + 'ModelListAt']: at });
      setModelListStatus(
        name,
        '✓ ' + res.models.length + ' مدل — به‌روزرسانی ' + formatListTime(at) + '؛ روی یکی بزنید',
        '#3fb950'
      );
    } else if (res && res.ok) {
      setModelListStatus(name, '… ' + provider.keyWord + ' درست است ولی هیچ مدلی در دسترس نیست', '#d29922');
    } else {
      setModelListStatus(name, '✕ ' + ((res && res.error) || 'دریافت ناموفق'), '#f85149');
    }
  } catch (err) {
    setModelListStatus(name, '✕ ' + ((err && err.message) || 'دریافت ناموفق'), '#f85149');
  } finally {
    modelListInFlight.delete(name);
  }
}

/** بعد از آخرین تایپِ کلید، فهرست را خودکار بگیر. */
function scheduleModelRefresh(name) {
  clearTimeout(modelKeyTimers[name]);
  modelKeyTimers[name] = setTimeout(() => {
    if ($(MODEL_LIST_PROVIDERS[name].keyField).value.trim().length >= 8) {
      loadModels(name, { auto: true });
    }
  }, MODEL_KEY_DEBOUNCE_MS);
}

/** سرویسی که پنلش همین حالا دیده می‌شود (در حالت ترکیبی: موتور بازبین). */
function activeModelListProvider() {
  const engine = $('engineSelect').value;
  const provider = engine === 'hybrid' ? ($('repairEngineSelect').value || 'gemini') : engine;
  return MODEL_LIST_PROVIDERS[provider] ? provider : null;
}

/** اگر فهرستِ سرویسِ فعال خالی یا کهنه است، خودکار تازه‌اش کن. */
async function refreshActiveModelListIfStale() {
  const name = activeModelListProvider();
  if (!name) return;
  if (!$(MODEL_LIST_PROVIDERS[name].keyField).value.trim()) return;
  const { models, at } = await readStoredModelList(name);
  if (models.length && Date.now() - at < MODEL_LIST_TTL_MS) return;
  loadModels(name, { auto: true });
}

let deepseekSaveTimer = null;
function debouncedSaveDeepseekKey() {
  if (deepseekSaveTimer) clearTimeout(deepseekSaveTimer);
  deepseekSaveTimer = setTimeout(() => {
    saveSetting({ deepseekApiKey: $('deepseekApiKey').value.trim() });
  }, 600);
}

let localSaveTimer = null;
function debouncedSaveLocalUrl() {
  if (localSaveTimer) clearTimeout(localSaveTimer);
  localSaveTimer = setTimeout(() => {
    saveSetting({
      localUrl: $('localUrl').value.trim() || DEFAULT_SETTINGS.localUrl
    });
  }, 600);
}

/** تست اتصال به سرور محلی و نمایش نتیجه کنار دکمه. */
/*
 * فهرست کشویی مدل‌های Gemini: «خودکار»، مدل‌های شناخته‌شده و هر مدل تازه‌ای که
 * API برای این کلید برگردانده. انتخابِ فعلی حتی اگر در فهرست نباشد حفظ می‌شود.
 */
function renderGeminiModels(view, selectedArg) {
  const select = $('geminiModel');
  const selected = selectedArg || select.value || GEMINI_AUTO;
  const ids = Object.keys(GEMINI_MODEL_LABELS).concat((view && view.others) || []);
  if (selected !== GEMINI_AUTO && !ids.includes(selected)) ids.push(selected);
  select.replaceChildren();
  const add = (value, text) => {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = text;
    select.appendChild(option);
  };
  add(GEMINI_AUTO, 'خودکار — همیشه جدیدترین مدل (پیشنهادی)');
  for (const id of ids) add(id, GEMINI_MODEL_LABELS[id] || id + ' — تازه در API');
  select.value = selected;
}

/** فهرست مدل‌ها را از API می‌گیرد و می‌گوید «خودکار» الان کدام مدل است. */
async function refreshGeminiModelList(force) {
  const out = $('geminiModelsResult');
  // هر بخش در خط خودش: نام انگلیسی مدل‌ها کنار هم جهت متن فارسی را به‌هم می‌ریزد
  const show = (text, color) => {
    out.replaceChildren(...[].concat(text).map((line) => {
      const row = document.createElement('span');
      row.style.display = 'block';
      row.dir = 'rtl';
      row.textContent = line;
      return row;
    }));
    out.style.color = color || '';
  };
  if (force) show('در حال گرفتن فهرست…');
  try {
    const res = await chrome.runtime.sendMessage({
      type: 'GEMINI_MODELS',
      geminiApiKey: $('geminiApiKey').value.trim(),
      geminiAutoNew: $('geminiAutoNew').checked,
      force: !!force
    });
    if (!res) return;
    renderGeminiModels(res);
    const parts = ['«خودکار» الان: ' + res.auto];
    for (const row of res.skipped || []) parts.push('موقتاً کنار گذاشته شده: ' + row.id);
    if (res.at) parts.push('آخرین به‌روزرسانی فهرست: ' + formatListTime(res.at));
    if (!res.ok && (force || !res.at)) parts.push(res.error);
    show(parts, res.ok || res.at ? '' : '#d29922');
  } catch (err) {
    if (force) show('✕ ' + ((err && err.message) || 'فهرست گرفته نشد'), '#f85149');
  }
}

/*
 * کلید رایگان است یا پولی؟ اشتراک Google AI Pro کلید را خودبه‌خود پولی
 * نمی‌کند و تا صورتحساب به پروژهٔ کلید وصل نشود، کلید رایگان می‌ماند.
 */
async function checkGeminiKeyTier() {
  const out = $('geminiKeyCheckResult');
  const show = (text, color) => { out.textContent = text; out.style.color = color || ''; };
  const apiKey = $('geminiApiKey').value.trim();
  if (!apiKey) { show('✕ اول کلید را وارد کنید', '#f85149'); return; }
  show('در حال بررسی…');
  try {
    const res = await chrome.runtime.sendMessage({ type: 'GEMINI_KEY_CHECK', geminiApiKey: apiKey });
    if (!res || !res.ok) {
      show('✕ ' + ((res && res.error) || 'بررسی ناموفق بود'), '#f85149');
    } else if (res.tier === 'paid') {
      show(res.limited
        ? '✓ کلید پولی است، ولی همین الان به سقف درخواست یا سقف هزینهٔ پروژه خورده. ' + (res.detail || '')
        : '✓ کلید پولی است — «حداکثر کیفیت» و مدل‌های Carbon و Argon هم در دسترس‌اند.',
      res.limited ? '#d29922' : '#3fb950');
    } else if (res.tier === 'free') {
      show('… کلید هنوز روی لایهٔ رایگان است. راهنمای زیر را باز کنید تا اعتبار اشتراک Pro را به آن وصل کنید.', '#d29922');
      $('geminiPaidHelp').open = true;
    } else {
      show('؟ نوع کلید مشخص نشد — ' + (res.detail || ''), '#d29922');
    }
  } catch (err) {
    show('✕ ' + ((err && err.message) || 'بررسی ناموفق بود'), '#f85149');
  }
}

async function testLocalServer() {
  const out = $('localTestResult');
  out.textContent = 'در حال بررسی…';
  out.style.color = '';
  try {
    const res = await chrome.runtime.sendMessage({
      type: 'LOCAL_HEALTH',
      localUrl: $('localUrl').value.trim() || DEFAULT_SETTINGS.localUrl
    });
    if (res && res.ok && res.ready) {
      out.textContent = '✓ سرور آماده است — ' + (res.model || 'مدل محلی');
      out.style.color = '#3fb950';
    } else if (res && res.ok) {
      out.textContent = '… سرور بالا است ولی مدل هنوز بارگذاری نشده';
      out.style.color = '#d29922';
    } else {
      out.textContent = '✕ ' + ((res && res.error) || 'اتصال ناموفق');
      out.style.color = '#f85149';
    }
  } catch (err) {
    out.textContent = '✕ ' + ((err && err.message) || 'اتصال ناموفق');
    out.style.color = '#f85149';
  }
}

/** فهرست صداهای فارسی را از سرور می‌گیرد و در منو می‌ریزد. */
let dubVoicesLoaded = false;
async function loadDubVoices(force = false) {
  if (dubVoicesLoaded && !force) return;
  const select = $('dubVoiceSelect');
  const hint = $('dubVoiceHint');
  const current = select.value;
  try {
    const res = await chrome.runtime.sendMessage({
      type: 'LOCAL_VOICES',
      localUrl: $('localUrl').value.trim() || DEFAULT_SETTINGS.localUrl
    });
    if (!res || !res.ok) throw new Error((res && res.error) || 'اتصال ناموفق');

    select.innerHTML = '';
    const def = document.createElement('option');
    def.value = '';
    def.textContent = 'پیش‌فرض سرور' + (res.default ? ` (${res.default})` : '');
    select.appendChild(def);

    for (const v of res.voices || []) {
      const opt = document.createElement('option');
      opt.value = v.name;
      // صداهای نصب‌نشده هم نشان داده می‌شوند: با انتخابشان سرور یک‌بار
      // دانلودشان می‌کند (هرکدام ~۶۳ مگابایت).
      opt.textContent = v.name + (v.installed ? '' : ' — دانلود نشده');
      select.appendChild(opt);
    }
    ensureVoiceOption(current);
    select.value = current;
    hint.textContent = `${(res.voices || []).filter((v) => v.installed).length} صدا روی سرور نصب است.`;
    hint.style.color = '';
    dubVoicesLoaded = true;
  } catch (err) {
    hint.textContent = '✕ ' + ((err && err.message) || 'سرور در دسترس نیست');
    hint.style.color = '#f85149';
  }
}

/** یک جملهٔ نمونه را با تنظیمات فعلی می‌سازد و همین‌جا پخش می‌کند. */
let dubTestAudio = null;
async function testDubVoice() {
  const out = $('dubTestResult');
  out.textContent = 'در حال ساخت صدا…';
  out.style.color = '';
  if (dubTestAudio) {
    dubTestAudio.pause();
    dubTestAudio = null;
  }
  try {
    const res = await chrome.runtime.sendMessage({
      type: 'LOCAL_SPEAK',
      localUrl: $('localUrl').value.trim() || DEFAULT_SETTINGS.localUrl,
      voice: $('dubVoiceSelect').value || '',
      lengthScale: 1 / (Number($('dubSpeedRange').value) || 1),
      lines: ['سلام. دوبلهٔ فارسی ویدیو آماده است.']
    });
    if (!res || !res.ok) throw new Error((res && res.error) || 'ساخت صدا ناموفق');
    const clip = (res.clips || [])[0];
    if (!clip || !clip.audio) throw new Error('صدایی برگردانده نشد');

    const bin = atob(clip.audio);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const url = URL.createObjectURL(new Blob([bytes], { type: res.mime || 'audio/wav' }));
    dubTestAudio = new Audio(url);
    dubTestAudio.onended = () => URL.revokeObjectURL(url);
    await dubTestAudio.play();

    out.textContent = `✓ ${res.voice || 'صدای پیش‌فرض'}`;
    out.style.color = '#3fb950';
  } catch (err) {
    out.textContent = '✕ ' + ((err && err.message) || 'ساخت صدا ناموفق');
    out.style.color = '#f85149';
  }
}

// ---------------------------------------------------------------- رویدادها

function bindEvents() {
  $('subtitleLines').addEventListener('change', e => saveSetting({ subtitleLines: Number(e.target.value) }));
  $('bilingualToggle').addEventListener('change', e => saveSetting({ bilingual: e.target.checked }));
  $('translationStyle').addEventListener('change', e => saveSetting({ translationStyle: e.target.value }));
  $('subtitleDelay').addEventListener('input', e => { $('subtitleDelayValue').textContent = faNum((Number(e.target.value) / 1000).toFixed(1)); });
  $('subtitleDelay').addEventListener('change', e => saveSetting({ subtitleDelay: Number(e.target.value) }));
  $('resetDelay').addEventListener('click', () => { $('subtitleDelay').value = 0; $('subtitleDelayValue').textContent = '۰'; saveSetting({ subtitleDelay: 0 }); });
  $('saveGlossary').addEventListener('click', async () => {
    try {
      const terms = PFSWorkflow.parseGlossary($('customGlossary').value);
      await chrome.storage.local.set({ customGlossary: terms.map(t => t.term + ' = ' + t.fa).join('\n') });
      $('glossaryResult').textContent = faNum(terms.length) + ' اصطلاح ذخیره شد.';
    } catch (err) { $('glossaryResult').textContent = err.message; }
  });
  async function action(id, message) {
    $(id).disabled = true; $('actionResult').textContent = 'در حال انجام…';
    try {
      const res = await sendToContent(message);
      if (!res?.ok) throw new Error(res?.error || 'یک ویدیوی دارای زیرنویس باز کنید.');
      $('actionResult').textContent = 'انجام شد.';
    } catch (err) { $('actionResult').textContent = err.message; }
    finally { $(id).disabled = false; }
  }
  $('transcriptBtn').onclick = () => action('transcriptBtn', { type: 'OPEN_TRANSCRIPT' });
  $('exportBtn').onclick = () => action('exportBtn', { type: 'EXPORT_SRT', bilingual: $('bilingualToggle').checked });
  $('retranslateBtn').onclick = () => action('retranslateBtn', { type: 'RETRANSLATE_CURRENT' });

  $('enabledToggle').addEventListener('change', (e) => {
    saveSetting({ enabled: e.target.checked });
  });

  $('fontSizeRange').addEventListener('input', (e) => {
    const size = Number(e.target.value);
    $('fontSizeValue').textContent = size;
    saveSetting({ fontSize: size });
  });

  $('bgToggle').addEventListener('change', (e) => {
    saveSetting({ showBackground: e.target.checked });
  });

  $('revealToggle').addEventListener('change', (e) => {
    saveSetting({ progressiveReveal: e.target.checked });
  });

  $('engineSelect').addEventListener('change', (e) => {
    const engine = e.target.value;
    applyEnginePanels(engine);
    saveSetting({ engine });
    refreshActiveModelListIfStale();
  });

  $('localUrl').addEventListener('input', debouncedSaveLocalUrl);
  $('localTestBtn').addEventListener('click', testLocalServer);

  $('dubToggle').addEventListener('change', (e) => {
    saveSetting({ dubEnabled: e.target.checked });
    applyDubPanel(e.target.checked);
  });
  $('dubVoiceSelect').addEventListener('change', (e) => {
    saveSetting({ dubVoice: e.target.value });
  });
  $('dubSpeedRange').addEventListener('input', (e) => {
    const speed = Number(e.target.value);
    $('dubSpeedValue').textContent = faNum(speed.toFixed(2).replace(/0$/, ''));
    saveSetting({ dubSpeed: speed });
  });
  $('dubDuckRange').addEventListener('input', (e) => {
    const duck = Number(e.target.value);
    $('dubDuckValue').textContent = faNum(String(Math.round(duck * 100)));
    saveSetting({ dubDuck: duck });
  });
  $('dubTestBtn').addEventListener('click', testDubVoice);
  // آدرس سرور که عوض شد، فهرست صداها دیگر معتبر نیست
  $('localUrl').addEventListener('change', () => {
    dubVoicesLoaded = false;
    if (!$('dubConfig').hidden) loadDubVoices(true);
  });
  $('repairEngineSelect').addEventListener('change', (e) => {
    applyEnginePanels($('engineSelect').value);
    saveSetting({ repairEngine: e.target.value });
    refreshActiveModelListIfStale();
  });
  $('gateRange').addEventListener('input', (e) => {
    const gate = Number(e.target.value);
    $('gateValue').textContent = gate.toFixed(2);
    saveSetting({ confidenceGate: gate });
  });

  $('libreUrl').addEventListener('input', debouncedSaveLibre);
  $('libreApiKey').addEventListener('input', debouncedSaveLibre);

  $('claudeApiKey').addEventListener('input', debouncedSaveClaudeKey);
  $('claudeModel').addEventListener('change', (e) => {
    saveSetting({ claudeModel: e.target.value });
  });

  $('geminiApiKey').addEventListener('input', debouncedSaveGeminiKey);
  $('geminiModel').addEventListener('change', (e) => {
    saveSetting({ geminiModel: e.target.value });
  });
  $('geminiThinking').addEventListener('change', (e) => {
    saveSetting({ geminiThinking: geminiThinkingValue(e.target.value) });
  });
  $('geminiKeyCheckBtn').addEventListener('click', checkGeminiKeyTier);
  $('geminiModelsBtn').addEventListener('click', () => refreshGeminiModelList(true));
  $('geminiAutoNew').addEventListener('change', (e) => {
    saveSetting({ geminiAutoNew: e.target.checked });
    refreshGeminiModelList(false);
  });
  $('geminiFallback').addEventListener('change', (e) => {
    saveSetting({ geminiFallback: e.target.checked });
  });

  $('deepseekApiKey').addEventListener('input', debouncedSaveDeepseekKey);
  $('deepseekModel').addEventListener('change', (e) => {
    saveSetting({ deepseekModel: e.target.value });
  });

  $('openrouterModelSelect').addEventListener('change', (e) => {
    if (!e.target.value) return;
    $('openrouterModel').value = e.target.value;
    saveSetting({ openrouterModel: e.target.value });
  });

  $('openrouterApiKey').addEventListener('input', debouncedSaveOpenrouter);
  $('openrouterModel').addEventListener('input', debouncedSaveOpenrouter);
  $('openrouterModel').addEventListener('change', debouncedSaveOpenrouter);

  $('huggingfaceApiKey').addEventListener('input', debouncedSaveHuggingFace);
  $('huggingfaceModel').addEventListener('input', debouncedSaveHuggingFace);
  $('huggingfaceModel').addEventListener('change', debouncedSaveHuggingFace);
  $('huggingfaceModelSelect').addEventListener('change', (e) => {
    if (!e.target.value) return;
    $('huggingfaceModel').value = e.target.value;
    saveSetting({ huggingfaceModel: e.target.value });
  });
  $('huggingfaceModelsBtn').addEventListener('click', () => loadModels('huggingface'));
  $('huggingfaceApiKey').addEventListener('input', () => scheduleModelRefresh('huggingface'));

  $('baiApiKey').addEventListener('input', debouncedSaveBai);
  $('baiModel').addEventListener('input', debouncedSaveBai);
  $('baiModel').addEventListener('change', debouncedSaveBai);
  // انتخاب از فهرست فقط کادر متنی را پر می‌کند؛ ذخیره از همان‌جا انجام می‌شود
  $('baiModelSelect').addEventListener('change', (e) => {
    if (!e.target.value) return;
    $('baiModel').value = e.target.value;
    saveSetting({ baiModel: e.target.value });
  });
  $('baiModelsBtn').addEventListener('click', () => loadModels('bai'));
  $('baiApiKey').addEventListener('input', () => scheduleModelRefresh('bai'));

  $('codecraftApiKey').addEventListener('input', debouncedSaveCodecraft);
  $('codecraftModel').addEventListener('input', debouncedSaveCodecraft);
  $('codecraftModel').addEventListener('change', debouncedSaveCodecraft);
  $('codecraftModelSelect').addEventListener('change', (e) => {
    if (!e.target.value) return;
    $('codecraftModel').value = e.target.value;
    saveSetting({ codecraftModel: e.target.value });
  });
  $('codecraftModelsBtn').addEventListener('click', () => loadModels('codecraft'));
  $('codecraftApiKey').addEventListener('input', () => scheduleModelRefresh('codecraft'));

  $('fastStartToggle').addEventListener('change', (e) => {
    saveSetting({ fastStart: e.target.checked });
  });
  $('routewayApiKey').addEventListener('input', debouncedSaveRouteway);
  $('routewayModel').addEventListener('input', debouncedSaveRouteway);
  $('routewayModel').addEventListener('change', debouncedSaveRouteway);
  $('routewayModelSelect').addEventListener('change', (e) => {
    if (!e.target.value) return;
    $('routewayModel').value = e.target.value;
    saveSetting({ routewayModel: e.target.value });
  });
  $('routewayModelsBtn').addEventListener('click', () => loadModels('routeway'));
  $('routewayApiKey').addEventListener('input', () => scheduleModelRefresh('routeway'));

  // انتخاب از فهرست فقط کادر متنی را پر می‌کند؛ کادر متنی منبع حقیقت است
  // (تا بشود مدلی خارج از فهرست پیشنهادی هم دستی نوشت).
  $('aihubmixModelSelect').addEventListener('change', (e) => {
    if (!e.target.value) return;
    $('aihubmixModel').value = e.target.value;
    saveSetting({ aihubmixModel: e.target.value });
  });

  $('aihubmixApiKey').addEventListener('input', debouncedSaveAihubmix);
  $('aihubmixModel').addEventListener('input', debouncedSaveAihubmix);
  $('aihubmixModel').addEventListener('change', debouncedSaveAihubmix);
  // دامنه select است، نه متن آزاد — بی‌درنگ ذخیره می‌شود
  $('aihubmixBaseUrl').addEventListener('change', (e) => {
    saveSetting({ aihubmixBaseUrl: e.target.value });
  });

  $('trackSelect').addEventListener('change', async (e) => {
    await sendToContent({ type: 'SET_TRACK', trackId: e.target.value });
    refreshState();
  });

  $('retryBtn').addEventListener('click', async () => {
    setStatusUI('dot-busy', 'در حال تلاش دوباره…');
    await sendToContent({ type: 'RETRY' });
    setTimeout(refreshState, 500);
  });
}

// ---------------------------------------------------------------- راه‌اندازی

(async function init() {
  await loadSettingsIntoUI();
  bindEvents();
  // بدون await: گرفتن فهرست نباید نمایش وضعیت را معطل کند
  refreshActiveModelListIfStale();
  await refreshState();
  setInterval(refreshState, 1000);
})();
