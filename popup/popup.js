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
  engine: 'gemini',
  libreUrl: 'https://libretranslate.com',
  claudeModel: 'claude-opus-4-8',
  geminiModel: 'gemini-3.6-flash',
  deepseekModel: 'deepseek-v4-flash',
  openrouterModel: 'anthropic/claude-opus-5'
};

/*
 * کلیدهای API جدا از بقیهٔ تنظیمات، در chrome.storage.local: با حساب گوگل همگام
 * نمی‌شوند و فقط پاپ‌آپ و background.js آن‌ها را می‌خوانند (نه content script).
 */
const API_KEY_NAMES = ['libreApiKey', 'claudeApiKey', 'geminiApiKey', 'deepseekApiKey', 'openrouterApiKey'];

const STATUS_FA = {
  idle: 'در انتظار ویدیو',
  waiting: 'در انتظار بارگذاری پخش‌کننده…',
  fetching: 'در حال دریافت زیرنویس…',
  translating: 'در حال ترجمه…',
  ready: 'آماده ✓',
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
  const json = JSON.stringify([tracks, selectedTrackId]);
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
  const showProgress = res.status === 'translating';
  $('progressTrack').hidden = !showProgress;
  if (showProgress) {
    $('progressBar').style.width = Math.round((res.progress || 0) * 100) + '%';
  }

  updateTrackList(res.tracks || [], res.selectedTrackId, res.activeTrackId);
}

// ---------------------------------------------------------------- تنظیمات

async function loadSettingsIntoUI() {
  // کلیدهای نسخه‌های قبلی (در storage.sync) اول به storage.local منتقل شوند
  try {
    await chrome.runtime.sendMessage({ type: 'MIGRATE_KEYS' });
  } catch { /* سرویس‌ورکر در دسترس نبود؛ انتقال در اجرای بعدی انجام می‌شود */ }
  const keys = await chrome.storage.local.get(API_KEY_NAMES);
  const s = {
    ...DEFAULT_SETTINGS,
    ...(await chrome.storage.sync.get(DEFAULT_SETTINGS)),
    ...Object.fromEntries(API_KEY_NAMES.map((k) => [k, typeof keys[k] === 'string' ? keys[k] : '']))
  };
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
  $('geminiModel').value = s.geminiModel;
  $('deepseekApiKey').value = s.deepseekApiKey;
  $('deepseekModel').value = s.deepseekModel;
  $('openrouterApiKey').value = s.openrouterApiKey;
  $('openrouterModel').value = s.openrouterModel;
  $('libreConfig').hidden = s.engine !== 'libre';
  $('claudeConfig').hidden = s.engine !== 'claude';
  $('geminiConfig').hidden = s.engine !== 'gemini';
  $('deepseekConfig').hidden = s.engine !== 'deepseek';
  $('openrouterConfig').hidden = s.engine !== 'openrouter';
}

function saveSetting(patch) {
  chrome.storage.sync.set(patch);
}

/** ذخیرهٔ کلید در storage.local و خبر دادن به تب یوتیوب تا در صورت نیاز از نو ترجمه کند. */
async function saveKey(patch) {
  await chrome.storage.local.set(patch);
  sendToContent({ type: 'KEYS_CHANGED' });
}

let libreSaveTimer = null;
function debouncedSaveLibre() {
  if (libreSaveTimer) clearTimeout(libreSaveTimer);
  libreSaveTimer = setTimeout(() => {
    saveSetting({ libreUrl: $('libreUrl').value.trim() || DEFAULT_SETTINGS.libreUrl });
    saveKey({ libreApiKey: $('libreApiKey').value.trim() });
  }, 600);
}

let claudeSaveTimer = null;
function debouncedSaveClaudeKey() {
  if (claudeSaveTimer) clearTimeout(claudeSaveTimer);
  claudeSaveTimer = setTimeout(() => {
    saveKey({ claudeApiKey: $('claudeApiKey').value.trim() });
  }, 600);
}

let geminiSaveTimer = null;
function debouncedSaveGeminiKey() {
  if (geminiSaveTimer) clearTimeout(geminiSaveTimer);
  geminiSaveTimer = setTimeout(() => {
    saveKey({ geminiApiKey: $('geminiApiKey').value.trim() });
  }, 600);
}

let openrouterSaveTimer = null;
function debouncedSaveOpenrouter() {
  if (openrouterSaveTimer) clearTimeout(openrouterSaveTimer);
  openrouterSaveTimer = setTimeout(() => {
    saveSetting({
      openrouterModel: $('openrouterModel').value.trim() || DEFAULT_SETTINGS.openrouterModel
    });
    saveKey({ openrouterApiKey: $('openrouterApiKey').value.trim() });
  }, 600);
}

let deepseekSaveTimer = null;
function debouncedSaveDeepseekKey() {
  if (deepseekSaveTimer) clearTimeout(deepseekSaveTimer);
  deepseekSaveTimer = setTimeout(() => {
    saveKey({ deepseekApiKey: $('deepseekApiKey').value.trim() });
  }, 600);
}

// ---------------------------------------------------------------- رویدادها

function bindEvents() {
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
    $('libreConfig').hidden = engine !== 'libre';
    $('claudeConfig').hidden = engine !== 'claude';
    $('geminiConfig').hidden = engine !== 'gemini';
    $('deepseekConfig').hidden = engine !== 'deepseek';
    $('openrouterConfig').hidden = engine !== 'openrouter';
    saveSetting({ engine });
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

  $('deepseekApiKey').addEventListener('input', debouncedSaveDeepseekKey);
  $('deepseekModel').addEventListener('change', (e) => {
    saveSetting({ deepseekModel: e.target.value });
  });

  $('openrouterApiKey').addEventListener('input', debouncedSaveOpenrouter);
  $('openrouterModel').addEventListener('input', debouncedSaveOpenrouter);
  $('openrouterModel').addEventListener('change', debouncedSaveOpenrouter);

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
  await refreshState();
  setInterval(refreshState, 1000);
})();
