// history-window.js — окно ленты «вокруг якоря» и разреженная карта загруженного (волна 1, 26.09.2026).
//
// Идея (по образцу второй ленты Telegram Desktop, механизм, не код): лента рисует не «последние N», а
// окно вокруг ЯКОРЯ — сообщения, которое сейчас видно. Размер окна считается от экрана: ~4 экрана вверх и
// вниз; когда до края окна остаётся меньше 2 экранов — окно перецентровывается на новый якорь. Прыжок к
// сообщению (закреп, цитата, поиск, «в начало») — это просто новый якорь; если сообщения нет локально,
// хост грузит одну страницу вокруг него, а не всю историю.
//
// Второй кирпич — карта того, какие участки серверной ленты (seq) у нас уже есть без дыр. Срезы
// {from, till} сливаются при пересечении/касании; «от начала» и «до конца» — флаги. По ней хост
// понимает, надо ли идти на сервер за старым/новым и с какого seq.
//
// Третий — якорь скролла «элемент + смещение»: позиция запоминается не в пикселях, а как id элемента
// и сдвиг внутри него, поэтому вставка старых страниц сверху не двигает то, что видит человек.
//
// Всё — чистые функции без DOM/RN: одинаково для десктопа и телефона, покрыто test/history-window.mjs.

export const WINDOW_SCREENS = 4;        // экранов вверх и вниз от якоря держим в окне
export const RECENTER_SCREENS = 2;      // осталось меньше — перецентровка
export const MIN_ROWS = 60;             // окно не уже этого (чтобы на пустых экранах не дёргаться)
export const MAX_ROWS = 4000;           // и не шире (память/DOM)

/** Сколько строк помещается в один экран при данной средней высоте строки. */
export function rowsPerScreen(viewportPx, avgRowPx) {
  const v = Math.max(1, Number(viewportPx) || 0), a = Math.max(8, Number(avgRowPx) || 0);
  return Math.max(4, Math.ceil(v / a));
}

/**
 * Окно по индексам отсортированного локального массива сообщений.
 * total — сколько сообщений в массиве, anchor — индекс якоря (обычно первое/последнее видимое).
 * Возвращает {start, end} — полуинтервал [start, end) индексов, которые надо отдать в отрисовку.
 */
export function windowAround(total, anchor, rows, { screens = WINDOW_SCREENS } = {}) {
  const n = Math.max(0, Number(total) || 0);
  if (!n) return { start: 0, end: 0 };
  const half = Math.min(MAX_ROWS, Math.max(MIN_ROWS, Math.ceil(rows * screens)));
  const a = Math.min(n - 1, Math.max(0, Number(anchor) || 0));
  let start = Math.max(0, a - half), end = Math.min(n, a + half + 1);
  // окно у края — добираем с другой стороны, чтобы размер не «худел» у начала/конца
  const want = Math.min(n, 2 * half + 1);
  if (end - start < want) { if (start === 0) end = Math.min(n, start + want); else start = Math.max(0, end - want); }
  return { start, end };
}

/**
 * Надо ли перецентровать окно: видимая область {first, last} (индексы) подошла к краю окна ближе,
 * чем RECENTER_SCREENS экранов. Возвращает новый якорь (индекс середины видимого) или -1.
 */
export function recenterAnchor(win, visible, rows, total, { screens = RECENTER_SCREENS } = {}) {
  if (!win || !visible || total <= 0) return -1;
  const guard = Math.max(4, Math.ceil(rows * screens));
  const first = Math.max(0, Number(visible.first) || 0), last = Math.max(first, Number(visible.last) || first);
  const nearTop = first - win.start < guard && win.start > 0;
  const nearBottom = win.end - 1 - last < guard && win.end < total;
  if (!nearTop && !nearBottom) return -1;
  return Math.min(total - 1, Math.max(0, Math.floor((first + last) / 2)));
}

/** Строки, которые вошли/вышли при смене окна — чтобы хост убрал DOM/вью только у выбывших. */
export function diffWindow(prev, next) {
  const p = prev || { start: 0, end: 0 }, n = next || { start: 0, end: 0 };
  const removed = [], added = [];
  for (let i = p.start; i < p.end; i++) if (i < n.start || i >= n.end) removed.push(i);
  for (let i = n.start; i < n.end; i++) if (i < p.start || i >= p.end) added.push(i);
  return { removed, added };
}

// ── Якорь скролла «элемент + смещение» ─────────────────────────────────────────────────────
/**
 * Запомнить, что видит человек: id первого (для обычной ленты) или последнего (для инвертированной)
 * видимого элемента и его сдвиг относительно верха вьюпорта. items — массив с полем id (или функция idOf).
 */
export function captureAnchor(items, visibleIndex, offsetPx, idOf = (m) => m && m.id) {
  const i = Math.max(0, Math.min((items || []).length - 1, Number(visibleIndex) || 0));
  const m = items && items[i]; if (!m) return null;
  return { id: idOf(m), offset: Number(offsetPx) || 0, index: i };
}
/**
 * После вставок/удалений/перерисовки найти, куда вернуть скролл: индекс того же элемента (по id) — или,
 * если его удалили, ближайшего по прежнему индексу. Возвращает {index, offset} либо null (пусто).
 */
export function restoreAnchor(items, anchor, idOf = (m) => m && m.id) {
  if (!items || !items.length) return null;
  if (!anchor) return { index: items.length - 1, offset: 0 };
  let idx = -1;
  for (let i = 0; i < items.length; i++) if (idOf(items[i]) === anchor.id) { idx = i; break; }
  if (idx < 0) idx = Math.min(items.length - 1, Math.max(0, anchor.index || 0));
  return { index: idx, offset: anchor.offset || 0 };
}

// ── Карта загруженных участков серверной ленты (seq) ───────────────────────────────────────
/**
 * Срезы [from, till] по seq, между которыми у нас нет дыр. Слияние при пересечении или касании.
 * atStart — дошли до самого начала (старее ничего нет); atEnd — хвост живой (новее ничего не пропущено).
 */
export class LoadedRanges {
  constructor(o = null) {
    this.slices = []; this.atStart = false; this.atEnd = false;
    if (o && Array.isArray(o.slices)) for (const s of o.slices) this.add(s.from, s.till);
    if (o) { this.atStart = !!o.atStart; this.atEnd = !!o.atEnd; }
  }
  toJSON() { return { slices: this.slices.map((s) => ({ from: s.from, till: s.till })), atStart: this.atStart, atEnd: this.atEnd }; }
  /** Добавить участок [from, till] (порядок аргументов любой). Возвращает this. */
  add(from, till) {
    let a = Math.min(Number(from), Number(till)), b = Math.max(Number(from), Number(till));
    if (!Number.isFinite(a) || !Number.isFinite(b)) return this;
    const out = [];
    for (const s of this.slices) {
      if (s.till + 1 < a || s.from - 1 > b) { out.push(s); continue; } // не пересекается и не касается
      a = Math.min(a, s.from); b = Math.max(b, s.till);              // сливаем
    }
    out.push({ from: a, till: b });
    out.sort((x, y) => x.from - y.from);
    this.slices = out;
    return this;
  }
  /** Есть ли seq в загруженном. */
  has(seq) { const q = Number(seq); return this.slices.some((s) => q >= s.from && q <= s.till); }
  /** Срез, содержащий seq, либо null. */
  sliceOf(seq) { const q = Number(seq); return this.slices.find((s) => q >= s.from && q <= s.till) || null; }
  /** Покрыт ли весь участок [from, till] без дыр. */
  covers(from, till) { const a = Math.min(from, till), b = Math.max(from, till); const s = this.sliceOf(a); return !!s && s.till >= b; }
  /**
   * Что грузить, чтобы продлить участок вокруг seq вверх (старее): {before: seq} — с какого seq просить
   * `history?before=` (исключительно), либо null, если старее ничего нет (atStart и срез начинается с начала).
   */
  olderRequest(seq) {
    const s = this.sliceOf(seq);
    if (!s) return { before: Number(seq) };
    if (this.atStart && s === this.slices[0]) return null;
    return { before: s.from };
  }
  /** Аналогично вниз (новее): {after: seq} либо null, если хвост живой. */
  newerRequest(seq) {
    const s = this.sliceOf(seq);
    if (!s) return { after: Number(seq) };
    if (this.atEnd && s === this.slices[this.slices.length - 1]) return null;
    return { after: s.till };
  }
  /** Дыра между двумя срезами, в которую попадает seq (для прыжка): {from, till} либо null. */
  gapAround(seq) {
    const q = Number(seq); if (this.has(q)) return null;
    let lo = -Infinity, hi = Infinity;
    for (const s of this.slices) { if (s.till < q) lo = Math.max(lo, s.till); if (s.from > q) hi = Math.min(hi, s.from); }
    return { from: lo === -Infinity ? null : lo + 1, till: hi === Infinity ? null : hi - 1 };
  }
  /** Ответ сервера на страницу: seqs — что пришло, req — что просили ({before}|{after}|{around, before, after}), limit — сколько просили. */
  applyPage(seqs, req, limit) {
    const list = (seqs || []).map(Number).filter(Number.isFinite).sort((x, y) => x - y);
    const full = list.length >= limit;
    if (req && req.around != null) {
      if (list.length) this.add(list[0], list[list.length - 1]); else this.add(Number(req.around), Number(req.around));
      if (req.before != null && list.filter((s) => s < Number(req.around)).length < Number(req.before)) this.atStart = true;
      if (req.after != null && list.filter((s) => s > Number(req.around)).length < Number(req.after)) this.atEnd = true;
    } else if (req && req.before != null) {
      // просили старее req.before: покрыто [min(list) .. req.before-1]; страница неполная → начало истории
      const top = list.length ? list[0] : Number(req.before);
      this.add(top, Number(req.before) - 1 < top ? top : Number(req.before) - 1);
      if (!full) this.atStart = true;
    } else if (req && req.after != null) {
      const bottom = list.length ? list[list.length - 1] : Number(req.after);
      this.add(Number(req.after) + 1 > bottom ? bottom : Number(req.after) + 1, bottom);
      if (!full) this.atEnd = true;
    }
    return this;
  }
}

/** Средняя высота строки по измеренным (для расчёта окна); учитывает только положительные. */
export function averageRowHeight(heights, fallback = 64) {
  let s = 0, n = 0; for (const h of heights || []) { const v = Number(h); if (v > 0) { s += v; n++; } }
  return n ? s / n : fallback;
}
