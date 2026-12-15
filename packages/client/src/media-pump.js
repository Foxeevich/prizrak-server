// media-pump.js — адаптивно-параллельная перекачка частей (волна 2, 26.09.2026).
//
// Загрузка и скачивание больших файлов идут ЧАСТЯМИ по нескольким соединениям сразу, и число соединений
// подстраивается под канал, а не задано заранее: начинаем с одного; пока части завершаются быстро (< fastMs) —
// добавляем ещё, до maxConc; часть тянулась дольше slowMs — убираем одно (не чаще раза в slowMs). Так на
// оптике файл идёт в 6 потоков, на плохом мобильном — в один, и никто не угадывает заранее.
// Часть, упавшая по сети, повторяется (до retries раз с паузой); отмена — через isCancelled().
// Чистая логика без fetch: worker(task) делает сам вызов. Покрыто test/media-pump.mjs.

export const PART_SIZES = [[8 * 1024 * 1024, 256 * 1024], [64 * 1024 * 1024, 512 * 1024], [512 * 1024 * 1024, 1024 * 1024], [Infinity, 2 * 1024 * 1024]];
/** Размер части по размеру файла: 256 КиБ до 8 МиБ, 512 КиБ до 64 МиБ, 1 МиБ до 512 МиБ, дальше 2 МиБ. */
export function partSizeFor(total) { for (const [lim, sz] of PART_SIZES) if (total < lim) return sz; return 2 * 1024 * 1024; }
/** Нарезка [0,total) на части: [{index, off, len}]. */
export function splitParts(total, part = partSizeFor(total)) {
  const out = []; for (let off = 0, i = 0; off < total; off += part, i++) out.push({ index: i, off, len: Math.min(part, total - off) });
  return out;
}

export async function runPump(tasks, worker, { maxConc = 6, fastMs = 1000, slowMs = 8000, retries = 3, isCancelled = null, onDone = null, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const queue = tasks.slice(); let conc = 1, inFlight = 0, done = 0, lastShrink = 0, failed = null;
  const recent = []; // длительности последних завершений
  const stat = { maxConcUsed: 1, retried: 0 };
  await new Promise((resolve, reject) => {
    const kick = () => {
      if (failed) { if (!inFlight) reject(failed); return; }
      if (!queue.length && !inFlight) { resolve(); return; }
      while (queue.length && inFlight < conc) {
        if (isCancelled && isCancelled()) { failed = Object.assign(new Error('Отменено'), { cancelled: true }); queue.length = 0; if (!inFlight) reject(failed); return; }
        const t = queue.shift(); inFlight++;
        (async () => {
          let attempt = 0; const t0 = now();
          for (;;) {
            try { await worker(t, attempt); break; }
            catch (e) {
              if (e && e.cancelled) throw e;
              if (e && e.fatal) throw e;
              if (++attempt > retries) throw e;
              stat.retried++; await sleep(Math.min(8000, 500 * 2 ** (attempt - 1)));
              if (isCancelled && isCancelled()) throw Object.assign(new Error('Отменено'), { cancelled: true });
            }
          }
          const dt = now() - t0;
          recent.push(dt); if (recent.length > 4) recent.shift();
          // рост: последние завершения быстрые (и их не меньше текущего числа соединений) → +1
          if (conc < maxConc && recent.length >= Math.min(conc, 4) && recent.every((x) => x < fastMs)) { conc++; stat.maxConcUsed = Math.max(stat.maxConcUsed, conc); recent.length = 0; }
          // сжатие: медленная часть → -1, не чаще раза в slowMs
          else if (dt > slowMs && conc > 1 && now() - lastShrink > slowMs) { conc--; lastShrink = now(); recent.length = 0; }
        })().then(() => { inFlight--; done++; if (onDone) { try { onDone(done, tasks.length, t); } catch {} } kick(); },
          (e) => { inFlight--; if (!failed) failed = e; queue.length = 0; kick(); });
      }
    };
    kick();
  });
  return stat;
}
