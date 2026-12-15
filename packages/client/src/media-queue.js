// media-queue.js — очередь скачивания превью и медиа: «запрошенное позже — первым» и ярусы (волна 2, 26.09.2026).
//
// Проблема: пролистал чат быстро — и ждёшь картинки, которые уже проехал, пока не дойдёт очередь до тех, что
// на экране. Здесь новый запрос ставится ПЕРЕД старыми того же яруса, а раз в demoteMs всё ожидающее в
// фоновом ярусе (0) понижается до −1: что запрошено позже, выигрывает. Активный плеер/просмотрщик — ярус 2:
// пока у него есть работа, фон не трогаем. Число одновременных загрузок — concurrency (по умолчанию 3).
// Один и тот же ключ дважды не грузится: второй вызов получает тот же промис.

export class MediaQueue {
  constructor({ concurrency = 3, demoteMs = 200, now = () => Date.now() } = {}) {
    this.concurrency = concurrency; this.demoteMs = demoteMs; this.now = now;
    this.pending = []; // {key, prio, fn, resolve, reject, at}
    this.active = new Map(); // key → promise
    this.waiters = new Map(); // key → promise (ожидающий)
    this._lastDemote = now();
  }
  /** Поставить загрузку: fn() → промис результата. prio: 2 — плеер/просмотрщик, 1 — видимое, 0 — фон. */
  enqueue(key, prio, fn) {
    if (this.active.has(key)) return this.active.get(key);
    if (this.waiters.has(key)) { const w = this.pending.find((x) => x.key === key); if (w && prio > w.prio) { w.prio = prio; w.at = this.now(); } return this.waiters.get(key); }
    let resolve, reject; const p = new Promise((res, rej) => { resolve = res; reject = rej; });
    this.waiters.set(key, p);
    this._demote();
    // новый — ПЕРЕД старыми того же яруса
    const idx = this.pending.findIndex((x) => x.prio <= prio);
    const item = { key, prio, fn, resolve, reject, at: this.now() };
    if (idx < 0) this.pending.push(item); else this.pending.splice(idx, 0, item);
    this._pump();
    return p;
  }
  /** Снять ожидающую загрузку (уже идущую — не трогаем). */
  cancel(key) {
    const i = this.pending.findIndex((x) => x.key === key); if (i < 0) return false;
    const [it] = this.pending.splice(i, 1); this.waiters.delete(key); it.reject(Object.assign(new Error('Отменено'), { cancelled: true })); return true;
  }
  /** Поднять ярус ожидающего (например, картинка попала на экран). */
  bump(key, prio) { const w = this.pending.find((x) => x.key === key); if (!w || w.prio >= prio) return false; this.pending.splice(this.pending.indexOf(w), 1); w.prio = prio; const idx = this.pending.findIndex((x) => x.prio <= prio); if (idx < 0) this.pending.push(w); else this.pending.splice(idx, 0, w); return true; }
  get size() { return this.pending.length + this.active.size; }
  _demote() {
    const t = this.now(); if (t - this._lastDemote < this.demoteMs) return; this._lastDemote = t;
    for (const x of this.pending) if (x.prio === 0) x.prio = -1;
  }
  _pump() {
    while (this.active.size < this.concurrency && this.pending.length) {
      // пока у верхнего яруса есть работа — только он
      const top = this.pending.reduce((m, x) => Math.max(m, x.prio), -Infinity);
      const i = this.pending.findIndex((x) => x.prio === top); const it = this.pending.splice(i, 1)[0];
      this.waiters.delete(it.key);
      const run = (async () => { try { return await it.fn(); } finally { this.active.delete(it.key); queueMicrotask(() => this._pump()); } })();
      this.active.set(it.key, run);
      run.then(it.resolve, it.reject);
    }
  }
}
