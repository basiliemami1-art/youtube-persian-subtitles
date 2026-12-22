/* Pure subtitle workflow helpers; shared by the content script and node:test. */
(function (root) {
  'use strict';
  const VERSION = 5;
  function parseGlossary(text) {
    const terms = new Map();
    for (const line of String(text || '').split(/\r?\n/)) {
      if (!line.trim()) continue;
      const match = line.match(/^(.+?)\s*(?:=>|=|→)\s*(.+)$/);
      if (!match) throw new Error('هر خط واژه‌نامه باید به شکل term = معادل فارسی باشد.');
      const term = match[1].trim(), fa = match[2].trim();
      if (term.length > 120 || fa.length > 180) throw new Error('هر اصطلاح یا معادل باید کوتاه‌تر باشد.');
      terms.set(term.toLowerCase(), { term, fa });
    }
    if (terms.size > 80) throw new Error('حداکثر ۸۰ اصطلاح می‌توانید ذخیره کنید.');
    return [...terms.values()];
  }
  function mergeGlossary(automatic, manual) {
    const map = new Map();
    for (const term of [...(automatic || []), ...(manual || [])]) {
      if (typeof term.term === 'string' && typeof term.fa === 'string') {
        map.set(term.term.toLowerCase(), { term: term.term, fa: term.fa });
      }
    }
    return [...map.values()];
  }
  function profile(s) {
    const engine = s.engine;
    const reviewer = engine === 'hybrid' ? s.repairEngine || 'gemini' : engine;
    return {
      version: VERSION, engine, model: s[reviewer + 'Model'] || '',
      localUrl: /^(local|hybrid)$/.test(engine) ? String(s.localUrl || '').replace(/\/+$/, '') : '',
      libreUrl: engine === 'libre' ? s.libreUrl : '',
      reviewer: engine === 'hybrid' ? reviewer : '',
      gate: engine === 'hybrid' ? s.confidenceGate : null,
      style: s.translationStyle || 'auto', glossary: parseGlossary(s.customGlossary),
      // فقط وقتی از پیش‌فرض فاصله دارد اضافه می‌شود تا کشِ ترجمه‌های قبلی
      // (که سهمیه خرجشان شده) بی‌دلیل باطل نشود.
      ...(reviewer === 'gemini' && (s.geminiThinking === 'medium' || s.geminiThinking === 'high')
        ? { thinking: s.geminiThinking } : {})
    };
  }
  /**
   * یوتیوب تعداد اعلان‌ها را جلوی عنوان می‌گذارد: «(3) My video - YouTube».
   * این عدد ربطی به ویدیو ندارد و نباید کش را باطل کند یا به مدل برسد.
   */
  function stripNotificationCount(title) {
    return String(title || '').replace(/^\s*\([\d۰-۹٠-٩]+\+?\)\s+/, '');
  }
  async function fingerprint(videoId, trackId, cues, settings, title) {
    const data = JSON.stringify([videoId, trackId, stripNotificationCount(title), profile(settings), cues.map(c => [c.start, c.end, c.text])]);
    const bytes = await root.crypto.subtle.digest('SHA-256', new TextEncoder().encode(data));
    return 'pfsCache:v3:' + Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
  }
  class TranslationQueue {
    constructor(units, cues, maxAttempts = 2) {
      this.units = units;
      this.maxAttempts = maxAttempts;
      this.items = units.map(u => ({
        done: u.members.every(i => typeof cues[i].fa === 'string' && cues[i].fa.trim() && !cues[i].reviewPending),
        busy: false, attempts: 0
      }));
    }
    take(nowMs, limit = 8) {
      const available = this.items.map((s, i) => i).filter(i => {
        const s = this.items[i];
        return !s.done && !s.busy && s.attempts < this.maxAttempts;
      });
      // Recompute on EVERY request, so a seek reprioritizes work already queued.
      available.sort((a, b) => {
        const rank = i => this.units[i].end > nowMs ? this.units[i].start - nowMs : 1e12 + nowMs - this.units[i].end;
        return rank(a) - rank(b);
      });
      if (!available.length) return [];
      const first = available[0];
      const near = this.units[first].end > nowMs && this.units[first].start < nowMs + 20000;
      const selected = [first];
      // Keep batches contiguous for linguistic context; cap the initial buffer.
      for (const i of available.slice(1)) {
        if (selected.length >= limit || i !== selected[selected.length - 1] + 1) break;
        if (near && this.units[i].start >= nowMs + 20000) break;
        selected.push(i);
      }
      selected.forEach(i => { this.items[i].busy = true; this.items[i].attempts++; });
      return selected;
    }
    finish(indices, succeeded) {
      indices.forEach((i, k) => { this.items[i].busy = false; this.items[i].done = !!succeeded[k]; });
    }
    get remaining() { return this.items.filter(i => !i.done).length; }
  }
  function srtTime(ms) {
    ms = Math.max(0, Math.round(ms));
    const pad = (n, length = 2) => String(n).padStart(length, '0');
    return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)},${pad(ms % 1000, 3)}`;
  }

  function subtitlePages(text, maxChars = 42, maxLines = 2) {
    return layoutPages(text, maxChars, value => Array.from(value).length, maxLines)
      .map(page => page.lines.map(words => words.join(' ')).join('\n'));
  }

  function semanticEntries(cues) {
    const entries = [];
    const seen = new Set();
    for (let i = 0; i < cues.length; i++) {
      const cue = cues[i];
      if (!cue || !cue.fa || !cue.fa.trim()) continue;
      if (cue.unitFa && cue.unitKey) {
        if (seen.has(cue.unitKey)) continue;
        seen.add(cue.unitKey);
        entries.push({
          start: Number.isFinite(cue.unitStart) ? cue.unitStart : cue.start,
          end: Number.isFinite(cue.unitEnd) ? cue.unitEnd : cue.end,
          fa: cue.unitFa,
          text: cue.unitSource || cue.text,
          semantic: true
        });
      } else {
        entries.push({ start: cue.start, end: cue.end, fa: cue.fa, text: cue.text, semantic: false });
      }
    }
    return entries.sort((a, b) => a.start - b.start);
  }

  function toSrt(cues, delayMs = 0, bilingual = false) {
    const clean = s => String(s).replace(/\r/g, '').replace(/\n\s*\n/g, '\n').trim();
    const entries = semanticEntries(cues);
    const output = [];
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (entry.end + delayMs <= 0) continue;

      // cueهای قدیمی/بومی عین رفتار قبلی را حفظ می‌کنند. واحدهای ترجمهٔ تازه
      // با همان منطقِ صفحه‌بندی و زمان خواندنِ overlay صادر می‌شوند.
      if (!entry.semantic) {
        output.push({ start: entry.start, end: entry.end, text: clean(entry.fa) + (bilingual ? '\n' + clean(entry.text) : '') });
        continue;
      }

      const pages = subtitlePages(entry.fa);
      const sourcePages = bilingual ? subtitlePages(entry.text, 48, 1) : [];
      const chars = Array.from(clean(entry.fa)).length;
      const readingEnd = entry.start + Math.max(1100, Math.round(chars / 15 * 1000));
      let displayEnd = Math.max(entry.end, Math.min(entry.start + 7000, Math.max(entry.end + 2200, readingEnd)));
      const next = entries[i + 1];
      if (next) displayEnd = Math.max(entry.end, Math.min(displayEnd, next.start));
      const span = Math.max(pages.length, displayEnd - entry.start);
      const weights = pages.map(page => Math.max(1, Array.from(page.replace(/\s/g, '')).length));
      const totalWeight = weights.reduce((sum, value) => sum + value, 0);
      let elapsed = 0;
      pages.forEach((page, pageIndex) => {
        const start = entry.start + elapsed;
        elapsed = pageIndex === pages.length - 1
          ? span
          : Math.round(span * weights.slice(0, pageIndex + 1).reduce((sum, value) => sum + value, 0) / totalWeight);
        const end = entry.start + elapsed;
        const sourceIndex = sourcePages.length
          ? Math.min(sourcePages.length - 1, Math.floor(pageIndex * sourcePages.length / pages.length))
          : -1;
        output.push({
          start,
          end: Math.max(start + 1, end),
          text: clean(page) + (sourceIndex >= 0 ? '\n' + clean(sourcePages[sourceIndex]) : '')
        });
      });
    }
    return output.map((item, index) =>
      `${index + 1}\n${srtTime(item.start + delayMs)} --> ${srtTime(Math.max(item.start + delayMs + 1, item.end + delayMs))}\n${item.text}\n`
    ).join('\n');
  }
  function searchText(text) {
    return String(text || '').toLowerCase().replace(/[يى]/g, 'ی').replace(/ك/g, 'ک').replace(/[\u200c\u200e\u200f]/g, ' ').replace(/\s+/g, ' ').trim();
  }
  // Fit by measured word width. Prefer punctuation, then balanced phrase breaks.
  // Overlong cues become timed pages; font size never has to shrink.
  /*
   * متعادل‌سازی دو خط یک صفحه.
   *
   * پرکردنِ حریصانهٔ خط اول تا لبهٔ عرض، خط دوم را گاهی با یک یا دو کلمه
   * تنها می‌گذارد. چشم آن را «پریدن جمله به خط بعد» می‌بیند و آزاردهنده است.
   * اینجا کلمه‌های انتهای خط اول را یکی‌یکی به خط دوم می‌بریم تا اختلاف عرض
   * کمینه شود — ترتیب و تعداد کلمه‌ها دست‌نخورده می‌ماند و هر دو خط هم داخل
   * عرض مجاز باقی می‌مانند.
   */
  function balanceTwoLines(lines, width, measure) {
    let first = lines[0];
    let second = lines[1];
    let best = Math.abs(measure(first.join(' ')) - measure(second.join(' ')));
    while (first.length > 1) {
      const nextFirst = first.slice(0, -1);
      const nextSecond = [first[first.length - 1]].concat(second);
      if (measure(nextSecond.join(' ')) > width) break;
      const diff = Math.abs(
        measure(nextFirst.join(' ')) - measure(nextSecond.join(' '))
      );
      if (diff >= best) break;
      first = nextFirst;
      second = nextSecond;
      best = diff;
    }
    lines[0] = first;
    lines[1] = second;
  }

  function layoutPages(text, width, measure, maxLines = 2) {
    const words = String(text || '').trim().split(/\s+/).filter(Boolean);
    const pages = [];
    let cursor = 0;
    width = Math.max(40, width);
    while (cursor < words.length) {
      const lines = [], start = cursor;
      for (let line = 0; line < maxLines && cursor < words.length; line++) {
        let end = cursor + 1;
        while (end < words.length && measure(words.slice(cursor, end + 1).join(' ')) <= width) end++;
        if (end < words.length) {
          for (let j = end; j > cursor + 1; j--) {
            if (/[،؛.!؟:]$/.test(words[j - 1]) && measure(words.slice(cursor, j).join(' ')) >= width * 0.55) { end = j; break; }
          }
        }
        lines.push(words.slice(cursor, end));
        cursor = end;
      }
      if (lines.length === 2) balanceTwoLines(lines, width, measure);
      pages.push({ lines, start, end: cursor, total: words.length });
    }
    return pages;
  }
  const api = {
    VERSION, parseGlossary, mergeGlossary, profile, stripNotificationCount, fingerprint, TranslationQueue,
    toSrt, srtTime, subtitlePages, semanticEntries, searchText, layoutPages, balanceTwoLines
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.PFSWorkflow = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
