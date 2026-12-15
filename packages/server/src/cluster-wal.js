// wal.js — реплицируемый журнал потока Призрак-кластера (Ф1-ядро «data plane»).
//
// Поток (конверты ЛС, посты каналов, очереди) реплицируется НЕ через межконтинентальный кворум, а
// идемпотентным gossip'ом: каждая мутация — запись журнала с глобально-уникальным lid. Применение повторной
// записи — no-op (дедуп по lid и по msgId). Порядковый номер юзера (seq) монотонно выдаёт ТОЛЬКО нода-владелец
// (ownerOf), остальные ноды лишь применяют и держат max. Это даёт сходимость всех копий без консенсуса на
// каждое сообщение.
import { createHash } from 'node:crypto';

// HRW («rendezvous»): владелец юзера — нода с максимальным хэшом (node||user). Детерминированно у всех нод,
// переносимо при смене состава (падает одна — её юзеры переезжают к следующей по хэшу). Как в Ghost Drive.
export function ownerOf(user, nodeIds) {
  let best = null, bestH = '';
  for (const n of nodeIds) {
    const h = createHash('sha256').update(n + '\u0000' + user).digest('hex');
    if (h > bestH) { bestH = h; best = n; }
  }
  return best;
}

export class Wal {
  constructor(nodeId) {
    this.nodeId = nodeId;
    this.entries = new Map();     // lid → entry (полный журнал, у всех сойдётся к одинаковому)
    this.msgIds = new Set();      // применённые msgId (дедуп самих сообщений)
    this.userSeq = new Map();     // user → max применённый seq
    this._ctr = 0;                // локальный счётчик для lid
  }

  // appendAuthoritative — вызывается ТОЛЬКО на ноде-владельце юзера: выдаёт seq и создаёт запись.
  appendAuthoritative({ user, kind, msgId, data, ts }) {
    const seq = (this.userSeq.get(user) || 0) + 1;
    const lid = this.nodeId + ':' + (++this._ctr);
    const entry = { lid, origin: this.nodeId, user, kind, seq, msgId: msgId || null, data, ts: ts || Date.now() };
    this.apply(entry);
    return entry;
  }

  // apply — идемпотентное применение любой записи (своей или пришедшей gossip'ом). true = применена впервые.
  apply(entry) {
    if (!entry || !entry.lid) return false;
    if (this.entries.has(entry.lid)) return false;          // дедуп по журналу
    if (entry.msgId && this.msgIds.has(entry.msgId)) {       // дедуп по сообщению (на всякий — разные lid, один msgId)
      this.entries.set(entry.lid, entry);                   // запись в журнал всё равно кладём (для сходимости журналов)
      return false;
    }
    this.entries.set(entry.lid, entry);
    if (entry.msgId) this.msgIds.add(entry.msgId);
    if (entry.user) {
      const cur = this.userSeq.get(entry.user) || 0;
      if (entry.seq > cur) this.userSeq.set(entry.user, entry.seq);
    }
    return true;
  }

  has(lid) { return this.entries.has(lid); }
  digest() { return [...this.entries.keys()]; }                        // набор lid для анти-энтропии
  missing(theirLids) { const set = new Set(theirLids); return [...this.entries.values()].filter(e => !set.has(e.lid)); }

  // Для проверок/материализации: журнал юзера по seq.
  userLog(user) { return [...this.entries.values()].filter(e => e.user === user).sort((a, b) => a.seq - b.seq); }
  // Снимок для сравнения сходимости (канонический).
  snapshot() { return [...this.entries.keys()].sort().join('|'); }
}
