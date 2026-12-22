/**
 * injected.js — در دنیای اصلی صفحه (MAIN world) و در document_start اجرا می‌شود.
 *
 * سه وظیفه دارد:
 *   1. گزارش playerResponse (لیست ترک‌های زیرنویس) به content.js
 *   2. شنود درخواست‌های /api/timedtext خودِ پخش‌کننده (fetch و XHR) و ارسال بدنه
 *      پاسخ به content.js — چون درخواست مستقیم افزونه به این endpoint ممکن است
 *      به‌دلیل نبود POT token با بدنه خالی پاسخ داده شود، ولی درخواست خود player
 *      همیشه معتبر است.
 *   3. اجرای فرمان فعال/غیرفعال‌سازی زیرنویس روی player (برای وادارکردن player
 *      به دانلود زیرنویس وقتی کاربر CC را روشن نکرده است)
 *
 * ارتباط با content.js فقط از طریق CustomEvent با detail رشته‌ای JSON است.
 */
(() => {
  'use strict';

  const REQ_EVENT = 'PFS_GET_PLAYER_DATA';
  const RES_EVENT = 'PFS_PLAYER_DATA';
  const TT_EVENT = 'PFS_TIMEDTEXT';
  const CMD_EVENT = 'PFS_PLAYER_COMMAND';
  const CMD_RESULT_EVENT = 'PFS_PLAYER_COMMAND_RESULT';

  // ---------------------------------------------- شنود درخواست‌های timedtext

  function reportTimedtext(url, body) {
    if (!body || typeof body !== 'string') return;
    // فقط پاسخ‌های JSON (fmt=json3) به کار می‌آیند
    if (body[0] !== '{') return;
    document.dispatchEvent(
      new CustomEvent(TT_EVENT, { detail: JSON.stringify({ url: String(url), body }) })
    );
  }

  const origFetch = window.fetch;
  window.fetch = function (...args) {
    const promise = origFetch.apply(this, args);
    try {
      const input = args[0];
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      if (url && url.indexOf('/api/timedtext') !== -1) {
        promise
          .then((res) => {
            try {
              res.clone().text().then((body) => reportTimedtext(url, body)).catch(() => {});
            } catch (e) { /* clone ممکن نبود */ }
          })
          .catch(() => {});
      }
    } catch (e) { /* شنود نباید fetch اصلی را خراب کند */ }
    return promise;
  };

  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    try {
      this.__pfsUrl = String(url);
    } catch (e) { /* مهم نیست */ }
    return origOpen.apply(this, arguments);
  };

  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function () {
    try {
      if (this.__pfsUrl && this.__pfsUrl.indexOf('/api/timedtext') !== -1) {
        this.addEventListener('load', () => {
          try {
            reportTimedtext(this.__pfsUrl, this.responseText);
          } catch (e) { /* پاسخ متنی نبود */ }
        });
      }
    } catch (e) { /* شنود نباید XHR اصلی را خراب کند */ }
    return origSend.apply(this, arguments);
  };

  // ---------------------------------------------- گزارش playerResponse

  function getPlayerResponse() {
    // منبع اول: خود player (همیشه مربوط به ویدیوی فعلی است، حتی بعد از ناوبری SPA)
    try {
      const player = document.getElementById('movie_player');
      if (player && typeof player.getPlayerResponse === 'function') {
        const r = player.getPlayerResponse();
        if (r) return r;
      }
    } catch (e) { /* منبع دوم را امتحان می‌کنیم */ }
    // منبع دوم: متغیر بارگذاری اولیه (بعد از ناوبری SPA کهنه است؛ content.js با
    // مقایسه videoId با آدرس صفحه داده کهنه را رد می‌کند)
    return window.ytInitialPlayerResponse || null;
  }

  function trackName(t) {
    if (t.name) {
      if (t.name.simpleText) return t.name.simpleText;
      if (Array.isArray(t.name.runs)) return t.name.runs.map((r) => r.text).join('');
    }
    return t.languageCode || '';
  }

  document.addEventListener(REQ_EVENT, (ev) => {
    const requestId = typeof ev.detail === 'string' ? ev.detail : '';
    const payload = { requestId, videoId: null, tracks: [], description: '' };

    const pr = getPlayerResponse();
    if (pr) {
      payload.videoId = (pr.videoDetails && pr.videoDetails.videoId) || null;
      // املای درست نام‌ها و اصطلاحات معمولاً در توضیحات ویدیو هست
      payload.description = String((pr.videoDetails && pr.videoDetails.shortDescription) || '').slice(0, 1500);
      const captions = (pr.captions && pr.captions.playerCaptionsTracklistRenderer) || {};
      const list = captions.captionTracks || [];
      const audio = (captions.audioTracks || [])[captions.defaultAudioTrackIndex || 0];
      const defaultIndex = audio ? audio.defaultCaptionTrackIndex : undefined;
      payload.tracks = list.map((t, i) => ({
        baseUrl: t.baseUrl,
        languageCode: t.languageCode || '',
        vssId: t.vssId || '',
        kind: t.kind || '', // 'asr' یعنی زیرنویس خودکار (تولید ماشینی)
        isTranslatable: !!t.isTranslatable,
        isDefault: i === defaultIndex,
        name: trackName(t)
      }));
    }

    document.dispatchEvent(new CustomEvent(RES_EVENT, { detail: JSON.stringify(payload) }));
  });

  // ---------------------------------------------- فرمان‌های کنترل player

  document.addEventListener(CMD_EVENT, (ev) => {
    let cmd;
    try {
      cmd = JSON.parse(ev.detail);
    } catch {
      return;
    }
    const player = document.getElementById('movie_player');
    const result = { requestId: cmd.requestId || '', ok: false, captionsWereOn: false };

    try {
      if (player && cmd.action === 'activate') {
        // آیا ماژول زیرنویس از قبل فعال بود؟ (یعنی کاربر خودش CC را روشن کرده)
        const modules = typeof player.getOptions === 'function' ? player.getOptions() || [] : [];
        result.captionsWereOn = modules.indexOf('captions') !== -1;

        if (!result.captionsWereOn && typeof player.loadModule === 'function') {
          player.loadModule('captions');
        }
        if (typeof player.setOption === 'function') {
          if (cmd.languageCode) {
            player.setOption('captions', 'track', { languageCode: cmd.languageCode });
          }
          if (cmd.translationLanguage) {
            player.setOption('captions', 'translationLanguage', {
              languageCode: cmd.translationLanguage
            });
          }
        }
        result.ok = true;
      } else if (player && cmd.action === 'deactivate') {
        if (typeof player.unloadModule === 'function') player.unloadModule('captions');
        result.ok = true;
      }
    } catch (e) { /* result.ok = false باقی می‌ماند */ }

    document.dispatchEvent(new CustomEvent(CMD_RESULT_EVENT, { detail: JSON.stringify(result) }));
  });
})();
