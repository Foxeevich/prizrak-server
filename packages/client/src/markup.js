// markup.js — форматирование текста сообщений (десктоп 2.1.177, Android 2.1.214; Fox 03.10: «в строке сообщения нет
// жирного, курсива и прочего, вставка с другого места — с форматированием, как в Заметках»).
//
// Форматирование едет ВНУТРИ текста сообщения разметкой в духе Telegram — протокол, сервер, история, архив, правки,
// пересылка не меняются, а старые клиенты видят звёздочки вокруг слова (как в Telegram до форматирования):
//   **жирный**  __курсив__  ++подчёркнутый++  ~~зачёркнутый~~  ||скрытый||  `моноширинный`
//   ```блок кода```   [текст](https://ссылка)   > цитата (строка начинается с «> »)
// Обратный слэш перед служебным знаком — сам знак: \*\* — две звёздочки, не жирный.
// Чистые функции без DOM (кроме htmlToMarkup — ей нужен браузер) — общие для десктопа и телефона, тесты: node:test.

export const MARKS = { '**': 'b', '__': 'i', '++': 'u', '~~': 's', '||': 'sp' };
const MARK_OF = { b: '**', i: '__', u: '++', s: '~~', sp: '||' };
const ESC_CH = '\\*_+~|`[]>';
const URL_AT = /^(?:https?:\/\/|www\.)[^\s<]+/i;
const LINK_AT = /^\[((?:\\.|[^\]\n\\]){1,2000})\]\(((?:https?:\/\/|mailto:)[^\s()]{1,2048})\)/i;
const MAX_DEPTH = 6;
const WORD = /[\p{L}\p{N}]/u;

/** Есть ли в тексте хоть что-то похожее на разметку (быстрая проверка — обычные сообщения идут прежним путём). */
export function hasMarkup(text) {
  const s = String(text || '');
  return /\*\*|__|\+\+|~~|\|\||`|\]\(|\\[\\*_+~|`[\]>]/.test(s) || /(^|\n)>/.test(s);
}

function parseInline(s, depth = 0) {
  const out = []; let buf = '';
  const flush = () => { if (buf) { out.push({ t: 'text', s: buf }); buf = ''; } };
  const failFrom = {}; // маркер → с какой позиции закрывающего уже точно нет (без квадратичного перебора)
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '\\' && i + 1 < s.length && ESC_CH.includes(s[i + 1])) { buf += s[i + 1]; i += 2; continue; }
    if ((ch === 'h' || ch === 'H' || ch === 'w' || ch === 'W') && (i === 0 || /[\s(\[<"'«„]/.test(s[i - 1]))) {
      const m = URL_AT.exec(s.slice(i, i + 4096)); if (m) { buf += m[0]; i += m[0].length; continue; } // ссылку целиком — «__» внутри адреса не курсив
    }
    if (ch === '`') { const j = s.indexOf('`', i + 1); if (j > i + 1) { flush(); out.push({ t: 'code', s: s.slice(i + 1, j) }); i = j + 1; continue; } }
    if (ch === '[' && depth < MAX_DEPTH) {
      const m = LINK_AT.exec(s.slice(i, i + 4200));
      if (m) { flush(); out.push({ t: 'a', href: m[2], c: parseInline(m[1], depth + 1) }); i += m[0].length; continue; }
    }
    const two = s.substr(i, 2); const tag = MARKS[two];
    const wordy = two === '__' || two === '++'; // «snake__case», «C++ и C++» — не курсив и не подчёркивание: эти два — только на границе слова
    if (tag && wordy && ((i > 0 && WORD.test(s[i - 1])) || /\s/.test(s[i + 2] || ' '))) { buf += two; i += 2; continue; }
    if (tag && depth < MAX_DEPTH && !(failFrom[two] != null && i + 2 >= failFrom[two])) {
      const j = findClose(s, two, i + 2);
      if (j > i + 2) { flush(); out.push({ t: tag, c: parseInline(s.slice(i + 2, j), depth + 1) }); i = j + 2; continue; }
      if (j < 0) failFrom[two] = i + 2;
    }
    buf += ch; i++;
  }
  flush();
  return out;
}
function findClose(s, mk, from) {
  const wordy = mk === '__' || mk === '++';
  for (let j = from; j <= s.length - 2; j++) {
    const c = s[j];
    if (c === '\\') { j++; continue; }
    if (c === '`') { const k = s.indexOf('`', j + 1); if (k > j + 1) { j = k; continue; } }
    if (c === mk[0] && s[j + 1] === mk[1]) { if (wordy && (/\s/.test(s[j - 1] || ' ') || WORD.test(s[j + 2] || ''))) { j++; continue; } return j; }
  }
  return -1;
}
// Обычный кусок (без ```): строки «> …» подряд — цитата, остальное — строчная разметка.
function parseLines(seg, out) {
  const lines = seg.split('\n'); let run = [], quote = null;
  const flushRun = () => { if (run.length) { out.push({ t: 'p', c: parseInline(run.join('\n')) }); run = []; } };
  const flushQuote = () => { if (quote) { out.push({ t: 'q', c: parseInline(quote.join('\n')) }); quote = null; } };
  for (const ln of lines) {
    const m = /^>( ?)(.*)$/.exec(ln);
    if (m) { flushRun(); (quote || (quote = [])).push(m[2]); } else { flushQuote(); run.push(ln); }
  }
  flushRun(); flushQuote();
}
/**
 * Текст → дерево: блоки {t:'p'|'q', c:[…]} и {t:'pre', s, lang?}; внутри — {t:'text', s}, {t:'code', s},
 * {t:'b'|'i'|'u'|'s'|'sp', c}, {t:'a', href, c}.
 */
export function parseMarkup(text) {
  const s = String(text == null ? '' : text); const out = [];
  if (!hasMarkup(s)) { out.push({ t: 'p', c: [{ t: 'text', s }] }); return out; }
  const re = /```([\s\S]*?)```/g; let last = 0, m;
  const pushSeg = (seg) => { if (seg) parseLines(seg, out); };
  while ((m = re.exec(s))) {
    let before = s.slice(last, m.index); if (before.endsWith('\n')) before = before.slice(0, -1);
    pushSeg(before);
    let body = m[1], lang = null;
    const lm = /^([A-Za-z0-9_+#.-]{1,20})\n/.exec(body); if (lm && body.length > lm[0].length) { lang = lm[1]; body = body.slice(lm[0].length); }
    else if (body.startsWith('\n')) body = body.slice(1);
    if (body.endsWith('\n')) body = body.slice(0, -1);
    out.push({ t: 'pre', s: body, ...(lang ? { lang } : {}) });
    last = m.index + m[0].length; if (s[last] === '\n') last++;
  }
  pushSeg(s.slice(last));
  if (!out.length) out.push({ t: 'p', c: [{ t: 'text', s: '' }] });
  return out;
}
function plainOf(nodes) { let r = ''; for (const n of nodes || []) r += n.t === 'text' || n.t === 'code' ? n.s : plainOf(n.c); return r; }
/** Разметка → обычный текст (превью в списке чатов, уведомления, поиск, копирование «как текст»). */
export function stripMarkup(text) {
  const s = String(text == null ? '' : text);
  if (!hasMarkup(s)) return s;
  return parseMarkup(s).map((b) => (b.t === 'pre' ? b.s : plainOf(b.c))).join('\n');
}
// 2.1.184 / 2.1.220 (Fox 04.10: «зачеркнуть / снять форматирование сообщения из контекстного меню — показать, что заявка
// выполнена»). Работают поверх разметки: зачеркнуть — весь текст сообщения как ~~…~~ (кроме блоков кода), снять — чистый текст.
/** Всё сообщение зачёркнуто (каждая строка/абзац)? */
export function isStruckAll(text) {
  const lines = String(text == null ? '' : text).split('\n').filter((ln) => ln.trim());
  if (!lines.length) return false;
  return lines.every((ln) => { if (!/^\s*~~[\s\S]*~~\s*$/.test(ln) || /^\s*```/.test(ln)) return false; const b = parseMarkup(ln.trim()); return b.length === 1 && b[0].t !== 'pre' && b[0].c && b[0].c.length === 1 && b[0].c[0].t === 's'; });
}
/** Зачеркнуть всё сообщение (сохранив остальное форматирование внутри). Уже зачёркнуто — снять зачёркивание. */
export function toggleStrikeAll(text) {
  const s = String(text == null ? '' : text);
  if (isStruckAll(s)) return s.split('\n').map((ln) => ln.replace(/^(\s*)~~([\s\S]*)~~(\s*)$/, '$1$2$3')).join('\n');
  return s.split('\n').map((ln) => (ln.trim() && !/^\s*```/.test(ln) ? '~~' + ln.replace(/~~/g, '') + '~~' : ln)).join('\n');
}
/** Снять всё форматирование: чистый текст, в котором служебные знаки экранированы (чтобы не сработали снова). */
export function plainMarkup(text) { const s = String(text == null ? '' : text); return hasMarkup(s) ? escapeMarkup(stripMarkup(s)) : s; }
/** Обычный текст → безопасный для разметки (служебные знаки экранируются только там, где иначе сработали бы). */
export function escapeMarkup(text) {
  const all = String(text == null ? '' : text);
  // ссылки — как есть: разборщик берёт адрес целиком, «__» и «**» внутри него не форматирование (и \ в адресе не нужен)
  const re = /(^|[\s(\[<"'«„])((?:https?:\/\/|www\.)[^\s<]+)/gi; let out = '', last = 0, m;
  while ((m = re.exec(all))) { const st = m.index + m[1].length; out += escapeMarkup0(all.slice(last, st)) + m[2]; last = st + m[2].length; }
  return out + escapeMarkup0(all.slice(last));
}
function escapeMarkup0(text) {
  let s = String(text == null ? '' : text);
  s = s.replace(/\\(?=[\\*_+~|`[\]>])/g, '\\\\');
  s = s.replace(/([*_+~|])(?=\1)/g, '\\$1');
  s = s.replace(/`/g, '\\`');
  s = s.replace(/\[(?=[^\]\n]*\]\()/g, '\\[');
  s = s.replace(/(^|\n)>/g, '$1\\>');
  return s;
}

/**
 * Дерево → HTML (десктоп). leaf(s) — HTML обычного куска текста (там ссылки и @упоминания), esc — экранирование.
 * Цитата — <blockquote class="mquote">, блок кода — <pre class="mpre">, скрытый — <span class="spoiler">.
 */
export function markupToHtml(text, { leaf, esc }) {
  const inl = (nodes) => nodes.map((n) => {
    switch (n.t) {
      case 'text': return leaf(n.s);
      case 'code': return `<code class="mcode">${esc(n.s)}</code>`;
      case 'b': return `<b>${inl(n.c)}</b>`;
      case 'i': return `<i>${inl(n.c)}</i>`;
      case 'u': return `<u>${inl(n.c)}</u>`;
      case 's': return `<s>${inl(n.c)}</s>`;
      case 'sp': return `<span class="spoiler" title="">${inl(n.c)}</span>`;
      case 'a': return `<a class="lnk" data-url="${esc(n.href)}" title="${esc(n.href)}">${inl(n.c)}</a>`;
      default: return '';
    }
  }).join('');
  return parseMarkup(text).map((b) => {
    if (b.t === 'pre') return `<pre class="mpre">${esc(b.s)}</pre>`;
    if (b.t === 'q') return `<blockquote class="mquote">${inl(b.c)}</blockquote>`;
    return `<span class="mpar">${inl(b.c)}</span>`;
  }).join('');
}

// ── Отрезки текста с признаками → разметка (общая часть для поля ввода и вставки из буфера) ───────────────────
// seg: { s: 'текст', f: { b, i, u, s, sp, code, pre, q, a: href|null } }
const ORDER = ['a', 'b', 'i', 'u', 's', 'sp']; // снаружи → внутрь; code — самый внутренний
function lineMarkup(runs) {
  let out = ''; const stack = []; // [{k, href?}]
  const close = (k) => { if (k.k === 'a') out += '](' + String(k.href).replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/\s/g, '%20') + ')'; else out += MARK_OF[k.k]; };
  const want = (f) => { const w = []; if (f.a) w.push({ k: 'a', href: f.a }); for (const k of ORDER.slice(1)) if (f[k]) w.push({ k }); return w; };
  for (const r of runs) {
    if (!r.s) continue;
    const f = /\S/.test(r.s) ? r.f : { a: r.f.a }; // пробелы без форматирования — без «** **»
    const w = want(f);
    let keep = 0; while (keep < stack.length && keep < w.length && stack[keep].k === w[keep].k && stack[keep].href === w[keep].href) keep++;
    while (stack.length > keep) close(stack.pop());
    for (let x = keep; x < w.length; x++) { out += w[x].k === 'a' ? '[' : MARK_OF[w[x].k]; stack.push(w[x]); }
    const inLink = stack.some((k) => k.k === 'a');
    if (f.code && !r.s.includes('`')) out += '`' + r.s + '`';
    else out += inLink ? r.s.replace(/\]/g, '\\]') : r.s; // набранное руками **так** — тоже форматирование (как в Telegram)
  }
  while (stack.length) close(stack.pop());
  return out;
}
/** Отрезки → текст с разметкой: по строкам; строки цитаты — «> », подряд идущие строки блока кода — ```. */
export function runsToMarkup(segs) {
  const lines = [[]];
  for (const g of segs) {
    const parts = String(g.s).split('\n');
    parts.forEach((p, i) => { if (i) lines.push([]); if (p) lines[lines.length - 1].push({ s: p, f: g.f || {} }); });
  }
  const out = []; let pre = null;
  const isPre = (ln) => ln.length > 0 && ln.every((r) => r.f.pre);
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    if (isPre(ln) || (pre && !ln.length && i + 1 < lines.length && isPre(lines[i + 1]))) { (pre || (pre = [])).push(ln.map((r) => r.s).join('')); continue; }
    if (pre) { out.push('```\n' + pre.join('\n').replace(/```/g, '`​``') + '\n```'); pre = null; }
    const q = ln.length > 0 && ln.every((r) => r.f.q);
    const body = lineMarkup(q ? ln.map((r) => ({ s: r.s, f: { ...r.f, q: false } })) : ln);
    out.push(q ? '> ' + body : body);
  }
  if (pre) out.push('```\n' + pre.join('\n').replace(/```/g, '`​``') + '\n```');
  return out.join('\n');
}

// ── HTML (буфер обмена / поле ввода) → отрезки. Нужен браузер: getComputedStyle. ───────────────────────────────
const BLOCK = new Set(['block', 'list-item', 'table', 'table-row', 'table-caption', 'flex', 'grid', 'flow-root']);
const PARA = new Set(['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'PRE', 'BLOCKQUOTE', 'TABLE', 'HR']);
const SKIP = new Set(['SCRIPT', 'STYLE', 'HEAD', 'TITLE', 'META', 'LINK', 'NOSCRIPT', 'TEMPLATE', 'IFRAME', 'OBJECT', 'SVG', 'CANVAS', 'VIDEO', 'AUDIO', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA']);
const MONO = /mono|courier|consolas|menlo|monaco|lucida console|source code|fira code|jetbrains/i;
/**
 * Отрезки из DOM-узла. mode 'paste' — HTML из буфера (пробелы схлопываются, абзацы — пустой строкой, списки — «• »);
 * mode 'composer' — поле ввода Призрака (текст как есть, концевой <br> не считается). win — window (getComputedStyle).
 */
export function domToRuns(root, { mode = 'paste', win = (typeof window !== 'undefined' ? window : null) } = {}) {
  const segs = []; let lastCh = '\n'; let pendingNl = 0; let started = false; let trail = 0; let glue = false;
  const emit = (s, f) => { segs.push({ s, f }); const nl = /\n*$/.exec(s)[0].length; trail = nl === s.length ? trail + nl : nl; lastCh = s[s.length - 1]; started = true; };
  const push = (s, f) => {
    if (!s) return;
    if (pendingNl && started) { const need = pendingNl - Math.min(trail, pendingNl); if (need > 0) emit('\n'.repeat(need), {}); }
    pendingNl = 0; emit(s, f); if (/\S/.test(s)) glue = false;
  };
  const brk = (n = 1) => { if (glue) return; pendingNl = Math.max(pendingNl, n); }; // glue — сразу после «• » абзац пункта не переносим
  const cs = (el) => { try { return win.getComputedStyle(el); } catch { return null; } };
  const lists = [];
  function walk(node, f, inLi) {
    if (node.nodeType === 3) {
      let s = node.data;
      const st = node.parentElement ? cs(node.parentElement) : null;
      const ws = (st && st.whiteSpace) || (mode === 'composer' ? 'pre-wrap' : 'normal');
      if (!/^pre/.test(ws) && ws !== 'break-spaces') {
        s = s.replace(/[\t\n\r\f ]+/g, ' ');
        if (lastCh === '\n' || lastCh === ' ' || pendingNl) s = s.replace(/^ /, '');
      }
      push(s, f); return;
    }
    if (node.nodeType !== 1) return;
    const el = node; const tag = el.tagName;
    if (SKIP.has(tag)) return;
    if (tag === 'BR') {
      if (mode === 'composer' && (el.classList.contains('pz-tail') || !nextContent(el))) return;
      push('\n', {}); return;
    }
    if (tag === 'IMG') { const alt = el.getAttribute('alt') || ''; if (alt && alt.length <= 8) push(alt, f); return; }
    const st = cs(el);
    if (st && (st.display === 'none' || st.visibility === 'hidden') && mode === 'paste') return;
    const g = { ...f };
    if (st) {
      const fw = String(st.fontWeight || ''); const w = Number(fw) || (fw === 'bold' || fw === 'bolder' ? 700 : 400);
      g.b = w >= 600;
      g.i = /italic|oblique/.test(st.fontStyle || '');
      const deco = String(st.textDecorationLine || st.textDecoration || '');
      if (/underline/.test(deco) && tag !== 'A') g.u = true;
      if (/line-through/.test(deco)) g.s = true;
      if (MONO.test(st.fontFamily || '')) g.code = true;
    } else {
      if (/^(B|STRONG|H[1-6])$/.test(tag)) g.b = true;
      if (/^(I|EM)$/.test(tag)) g.i = true;
      if (tag === 'U' || tag === 'INS') g.u = true;
      if (/^(S|STRIKE|DEL)$/.test(tag)) g.s = true;
      if (/^(CODE|KBD|SAMP|TT|PRE)$/.test(tag)) g.code = true;
    }
    if (el.classList && (el.classList.contains('pz-sp') || el.classList.contains('spoiler') || el.classList.contains('tg-spoiler'))) g.sp = true;
    if (tag === 'TG-SPOILER') g.sp = true;
    if (tag === 'A') { const h = el.getAttribute('href') || ''; if (/^(https?:\/\/|mailto:)/i.test(h)) g.a = h; }
    if (tag === 'BLOCKQUOTE' || (el.classList && (el.classList.contains('pz-q') || el.classList.contains('mquote')))) g.q = true;
    const isPreBlock = tag === 'PRE' || (el.classList && (el.classList.contains('pz-pre') || el.classList.contains('mpre')));
    if (isPreBlock) { g.pre = true; g.code = true; }
    const disp = st ? st.display : (PARA.has(tag) || /^(DIV|LI|TR|SECTION|ARTICLE|HEADER|FOOTER)$/.test(tag) ? 'block' : 'inline');
    const block = BLOCK.has(disp) && el !== root;
    const para = mode === 'paste' && PARA.has(tag) && !inLi;
    if (block) brk(para ? 2 : 1);
    if (tag === 'UL' || tag === 'OL') lists.push({ ol: tag === 'OL', n: Number(el.getAttribute('start')) || 1 });
    if (tag === 'LI' && mode === 'paste') {
      const l = lists[lists.length - 1]; const pre = '  '.repeat(Math.max(0, lists.length - 1)) + (l && l.ol ? (l.n++) + '. ' : '• ');
      push(pre, {}); glue = true;
    }
    if (tag === 'TD' || tag === 'TH') { if (el.previousElementSibling) push('\t', {}); }
    if (tag === 'HR') { push('———', {}); }
    for (const ch of el.childNodes) walk(ch, g, inLi || tag === 'LI');
    if (tag === 'UL' || tag === 'OL') lists.pop();
    if (block) brk(para ? 2 : 1);
  }
  function nextContent(el) { let n = el; while (n && n !== root) { if (n.nextSibling) { n = n.nextSibling; if (n.nodeType === 1 || (n.nodeType === 3 && n.data)) return true; continue; } n = n.parentNode; } return false; }
  walk(root, {}, false);
  return segs;
}
/** HTML-узел → текст с разметкой (вставка из буфера, поле ввода). */
export function htmlToMarkup(root, opts = {}) {
  const md = runsToMarkup(domToRuns(root, opts));
  return md.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+|\s+$/g, '');
}
