/* Searchable transcript, isolated from YouTube CSS using a shadow root. */
(function (root) {
  'use strict';
  function create({ getState, onSeek, onRetranslate, onExport, onRetry }) {
    const host = document.createElement('div');
    host.className = 'pfs-transcript-host';
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        :host{position:absolute;inset:0;pointer-events:none;z-index:65;font-family:'Segoe UI',Tahoma,sans-serif;color:#f1f5f9;font-size:14px;direction:rtl}
        *{box-sizing:border-box} [hidden]{display:none!important}
        button,input,select{font:inherit} button{cursor:pointer;color:inherit;background:#253249;border:1px solid #475569;border-radius:7px;padding:8px 10px}
        button:hover{background:#344766}button:focus-visible,input:focus-visible,select:focus-visible{outline:2px solid #60a5fa;outline-offset:2px}
        button:disabled{opacity:.5;cursor:wait}.launch{position:absolute;top:12px;left:12px;pointer-events:auto;background:#111b2be6}
        section{pointer-events:auto;position:absolute;top:52px;bottom:64px;left:12px;width:min(400px,calc(100% - 24px));min-height:140px;display:flex;flex-direction:column;background:#111b2bf7;border:1px solid #41516a;border-radius:12px;box-shadow:0 12px 36px #0008;overflow:hidden}
        header{display:flex;align-items:center;justify-content:space-between;padding:10px 12px;border-bottom:1px solid #334155}h2{font-size:16px;margin:0}
        .tools{padding:10px;display:grid;gap:8px}.actions{display:flex;gap:6px;flex-wrap:wrap}
        input,select{min-width:0;width:100%;background:#0b1423;color:#e2e8f0;border:1px solid #475569;padding:8px;border-radius:6px}
        select{width:auto;flex:1} .notice{margin:0;font-size:12px;line-height:1.6;color:#cbd5e1}
        .list{overflow:auto;overscroll-behavior:contain;flex:1;padding:0 10px 10px}.row{border:1px solid #344156;border-radius:8px;margin-bottom:8px;padding:8px;background:#172337}
        .row[aria-current=true]{border-color:#60a5fa;background:#203c5c}.seek{background:none;border:0;padding:0;width:100%;text-align:right;display:grid;gap:5px;line-height:1.7}.time{color:#93c5fd;direction:ltr;text-align:right;font-size:12px}.source{color:#aabbd0;font-size:12px}.fa{color:#fff;font-size:14px}.review{color:#fbbf24;font-size:11px}.redo{font-size:12px;margin-top:7px;padding:4px 8px}.more{width:100%}
      </style>
      <button class="launch" part="launch" type="button" aria-expanded="false">متن ویدیو</button>
      <section hidden role="region" aria-label="متن و ترجمهٔ ویدیو">
        <header><h2>متن و ترجمه</h2><button class="close" aria-label="بستن پنل" type="button">✕</button></header>
        <div class="tools">
          <input class="search" type="search" placeholder="جست‌وجو در فارسی یا متن اصلی…" aria-label="جست‌وجوی متن" />
          <div class="actions"><select class="format" aria-label="زبان خروجی SRT"><option value="fa">SRT فارسی</option><option value="both">SRT دوزبانه</option></select><button class="export" type="button">دریافت</button><button class="retry" type="button">ادامهٔ ترجمه</button></div>
          <p class="notice" role="status" aria-live="polite"></p>
        </div>
        <div class="list" aria-label="جمله‌های زیرنویس"></div>
      </section>`;
    const $ = selector => shadow.querySelector(selector);
    let limit = 100, version = '', lastActive = -1;
    const rows = new Map();
    const notify = text => { $('.notice').textContent = text; };
    const toggle = (open = $('section').hidden) => {
      $('section').hidden = !open;
      $('.launch').setAttribute('aria-expanded', String(open));
      if (open) { refresh(true); $('.search').focus(); } else $('.launch').focus();
    };
    $('.launch').onclick = () => toggle();
    $('.close').onclick = () => toggle(false);
    $('.search').oninput = () => { limit = 100; refresh(true); };
    $('.export').onclick = () => { try { onExport($('.format').value === 'both'); } catch (err) { notify(err.message); } };
    $('.retry').onclick = () => onRetry();
    shadow.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Escape') toggle(false); });
    for (const event of ['click', 'dblclick', 'pointerdown', 'pointerup', 'keyup', 'wheel']) shadow.addEventListener(event, e => e.stopPropagation());
    function refresh(force = false) {
      const state = getState();
      const player = document.getElementById('movie_player');
      if (player && host.parentNode !== player) player.appendChild(host);
      host.hidden = !state.settings.enabled || !state.cues.length || !!player?.classList.contains('ad-showing');
      if ($('section').hidden) return;
      const currentVersion = `${state.generation}:${state.revision}:${state.status}:${state.statusDetail}`;
      if (!force && version === currentVersion) return;
      version = currentVersion;
      const query = PFSWorkflow.searchText($('.search').value);
      const matches = state.cues.map((cue, i) => ({ cue, i })).filter(({ cue }) => PFSWorkflow.searchText(cue.text + ' ' + (cue.fa || '')).includes(query));
      const ready = state.cues.filter(c => c.fa).length;
      const pending = state.cues.filter(c => !c.fa || c.reviewPending).length;
      notify(`${ready.toLocaleString('fa-IR')} از ${state.cues.length.toLocaleString('fa-IR')} بخش آماده • ${matches.length.toLocaleString('fa-IR')} نتیجه${pending ? ' • خروجی فقط شامل ترجمه‌های آماده است' : ''}`);
      $('.export').disabled = !ready;
      $('.retry').disabled = state.status === 'translating' || !pending;
      const scroll = $('.list').scrollTop;
      $('.list').replaceChildren(); rows.clear();
      for (const { cue, i } of matches.slice(0, limit)) {
        const row = document.createElement('article'); row.className = 'row';
        const seek = document.createElement('button'); seek.type = 'button'; seek.className = 'seek';
        const time = document.createElement('span'); time.className = 'time'; time.textContent = PFSWorkflow.srtTime(cue.start).slice(0, -4);
        const source = document.createElement('span'); source.className = 'source'; source.dir = 'auto'; source.textContent = cue.text;
        const fa = document.createElement('span'); fa.className = 'fa'; fa.textContent = cue.fa || 'در انتظار ترجمه…';
        seek.append(time, source, fa); seek.onclick = () => onSeek(cue.start);
        row.append(seek);
        if (cue.reviewPending) { const note = document.createElement('div'); note.className = 'review'; note.textContent = 'ترجمهٔ اولیه؛ بازبینی هنوز کامل نشده'; row.append(note); }
        const redo = document.createElement('button'); redo.type = 'button'; redo.className = 'redo'; redo.textContent = 'بازترجمهٔ این جمله';
        redo.disabled = !!state.nativePersian || !!state.retranslating?.has(i);
        redo.onclick = async () => { redo.disabled = true; try { await onRetranslate(i); notify('ترجمهٔ جمله به‌روزرسانی شد.'); } catch (err) { notify(err.message); } finally { redo.disabled = false; } };
        row.append(redo); $('.list').append(row); rows.set(i, row);
      }
      if (matches.length > limit) { const more = document.createElement('button'); more.type = 'button'; more.className = 'more'; more.textContent = 'نمایش ۱۰۰ بخش دیگر'; more.onclick = () => { limit += 100; refresh(true); }; $('.list').append(more); }
      $('.list').scrollTop = scroll;
      highlight(lastActive);
    }
    function highlight(index) {
      if (index === lastActive) return;
      if (rows.has(lastActive)) rows.get(lastActive).removeAttribute('aria-current');
      lastActive = index;
      if (rows.has(index)) rows.get(index).setAttribute('aria-current', 'true');
    }
    return { toggle, refresh, highlight, host };
  }
  root.PFSTranscript = { create };
})(typeof globalThis !== 'undefined' ? globalThis : this);
