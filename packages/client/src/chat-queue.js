// chat-queue.js — один сериализатор запросов на чат + надгробия «удалено, но ещё не загружено» (волна 1).
//
// Откуда взялось: у Telegram Desktop все запросы истории/удаления/чтения одного чата идут через одну
// очередь; загрузка, начатая ПОКА идёт удаление, отменяется и ставится после него, а id, удалённые до
// того, как мы их загрузили, помнятся с временем — чтобы поздно пришедшая страница истории их не
// воскресила. Именно этот класс багов («удалил — а старое подтянулось») мы чинили метками очистки в
// 2.1.133; здесь — общая защита для любого чата и любого удаления.
//
// Использование (хост — десктоп или телефон):
//   const q = new ChatQueue();
//   await q.run(chatId, 'delete', () => client.deleteMessage(...));   // удаление — с приоритетом
//   await q.run(chatId, 'history', () => client.getHistoryBefore(...)); // загрузка ждёт удаление
//   q.tombstone(chatId, msgId);   // «этого сообщения больше нет» — даже если мы его ещё не видели
//   rows.filter(r => !q.isTombstoned(chatId, r.id))
//
// 'history' во время активного 'delete' по тому же чату не стартует, пока удаление не завершится;
// если 'delete' пришёл, пока 'history' уже в полёте — результат этой загрузки помечается устаревшим
// (run() вернёт {stale:true} вместо данных), и хост обязан повторить запрос.

const TOMB_TTL_MS = 30 * 24 * 3600 * 1000; // надгробие живёт месяц: дольше страницы истории не «опаздывают»
const TOMB_MAX = 5000;                     // на чат — не разрастаемся

export class ChatQueue {
  constructor({ now = () => Date.now() } = {}) {
    this._now = now;
    this._chains = new Map();    // chatId → промис хвоста очереди
    this._deleting = new Map();  // chatId → сколько удалений сейчас в полёте
    this._gen = new Map();       // chatId → поколение (растёт на каждом удалении)
    this._tombs = new Map();     // chatId → Map(msgId → at)
  }
  /** Выполнить task() в очереди чата. kind: 'delete' | 'history' | 'read' | другое. */
  run(chatId, kind, task) {
    const id = String(chatId || '');
    const prev = this._chains.get(id) || Promise.resolve();
    const isDel = kind === 'delete';
    // поколение растёт в момент ЗАПРОСА удаления (не завершения): загрузка, которая уже в полёте,
    // узнает об этом по окончании и вернёт stale — хост повторит её уже после удаления.
    if (isDel) { this._deleting.set(id, (this._deleting.get(id) || 0) + 1); this._gen.set(id, (this._gen.get(id) || 0) + 1); }
    const gen = () => this._gen.get(id) || 0;
    const next = prev.catch(() => {}).then(async () => {
      if (isDel) {
        try { return await task(); }
        finally { this._deleting.set(id, Math.max(0, (this._deleting.get(id) || 1) - 1)); }
      }
      // не-удаление: удаление, поставленное раньше, уже выполнилось (цепочка последовательная).
      const g = gen();
      const res = await task();
      if (kind === 'history' && gen() !== g) return { stale: true }; // пока грузили — попросили удалить
      return res;
    });
    this._chains.set(id, next);
    return next;
  }
  /** Идёт ли сейчас удаление по чату (хост может отложить показ страницы). */
  deleting(chatId) { return (this._deleting.get(String(chatId || '')) || 0) > 0; }
  /** Надгробие: сообщение удалено (даже если мы его никогда не загружали). */
  tombstone(chatId, msgId, at = null) {
    if (!msgId) return;
    const id = String(chatId || '');
    let m = this._tombs.get(id); if (!m) { m = new Map(); this._tombs.set(id, m); }
    m.set(String(msgId), at || this._now());
    if (m.size > TOMB_MAX) { const it = m.keys(); for (let i = 0; i < m.size - TOMB_MAX; i++) m.delete(it.next().value); }
  }
  isTombstoned(chatId, msgId) {
    const m = this._tombs.get(String(chatId || '')); if (!m || !msgId) return false;
    const at = m.get(String(msgId)); if (at == null) return false;
    if (this._now() - at > TOMB_TTL_MS) { m.delete(String(msgId)); return false; }
    return true;
  }
  /** Отфильтровать страницу истории от надгробий. */
  filterPage(chatId, rows, idOf = (r) => r && (r.msgId || r.id)) { return (rows || []).filter((r) => !this.isTombstoned(chatId, idOf(r))); }
  /** Сериализация надгробий (в состояние приложения) и обратно. */
  toJSON() { const o = {}; for (const [c, m] of this._tombs) { const arr = []; for (const [k, at] of m) if (this._now() - at <= TOMB_TTL_MS) arr.push([k, at]); if (arr.length) o[c] = arr; } return o; }
  static fromJSON(o, opts) { const q = new ChatQueue(opts); if (o && typeof o === 'object') for (const c of Object.keys(o)) for (const [k, at] of (o[c] || [])) q.tombstone(c, k, at); return q; }
}
