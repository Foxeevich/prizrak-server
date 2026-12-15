// store.js — хранилище homeserver'а на SQLite (WAL). Тот же публичный API, что и прежняя
// файловая версия, но данные лежат в НАСТОЯЩИХ таблицах с индексами: нет переписывания всего
// файла на каждое сообщение и нет держания всей истории в оперативке. Масштабируется на миллионы
// строк на одной машине. Хранит: prekey-bundle, устройства, аккаунты, токены, кошельки 👻,
// комнаты, ЗАШИФРОВАННУЮ историю (E2E-конверты), каналы/реакции, очереди доставки. Открытого
// текста переписки нет. Медиа-блобы по-прежнему у StorageManager (файлы на диске).
//
// Движок — встроенный node:sqlite (Node 22+/24+), без нативных зависимостей и без флагов на
// проде (в 22.x печатает один ExperimentalWarning — глушим его точечно ниже).
// Автоперенос: если рядом есть старый <path>.json, при первом старте он импортируется в базу.
import { existsSync, readFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash } from 'node:crypto';

// Точечно гасим единственный шумный ворнинг node:sqlite (не трогаем прочие предупреждения).
(() => {
  const orig = process.emitWarning.bind(process);
  process.emitWarning = (w, ...a) => {
    try { const s = typeof w === 'string' ? w : (w && w.message) || ''; if (s.includes('SQLite is an experimental')) return; } catch {}
    return orig(w, ...a);
  };
})();
let DatabaseSync;
try { ({ DatabaseSync } = await import('node:sqlite')); }
catch (e) {
  const v = process.versions.node;
  throw new Error(`Хранилищу нужен встроенный node:sqlite (Node ≥ 22.5, лучше 22 LTS или 24). У вас Node ${v}. Обновите Node на сервере. (${e.message})`);
}

const j = (v) => JSON.stringify(v);
const p = (s, d = null) => { if (s == null) return d; try { return JSON.parse(s); } catch { return d; } };
const num = (v) => (typeof v === 'bigint' ? Number(v) : (v == null ? 0 : Number(v)));

// Путь к БД: <storePath без .json>.sqlite. path=null → in-memory (тесты).
function dbPathFor(path) {
  if (!path) return ':memory:';
  return path.endsWith('.json') ? path.replace(/\.json$/, '.sqlite') : (/\.(sqlite|db)$/.test(path) ? path : path + '.sqlite');
}

const tokHash = (t) => 'h:' + createHash('sha256').update(String(t)).digest('hex');

export class Store {
  constructor(path) {
    this.path = path;                       // историческое имя (json) — для миграции и совместимости
    this.dbPath = dbPathFor(path);
    if (path) mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=OFF; PRAGMA busy_timeout=5000; PRAGMA secure_delete=ON;'); // secure_delete: удалённые строки затираются нулями (аудит 2026-09-19, 3.6)
    this._schema();
    this._stmts = new Map();
    this.outbox = p(this._meta('outbox'), []) || [];   // очередь федерации — небольшая, держим в памяти
    // Глобальный монотонный курсор seq (общий для истории и постов каналов).
    this.seq = Math.max(
      num(this._p('SELECT COALESCE(MAX(seq),0) s FROM history').get().s),
      num(this._p('SELECT COALESCE(MAX(seq),0) s FROM channel_posts').get().s),
      num(p(this._meta('seq'), 0)) || 0,
    );
    try { this.seq = Math.max(this.seq, num(this._p('SELECT COALESCE(MAX(useq),0) s FROM archive').get().s)); } catch {} // 2.1.82: архив делит тот же счётчик
    this._migrateLegacy();
    // 2.1.54 (Fox 21.09: «отозванное устройство переподключается без пароля»): токен входа привязан к устройству.
    try { this.db.exec('ALTER TABLE tokens ADD COLUMN deviceId TEXT'); } catch {}
    try { this.db.exec('ALTER TABLE devices ADD COLUMN info TEXT'); } catch {} // 2.1.55: модель/имя машины — видно только владельцу
    this._migrateRseq();
    this._migrateComments();
  }
  // 2.1.82 (Fox 03.10: «потеря сообщений недопустима»): у поста журнала комнаты — номер ВНУТРИ комнаты по порядку (rseq 1, 2, 3…).
  // Клиент видит любую дыру сразу. Удалённый пост остаётся строкой-заглушкой (del) — номер не пропадает.
  // 2.1.83 (Fox 03.10: «комментарии к постам, как в телеге»): обсуждение поста канала / группы на общем ключе — отдельная
  // лента на пост (thread = msgId поста). Содержимое зашифровано ключом комнаты, как пост; сервер хранит только шифр.
  _migrateComments() {
    try {
      this.db.exec(`CREATE TABLE IF NOT EXISTS comments(id INTEGER PRIMARY KEY AUTOINCREMENT, roomId TEXT, thread TEXT, msgId TEXT, at INTEGER, sender TEXT, data TEXT, del INTEGER DEFAULT 0, editedAt INTEGER DEFAULT 0);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_cm_msg ON comments(roomId, msgId);
        CREATE INDEX IF NOT EXISTS idx_cm_thr ON comments(roomId, thread, id);`);
    } catch {}
  }
  _cRow(r) { if (!r) return null; const del = !!num(r.del); return { id: num(r.id), thread: r.thread, msgId: r.msgId, at: num(r.at), from: r.sender, del, editedAt: num(r.editedAt) || 0, post: del ? null : p(r.data) }; }
  commentAdd(roomId, thread, post) { const at = Date.now(); const r = this._p('INSERT INTO comments(roomId,thread,msgId,at,sender,data,del) VALUES(?,?,?,?,?,?,0)').run(roomId, String(thread), String(post.msgId), at, String(post.from || ''), j({ ...post, at })); return { id: num(r.lastInsertRowid), at }; }
  commentGet(roomId, msgId) { return this._cRow(this._p('SELECT * FROM comments WHERE roomId=? AND msgId=?').get(roomId, String(msgId))); }
  /** Страница комментариев поста: after (id) — вперёд, before (id; 0 — самые новые) — назад. → по возрастанию id. */
  commentsPage(roomId, thread, { after = null, before = 0, limit = 100 } = {}) {
    const lim = Math.max(1, Math.min(500, Number(limit) || 100));
    const rows = after != null
      ? this._p('SELECT * FROM comments WHERE roomId=? AND thread=? AND id>? ORDER BY id ASC LIMIT ?').all(roomId, String(thread), Number(after) || 0, lim + 1)
      : this._p('SELECT * FROM comments WHERE roomId=? AND thread=? AND id<? ORDER BY id DESC LIMIT ?').all(roomId, String(thread), Number(before) > 0 ? Number(before) : Number.MAX_SAFE_INTEGER, lim + 1);
    const more = rows.length > lim; const list = rows.slice(0, lim).map((r) => this._cRow(r));
    if (after == null) list.reverse();
    return { list, more };
  }
  commentCount(roomId, thread) { return num(this._p('SELECT COUNT(*) c FROM comments WHERE roomId=? AND thread=? AND del=0').get(roomId, String(thread)).c); }
  commentCounts(roomId, threads) { const out = {}; for (const t of (threads || []).slice(0, 500)) { const n = this.commentCount(roomId, t); if (n) out[t] = n; } return out; }
  commentEdit(roomId, msgId, patch) { const cur = this._p('SELECT * FROM comments WHERE roomId=? AND msgId=? AND del=0').get(roomId, String(msgId)); if (!cur) return null; const d = { ...(p(cur.data) || {}), ...patch }; const ed = Number(patch.editedAt) || Date.now(); this._p('UPDATE comments SET data=?, editedAt=? WHERE id=?').run(j(d), ed, cur.id); return this._cRow({ ...cur, data: j(d), editedAt: ed }); }
  commentDelete(roomId, msgId) { const r = this._p("UPDATE comments SET del=1, data='' WHERE roomId=? AND msgId=? AND del=0").run(roomId, String(msgId)); return num(r.changes); }
  commentsDeleteThread(roomId, thread) { const r = this._p("UPDATE comments SET del=1, data='' WHERE roomId=? AND thread=? AND del=0").run(roomId, String(thread)); return num(r.changes); }
  /** Автоудаление комнаты (включённое явно): комментарии старше cutoff. → [{thread, msgId}] */
  commentsPruneOlder(roomId, cutoff) { const rows = this._p('SELECT id, thread, msgId FROM comments WHERE roomId=? AND at<? AND del=0 LIMIT 5000').all(roomId, Number(cutoff) || 0); for (const r of rows) this._p('DELETE FROM comments WHERE id=?').run(r.id); return rows.map((r) => ({ thread: r.thread, msgId: r.msgId })); }
  _migrateRseq() {
    try { this.db.exec('ALTER TABLE channel_posts ADD COLUMN rseq INTEGER'); } catch {}
    try { this.db.exec('CREATE INDEX IF NOT EXISTS idx_cp_r ON channel_posts(roomId, rseq)'); } catch {}
    if (this._meta('rseq:v1')) return;
    this._tx(() => {
      const rooms = this._p('SELECT DISTINCT roomId FROM channel_posts').all().map((r) => r.roomId);
      for (const roomId of rooms) {
        let n = 0;
        for (const r of this._p('SELECT seq, data FROM channel_posts WHERE roomId=? ORDER BY seq ASC').all(roomId)) {
          n++; const d = p(r.data) || {}; d.rseq = n;
          this._p('UPDATE channel_posts SET rseq=?, data=? WHERE seq=?').run(n, j(d), r.seq);
        }
        this._meta('rseq:' + roomId, String(n));
      }
      this._meta('rseq:v1', String(Date.now()));
    });
  }
  /** Следующий номер поста в комнате (счётчик не откатывается, даже если старые посты удалены по сроку). */
  _nextRseq(roomId) {
    const m = num(this._meta('rseq:' + roomId)) || 0;
    const mx = num(this._p('SELECT COALESCE(MAX(rseq),0) r FROM channel_posts WHERE roomId=?').get(roomId).r);
    const n = Math.max(m, mx) + 1; this._meta('rseq:' + roomId, String(n)); return n;
  }
  /** Последний номер поста комнаты (0 — постов не было). */
  channelHead(roomId) { return Math.max(num(this._meta('rseq:' + roomId)) || 0, num(this._p('SELECT COALESCE(MAX(rseq),0) r FROM channel_posts WHERE roomId=?').get(roomId).r)); }
  /** Самый старый сохранённый номер (ниже — удалено по сроку комнаты или не было). floorSeq — «история скрыта для новичка». */
  channelMinR(roomId, floorSeq = 0) { const r = this._p('SELECT MIN(rseq) r FROM channel_posts WHERE roomId=? AND seq>?').get(roomId, Number(floorSeq) || 0); return r && r.r != null ? num(r.r) : this.channelHead(roomId) + 1; }
  /** Страница журнала по номерам: afterR — вперёд (rseq > afterR), иначе назад (rseq < beforeR, 0 — от самого нового). */
  channelPageR(roomId, { afterR = null, beforeR = 0, floorSeq = 0, limit = 100, sinceAt = 0 } = {}) {
    const lim = Math.max(1, Math.min(5001, Number(limit) || 100)); const fl = Number(floorSeq) || 0;
    const rows = afterR != null
      ? this._p('SELECT data, rseq FROM channel_posts WHERE roomId=? AND rseq>? AND seq>? AND at>=? ORDER BY rseq ASC LIMIT ?').all(roomId, Number(afterR) || 0, fl, Number(sinceAt) || 0, lim)
      : this._p('SELECT data, rseq FROM channel_posts WHERE roomId=? AND rseq<? AND seq>? ORDER BY rseq DESC LIMIT ?').all(roomId, Number(beforeR) > 0 ? Number(beforeR) : Number.MAX_SAFE_INTEGER, fl, lim);
    return rows.map((r) => ({ ...(p(r.data) || {}), rseq: num(r.rseq) }));
  }
  // ── 2.1.82: журнал удалений (кто, что, когда) — «исчезло» больше не загадка. Содержимого нет — только счёт и id. ──
  logDel(kind, { userId = null, target = null, n = 1, detail = null } = {}) {
    try {
      this._p('INSERT INTO del_log(at,userId,kind,target,n,detail) VALUES(?,?,?,?,?,?)').run(Date.now(), userId, String(kind), target, Math.max(0, Number(n) || 0), detail == null ? null : String(detail).slice(0, 2000));
      if (Math.random() < 0.02) this._p('DELETE FROM del_log WHERE id < (SELECT COALESCE(MAX(id),0) - 50000 FROM del_log)').run();
    } catch {}
  }
  delLog(limit = 200, { before = 0 } = {}) { const lim = Math.max(1, Math.min(2000, Number(limit) || 200)); return (before > 0 ? this._p('SELECT * FROM del_log WHERE id<? ORDER BY id DESC LIMIT ?').all(Number(before), lim) : this._p('SELECT * FROM del_log ORDER BY id DESC LIMIT ?').all(lim)).map((r) => ({ id: num(r.id), at: num(r.at), userId: r.userId || null, kind: r.kind, target: r.target || null, n: num(r.n), detail: r.detail || null })); }
  // ── 2.1.82: АРХИВ аккаунта — вся история лички (и старых групп без общего ключа) на сервере. Каждое устройство кладёт
  // копию сообщения, запечатанную ключом аккаунта (сервер не читает); chat — HMAC id чата (сервер не знает, с кем).
  // Одна строка на (userId, chat, msgId); правка — новая версия (ver больше), удаление — заглушка del=1 (уходит на все устройства). ──
  archivePut(userId, items) {
    let n = 0, bytes = 0;
    this._tx(() => {
      for (const it of items) {
        const cur = this._p('SELECT ver, del FROM archive WHERE userId=? AND chat=? AND msgId=?').get(userId, it.chat, it.msgId);
        if (cur && (num(cur.del) || num(cur.ver) >= num(it.ver))) continue; // удалённое не воскрешаем; старую версию поверх новой не пишем
        const useq = ++this.seq;
        this._p('INSERT INTO archive(userId,chat,msgId,at,ver,del,blob,useq) VALUES(?,?,?,?,?,0,?,?) ON CONFLICT(userId,chat,msgId) DO UPDATE SET at=excluded.at, ver=excluded.ver, del=0, blob=excluded.blob, useq=excluded.useq').run(userId, it.chat, it.msgId, num(it.at), num(it.ver), it.blob, useq);
        n++; bytes += it.blob.length;
      }
    });
    if (n) this._meta('seq', String(this.seq));
    return { n, bytes };
  }
  archiveForget(userId, chat, msgIds = null) {
    let n = 0;
    this._tx(() => {
      if (msgIds && msgIds.length) {
        for (const id of msgIds) {
          const cur = this._p('SELECT del FROM archive WHERE userId=? AND chat=? AND msgId=?').get(userId, chat, String(id));
          if (cur && num(cur.del)) continue;
          const useq = ++this.seq;
          this._p("INSERT INTO archive(userId,chat,msgId,at,ver,del,blob,useq) VALUES(?,?,?,?,?,1,'',?) ON CONFLICT(userId,chat,msgId) DO UPDATE SET del=1, blob='', useq=excluded.useq").run(userId, chat, String(id), Date.now(), Date.now(), useq);
          n++;
        }
      } else {
        for (const r of this._p('SELECT msgId FROM archive WHERE userId=? AND chat=? AND del=0').all(userId, chat)) {
          const useq = ++this.seq; this._p("UPDATE archive SET del=1, blob='', useq=? WHERE userId=? AND chat=? AND msgId=?").run(useq, userId, chat, r.msgId); n++;
        }
      }
    });
    if (n) this._meta('seq', String(this.seq));
    return n;
  }
  archiveChanges(userId, after = 0, limit = 500) { const lim = Math.max(1, Math.min(2000, Number(limit) || 500)); return this._p('SELECT chat,msgId,at,ver,del,blob,useq FROM archive WHERE userId=? AND useq>? ORDER BY useq ASC LIMIT ?').all(userId, Number(after) || 0, lim).map((r) => ({ chat: r.chat, msgId: r.msgId, at: num(r.at), ver: num(r.ver), del: !!num(r.del), blob: r.blob || '', useq: num(r.useq) })); }
  archivePage(userId, chat, before = 0, limit = 100) { const lim = Math.max(1, Math.min(1000, Number(limit) || 100)); const b = Number(before) > 0 ? Number(before) : Number.MAX_SAFE_INTEGER; return this._p('SELECT msgId,at,ver,blob,useq FROM archive WHERE userId=? AND chat=? AND del=0 AND at<? ORDER BY at DESC, msgId DESC LIMIT ?').all(userId, chat, b, lim).map((r) => ({ msgId: r.msgId, at: num(r.at), ver: num(r.ver), blob: r.blob || '', useq: num(r.useq) })); }
  archiveStats(userId) { const r = this._p('SELECT COUNT(*) c, COALESCE(SUM(LENGTH(blob)),0) b, COALESCE(MAX(useq),0) h FROM archive WHERE userId=? AND del=0').get(userId); return { count: num(r.c), bytes: num(r.b), head: num(r.h) }; }
  archiveHead(userId) { const r = this._p('SELECT COALESCE(MAX(useq),0) h FROM archive WHERE userId=?').get(userId); return num(r.h); }

  _p(sql) { let st = this._stmts.get(sql); if (!st) { st = this.db.prepare(sql); this._stmts.set(sql, st); } return st; }
  _tx(fn) { this.db.exec('BEGIN'); try { const r = fn(); this.db.exec('COMMIT'); return r; } catch (e) { try { this.db.exec('ROLLBACK'); } catch {} throw e; } }
  _meta(k, v) {
    if (v === undefined) { const r = this._p('SELECT v FROM meta WHERE k=?').get(k); return r ? r.v : null; }
    this._p('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, v);
  }

  _schema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users(userId TEXT PRIMARY KEY, publicBundle TEXT, keyBackup TEXT, seedBackup TEXT, updatedAt INTEGER);
      CREATE TABLE IF NOT EXISTS tombstones(userId TEXT PRIMARY KEY, at INTEGER, reason TEXT, state TEXT, data TEXT);
      CREATE TABLE IF NOT EXISTS legacy_duties(userId TEXT, owner TEXT, data TEXT, at INTEGER, PRIMARY KEY(userId,owner));
      CREATE TABLE IF NOT EXISTS oauth(kind TEXT, id TEXT, owner TEXT, data TEXT, at INTEGER, PRIMARY KEY(kind,id));
      CREATE TABLE IF NOT EXISTS devices(userId TEXT, deviceId TEXT, bundle TEXT, name TEXT, addedAt INTEGER, updatedAt INTEGER, revoked INTEGER DEFAULT 0, PRIMARY KEY(userId,deviceId));
      CREATE TABLE IF NOT EXISTS accounts(userId TEXT PRIMARY KEY, data TEXT, isAdmin INTEGER DEFAULT 0, createdAt INTEGER, updatedAt INTEGER);
      CREATE TABLE IF NOT EXISTS tokens(token TEXT PRIMARY KEY, userId TEXT, createdAt INTEGER);
      CREATE INDEX IF NOT EXISTS idx_tokens_user ON tokens(userId);
      CREATE TABLE IF NOT EXISTS history(seq INTEGER PRIMARY KEY, userId TEXT, at INTEGER, roomId TEXT, msgId TEXT, toDevice TEXT, envelope TEXT);
      CREATE TABLE IF NOT EXISTS self_settings(userId TEXT PRIMARY KEY, data TEXT, updatedAt INTEGER);
      CREATE INDEX IF NOT EXISTS idx_hist_user ON history(userId, seq);
      CREATE INDEX IF NOT EXISTS idx_hist_msg ON history(msgId);
      CREATE INDEX IF NOT EXISTS idx_hist_room ON history(userId, roomId, seq);
      CREATE TABLE IF NOT EXISTS rooms(id TEXT PRIMARY KEY, data TEXT, updatedAt INTEGER);
      CREATE TABLE IF NOT EXISTS room_members(userId TEXT, roomId TEXT, PRIMARY KEY(userId,roomId));
      CREATE INDEX IF NOT EXISTS idx_rm_room ON room_members(roomId);
      CREATE TABLE IF NOT EXISTS wallets(userId TEXT PRIMARY KEY, balance INTEGER DEFAULT 0, tx TEXT);
      CREATE TABLE IF NOT EXISTS profiles(userId TEXT PRIMARY KEY, data TEXT);
      CREATE TABLE IF NOT EXISTS queues(id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, userId TEXT, dedup TEXT, rec TEXT, at INTEGER);
      CREATE INDEX IF NOT EXISTS idx_q ON queues(kind, userId, id);
      CREATE TABLE IF NOT EXISTS cursors(userId TEXT, deviceId TEXT, kind TEXT, pos INTEGER, updatedAt INTEGER, PRIMARY KEY(userId,deviceId,kind));
      CREATE TABLE IF NOT EXISTS channel_keys(roomId TEXT, userId TEXT, epoch TEXT, wrapped TEXT, PRIMARY KEY(roomId,userId,epoch));
      CREATE TABLE IF NOT EXISTS channel_secrets(roomId TEXT, epoch TEXT, keyHex TEXT, PRIMARY KEY(roomId,epoch));
      CREATE TABLE IF NOT EXISTS channel_posts(seq INTEGER PRIMARY KEY, roomId TEXT, at INTEGER, data TEXT);
      CREATE INDEX IF NOT EXISTS idx_cp ON channel_posts(roomId, seq);
      CREATE TABLE IF NOT EXISTS channel_post_ids(roomId TEXT, msgId TEXT, seq INTEGER, PRIMARY KEY(roomId, msgId)); -- 2.1.76 (00G): поиск поста по msgId без перебора всей истории
      CREATE TABLE IF NOT EXISTS channel_reactions(roomId TEXT, msgId TEXT, data TEXT, PRIMARY KEY(roomId,msgId));
      CREATE TABLE IF NOT EXISTS last_seen(userId TEXT PRIMARY KEY, ts INTEGER);
      CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS privacy(userId TEXT PRIMARY KEY, data TEXT);
      CREATE TABLE IF NOT EXISTS peers(userId TEXT, peer TEXT, PRIMARY KEY(userId,peer));
      CREATE TABLE IF NOT EXISTS purged(userId TEXT, msgId TEXT, at INTEGER, PRIMARY KEY(userId,msgId));
      CREATE TABLE IF NOT EXISTS purge_marks(userId TEXT, peer TEXT, seq INTEGER, at INTEGER, PRIMARY KEY(userId,peer));
      CREATE TABLE IF NOT EXISTS fed_pending(id TEXT PRIMARY KEY, path TEXT, hash TEXT, at INTEGER);
      CREATE TABLE IF NOT EXISTS dm_retention(userId TEXT, peer TEXT, ttl TEXT, owner TEXT, at INTEGER, PRIMARY KEY(userId,peer));
      CREATE TABLE IF NOT EXISTS drive_mirror(userId TEXT, slot TEXT, pointer TEXT, token TEXT, at INTEGER, PRIMARY KEY(userId,slot));
      CREATE TABLE IF NOT EXISTS drive_pin(driveId TEXT PRIMARY KEY, userId TEXT, chunks TEXT, at INTEGER, have INTEGER, total INTEGER, reportAt INTEGER, nodeSeen TEXT);
      CREATE TABLE IF NOT EXISTS scheduled(id TEXT PRIMARY KEY, userId TEXT, at INTEGER, mode TEXT, peer TEXT, roomId TEXT, msgId TEXT, envelopes TEXT, selfBlob TEXT, createdAt INTEGER, tries INTEGER, lastTry INTEGER);
      CREATE INDEX IF NOT EXISTS idx_sched_user ON scheduled(userId, at);
      CREATE INDEX IF NOT EXISTS idx_sched_due ON scheduled(mode, at);
      CREATE TABLE IF NOT EXISTS del_log(id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, userId TEXT, kind TEXT, target TEXT, n INTEGER, detail TEXT);
      CREATE TABLE IF NOT EXISTS archive(userId TEXT, chat TEXT, msgId TEXT, at INTEGER, ver INTEGER, del INTEGER DEFAULT 0, blob TEXT, useq INTEGER, PRIMARY KEY(userId, chat, msgId));
      CREATE INDEX IF NOT EXISTS idx_arch_u ON archive(userId, useq);
      CREATE INDEX IF NOT EXISTS idx_arch_c ON archive(userId, chat, at);
    `);
  }

  // ── Автоперенос старого store.json (однократно) ──────────────────────────────
  _migrateLegacy() {
    if (!this.path || !existsSync(this.path)) return;
    if (this._meta('migrated_from_json')) return;
    let data; try { data = JSON.parse(readFileSync(this.path, 'utf8')); } catch { return; }
    const D = { users: {}, devices: {}, accounts: {}, tokens: {}, history: {}, rooms: {}, wallets: {}, profiles: {}, channelKeys: {}, channelSecrets: {}, channelPosts: {}, channelReactions: {}, receipts: {}, deletions: {}, invites: {}, keyReqs: {}, outbox: [], lastSeen: {}, seq: 0, ...data };
    this._tx(() => {
      for (const [u, r] of Object.entries(D.users)) this._p('INSERT OR REPLACE INTO users(userId,publicBundle,keyBackup,seedBackup,updatedAt) VALUES(?,?,?,?,?)').run(u, r.publicBundle ? j(r.publicBundle) : null, r.keyBackup ? j(r.keyBackup) : null, r.seedBackup ? j(r.seedBackup) : null, num(r.updatedAt));
      for (const [u, devs] of Object.entries(D.devices)) for (const [dev, e] of Object.entries(devs)) this._p('INSERT OR REPLACE INTO devices(userId,deviceId,bundle,name,addedAt,updatedAt,revoked) VALUES(?,?,?,?,?,?,?)').run(u, dev, j(e.bundle), e.name || '', num(e.addedAt), num(e.updatedAt), e.revoked ? 1 : 0);
      for (const [u, a] of Object.entries(D.accounts)) this._p('INSERT OR REPLACE INTO accounts(userId,data,isAdmin,createdAt,updatedAt) VALUES(?,?,?,?,?)').run(u, j(a), a.isAdmin ? 1 : 0, num(a.createdAt), num(a.updatedAt));
      for (const [t, r] of Object.entries(D.tokens)) this._p('INSERT OR REPLACE INTO tokens(token,userId,createdAt) VALUES(?,?,?)').run(t, r.userId, num(r.createdAt));
      for (const [u, list] of Object.entries(D.history)) for (const e of list) this._p('INSERT OR REPLACE INTO history(seq,userId,at,roomId,msgId,toDevice,envelope) VALUES(?,?,?,?,?,?,?)').run(num(e.seq), u, num(e.at), e.roomId || null, e.msgId || null, e.toDevice || null, j(e.envelope));
      for (const [id, r] of Object.entries(D.rooms)) { this._p('INSERT OR REPLACE INTO rooms(id,data,updatedAt) VALUES(?,?,?)').run(id, j(r), Date.now()); for (const m of new Set([...(r.members || []), ...(r.subscribers || [])])) this._p('INSERT OR IGNORE INTO room_members(userId,roomId) VALUES(?,?)').run(m, id); }
      for (const [u, w] of Object.entries(D.wallets)) this._p('INSERT OR REPLACE INTO wallets(userId,balance,tx) VALUES(?,?,?)').run(u, num(w.balance), j(w.tx || []));
      for (const [u, pr] of Object.entries(D.profiles)) this._p('INSERT OR REPLACE INTO profiles(userId,data) VALUES(?,?)').run(u, j(pr));
      const q = (kind, map, dedupOf) => { for (const [u, list] of Object.entries(map)) for (const rec of list) this._p('INSERT INTO queues(kind,userId,dedup,rec,at) VALUES(?,?,?,?,?)').run(kind, u, dedupOf ? dedupOf(rec) : null, j(rec), num(rec.at) || Date.now()); };
      q('receipt', D.receipts); q('deletion', D.deletions);
      q('invite', D.invites, (r) => r.id != null ? String(r.id) : null);
      q('keyReq', D.keyReqs, (r) => `${r.roomId}|${r.from}`);
      for (const [room, us] of Object.entries(D.channelKeys)) for (const [u, ep] of Object.entries(us)) for (const [epoch, wrapped] of Object.entries(ep)) this._p('INSERT OR REPLACE INTO channel_keys(roomId,userId,epoch,wrapped) VALUES(?,?,?,?)').run(room, u, epoch, wrapped);
      for (const [room, ep] of Object.entries(D.channelSecrets)) for (const [epoch, keyHex] of Object.entries(ep)) this._p('INSERT OR REPLACE INTO channel_secrets(roomId,epoch,keyHex) VALUES(?,?,?)').run(room, epoch, keyHex);
      for (const [room, list] of Object.entries(D.channelPosts)) for (const e of list) this._p('INSERT OR REPLACE INTO channel_posts(seq,roomId,at,data) VALUES(?,?,?,?)').run(num(e.seq), room, num(e.at), j(e));
      for (const [room, byMsg] of Object.entries(D.channelReactions)) for (const [msgId, rec] of Object.entries(byMsg)) this._p('INSERT OR REPLACE INTO channel_reactions(roomId,msgId,data) VALUES(?,?,?)').run(room, msgId, j(rec));
      for (const [u, ts] of Object.entries(D.lastSeen)) this._p('INSERT OR REPLACE INTO last_seen(userId,ts) VALUES(?,?)').run(u, num(ts));
      this.outbox = Array.isArray(D.outbox) ? D.outbox : [];
      this._meta('outbox', j(this.outbox));
      this.seq = Math.max(this.seq, num(D.seq), num(this._p('SELECT COALESCE(MAX(seq),0) s FROM history').get().s), num(this._p('SELECT COALESCE(MAX(seq),0) s FROM channel_posts').get().s));
      this._meta('seq', j(this.seq));
      this._meta('migrated_from_json', j(Date.now()));
    });
    try { renameSync(this.path, this.path + '.migrated'); } catch {}
    try { console.log(`[store] мигрировано из ${this.path} → ${this.dbPath} (старый файл сохранён как ${this.path}.migrated)`); } catch {}
  }

  // ── Ключи (prekey-bundle) ────────────────────────────────────────────────────
  putUser(u, b) { this._p('INSERT INTO users(userId,publicBundle,updatedAt) VALUES(?,?,?) ON CONFLICT(userId) DO UPDATE SET publicBundle=excluded.publicBundle, updatedAt=excluded.updatedAt').run(u, j(b), Date.now()); }
  getUser(u) { const r = this._p('SELECT * FROM users WHERE userId=?').get(u); if (!r) return null; return { publicBundle: p(r.publicBundle), keyBackup: p(r.keyBackup), seedBackup: p(r.seedBackup), updatedAt: num(r.updatedAt) }; }

  // ── Устройства (MD1) ────────────────────────────────────────────────────────
  putDevice(u, deviceId, bundle, meta = {}) {
    this._tx(() => {
      const prev = this._p('SELECT * FROM devices WHERE userId=? AND deviceId=?').get(u, deviceId);
      const addedAt = prev ? num(prev.addedAt) : Date.now();
      const name = meta.name || (prev && prev.name) || '';
      const info = meta.info ? j(meta.info) : ((prev && prev.info) || null);
      this._p('INSERT INTO devices(userId,deviceId,bundle,name,addedAt,updatedAt,revoked,info) VALUES(?,?,?,?,?,?,0,?) ON CONFLICT(userId,deviceId) DO UPDATE SET bundle=excluded.bundle, name=excluded.name, updatedAt=excluded.updatedAt, revoked=0, info=excluded.info').run(u, deviceId, j(bundle), name, addedAt, Date.now(), info);
      // MD7: лимит 10 активных устройств — эвиктим самые ДАВНО НЕ ПОКАЗЫВАВШИЕСЯ (кроме текущего).
      // 2.1.73: раньше — самые рано ДОБАВЛЕННЫЕ (ORDER BY addedAt), т.е. обычно главный компьютер пользователя: одиннадцатая
      // переустановка телефона вытесняла из реестра десктоп, которым пользуются каждый день, и собеседники переставали
      // адресовать ему конверты. updatedAt обновляется при каждой (ре)публикации устройства (каждый коннект).
      const active = this._p('SELECT deviceId FROM devices WHERE userId=? AND revoked=0 ORDER BY updatedAt ASC, addedAt ASC').all(u);
      const LIMIT = 10;
      if (active.length > LIMIT) for (const e of active.slice(0, active.length - LIMIT)) if (e.deviceId !== deviceId) this._p('DELETE FROM devices WHERE userId=? AND deviceId=?').run(u, e.deviceId);
    });
  }
  // withInfo — только для владельца: модель устройства / имя компьютера (2.1.55); собеседникам не отдаём.
  getDevices(u, withInfo = false) { return this._p('SELECT * FROM devices WHERE userId=? AND revoked=0').all(u).map((r) => ({ deviceId: r.deviceId, bundle: p(r.bundle), name: r.name || '', addedAt: num(r.addedAt), updatedAt: num(r.updatedAt), revoked: false, ...(withInfo && r.info ? { info: p(r.info) } : {}) })); }
  // Гарантия доставки на все устройства: id активных устройств пользователя.
  deviceIdsOf(u) { return this._p('SELECT deviceId FROM devices WHERE userId=? AND revoked=0').all(u).map((r) => r.deviceId); }
  // Какие устройства получателя УЖЕ имеют копию msgId (по toDevice в истории). accountWide —
  // есть копия без toDevice (аккаунт-широкая, покрывает все устройства).
  msgDeviceCoverage(u, msgId) {
    const rows = this._p('SELECT DISTINCT toDevice FROM history WHERE userId=? AND msgId=?').all(u, msgId);
    let accountWide = false; const devices = [];
    for (const r of rows) { if (r.toDevice == null) accountWide = true; else devices.push(r.toDevice); }
    return { accountWide, devices };
  }
  getDevice(u, deviceId) { const r = this._p('SELECT * FROM devices WHERE userId=? AND deviceId=?').get(u, deviceId); if (!r || r.revoked) return null; return { deviceId: r.deviceId, bundle: p(r.bundle), name: r.name || '', addedAt: num(r.addedAt), updatedAt: num(r.updatedAt), revoked: false }; }
  revokeDevice(u, deviceId) { const r = this._p('UPDATE devices SET revoked=1, updatedAt=? WHERE userId=? AND deviceId=? AND revoked=0').run(Date.now(), u, deviceId); try { this.revokeDeviceTokens(u, deviceId); } catch {} return num(r.changes) > 0; }

  // ── Резервные копии личности (шифртекст) ────────────────────────────────────
  // ── Конфиденциальность (чёрный список, политики групп/звонков) ────────────
  getPrivacy(u) { const r = this._p('SELECT data FROM privacy WHERE userId=?').get(u); return r ? p(r.data) : null; }
  putPrivacy(u, d) { this._p('INSERT OR REPLACE INTO privacy(userId,data) VALUES(?,?)').run(u, j(d)); }
  // «Контакты» (для режима «Мои контакты»): peer'ы, КОМУ пользователь сам писал.
  addPeer(u, peer) { try { this._p('INSERT OR IGNORE INTO peers(userId,peer) VALUES(?,?)').run(u, peer); } catch {} }
  isPeer(u, peer) { return !!this._p('SELECT 1 FROM peers WHERE userId=? AND peer=?').get(u, peer); }

  putKeyBackup(u, blob) { this._p('INSERT INTO users(userId,keyBackup,updatedAt) VALUES(?,?,?) ON CONFLICT(userId) DO UPDATE SET keyBackup=excluded.keyBackup, updatedAt=excluded.updatedAt').run(u, j(blob), Date.now()); }
  getKeyBackup(u) { const r = this._p('SELECT keyBackup FROM users WHERE userId=?').get(u); return r ? p(r.keyBackup) : null; }
  putSeedBackup(u, blob) { this._p('INSERT INTO users(userId,seedBackup,updatedAt) VALUES(?,?,?) ON CONFLICT(userId) DO UPDATE SET seedBackup=excluded.seedBackup, updatedAt=excluded.updatedAt').run(u, j(blob), Date.now()); }
  getSeedBackup(u) { const r = this._p('SELECT seedBackup FROM users WHERE userId=?').get(u); return r ? p(r.seedBackup) : null; }
  // Ghost Drive (F2/F3): указатель манифеста бэкапа истории — в слоте аккаунта (без миграции схемы).
  // Ф2.5 v2 «личный диск»: список чанков, которые обязаны лежать на диске владельца (driveId = его Ed25519-ключ).
  // Диск сам забирает их с флота (pull), поэтому гарантия не зависит от того, к какому узлу он подключён.
  putDrivePin(driveId, userId, chunkIds) {
    const ids = [...new Set((chunkIds || []).filter((x) => /^[0-9a-f]{64}$/.test(String(x))))].slice(0, 50000);
    this._p('INSERT INTO drive_pin(driveId,userId,chunks,at,have,total,reportAt,nodeSeen) VALUES(?,?,?,?,0,?,0,NULL) ON CONFLICT(driveId) DO UPDATE SET userId=excluded.userId, chunks=excluded.chunks, at=excluded.at, total=excluded.total')
      .run(String(driveId).toLowerCase(), userId, JSON.stringify(ids), Date.now(), ids.length);
    return ids.length;
  }
  getDrivePin(driveId) { const r = this._p('SELECT * FROM drive_pin WHERE driveId=?').get(String(driveId || '').toLowerCase()); if (!r) return null; let chunks = []; try { chunks = JSON.parse(r.chunks || '[]'); } catch {} return { ...r, chunks }; }
  drivePinOf(userId) { const r = this._p('SELECT * FROM drive_pin WHERE userId=?').get(userId); if (!r) return null; let chunks = []; try { chunks = JSON.parse(r.chunks || '[]'); } catch {} return { ...r, chunks }; }
  reportDrivePin(driveId, { have, nodeSeen }) { this._p('UPDATE drive_pin SET have=?, reportAt=?, nodeSeen=? WHERE driveId=?').run(Math.max(0, Number(have) || 0), Date.now(), nodeSeen || null, String(driveId).toLowerCase()); }
  clearDrivePinFor(userId, keepDriveId) { this._p('DELETE FROM drive_pin WHERE userId=? AND driveId<>?').run(userId, String(keepDriveId || '').toLowerCase()); }
  putDriveManifest(u, pointer, slot) { const key = slot === 'fav' ? 'driveManifestFav' : 'driveManifest'; return this._updateAccount(u, { [key]: pointer }); }
  getDriveManifest(u, slot) { const a = this.getAccount(u); return (slot === 'fav' ? a?.driveManifestFav : a?.driveManifest) || null; }
  // ИЗБРАННОЕ 2.0: зеркало указателя на бэкап-блоб на ДРУГИХ homeserver'ах (снимает единую точку отказа —
  // погиб домашний сервер, указатель ещё есть у соседей). token — capability из ключа Drive (клиент выводит
  // из сида), сервер его только сравнивает. Принимаем только более новое (at монотонно).
  putDriveMirror(u, slot, pointer, token, at) {
    const cur = this._p('SELECT at FROM drive_mirror WHERE userId=? AND slot=?').get(u, slot || 'fav');
    if (cur && num(cur.at) > num(at)) return false;
    this._p('INSERT INTO drive_mirror(userId,slot,pointer,token,at) VALUES(?,?,?,?,?) ON CONFLICT(userId,slot) DO UPDATE SET pointer=excluded.pointer, token=excluded.token, at=excluded.at').run(u, slot || 'fav', j(pointer), token || '', num(at) || Date.now());
    return true;
  }
  getDriveMirror(u, slot) { const r = this._p('SELECT pointer,token,at FROM drive_mirror WHERE userId=? AND slot=?').get(u, slot || 'fav'); return r ? { pointer: p(r.pointer), token: r.token || '', at: num(r.at) } : null; }

  // ── Аккаунты ────────────────────────────────────────────────────────────────
  // 2.1.66: служебная запись «аккаунт удалён / памятный» (не картинка — строка в базе). Хранится всегда:
  // по ней сервер отвечает 410 и не даёт занять ник заново. state: 'deleted' | 'memorial'.
  getTombstone(u) { const r = this._p('SELECT * FROM tombstones WHERE userId=?').get(String(u || '')); if (!r) return null; return { userId: r.userId, at: num(r.at), reason: r.reason || null, state: r.state || 'deleted', ...(p(r.data, {}) || {}) }; }
  putTombstone(u, { at = Date.now(), reason = 'self', state = 'deleted', ...rest } = {}) { this._p('INSERT OR REPLACE INTO tombstones(userId,at,reason,state,data) VALUES(?,?,?,?,?)').run(String(u), num(at), String(reason), String(state), j(rest || {})); }
  // 2.1.67: самоудаление / удаление админом — стереть ВСЁ о пользователе (служебную запись tombstones ставит сервер).
  // История его переписки у собеседников остаётся у них (их строки history — их userId).
  wipeUser(u) {
    u = String(u || ''); if (!u) return {};
    const out = {};
    this._tx(() => {
      for (const t of ['users', 'devices', 'accounts', 'tokens', 'history', 'self_settings', 'room_members', 'wallets', 'profiles', 'queues', 'cursors', 'channel_keys', 'last_seen', 'privacy', 'peers', 'purged', 'purge_marks', 'dm_retention', 'drive_mirror', 'drive_pin', 'scheduled', 'legacy_duties', 'archive']) {
        try { out[t] = num(this._p(`DELETE FROM ${t} WHERE userId=?`).run(u).changes); } catch { out[t] = 0; }
      }
      try { this._p('DELETE FROM peers WHERE peer=?').run(u); } catch {}
    });
    const n = this.outbox.length; this.outbox = this.outbox.filter((x) => !(x && x.body && x.body.from === u)); if (this.outbox.length !== n) this.saveOutbox();
    return out;
  }
  // 2.1.68: «цифровое наследство» — у доверенного лица список тех, кто его назначил (снимок состояния от сервера владельца).
  putDuty(u, owner, data) { this._p('INSERT OR REPLACE INTO legacy_duties(userId,owner,data,at) VALUES(?,?,?,?)').run(String(u), String(owner), j(data || {}), Date.now()); }
  delDuty(u, owner) { this._p('DELETE FROM legacy_duties WHERE userId=? AND owner=?').run(String(u), String(owner)); }
  listDuties(u) { return this._p('SELECT owner, data, at FROM legacy_duties WHERE userId=? ORDER BY at DESC').all(String(u)).map((r) => ({ ...(p(r.data, {}) || {}), owner: r.owner, at: num(r.at) })); }
  allAccounts() { return this._p('SELECT userId, data FROM accounts').all().map((r) => ({ userId: r.userId, a: p(r.data) })); }
  pushLoginEv(u, rec) { return this._qpush('login', u, rec, 100); } // 2.1.68: запросы входа на сайты (живут 2 мин)
  drainLoginEv(u, dev = null, o) { return this._qdrain('login', u, dev, o); }
  pushLegacyEv(u, rec) { return this._qpush('legacy', u, rec, 300); }
  drainLegacyEv(u, dev = null, o) { return this._qdrain('legacy', u, dev, o); }
  // Стереть выбранные таблицы пользователя (памятный аккаунт: входа нет, профиль и участие в комнатах остаются).
  wipeTables(u, tables) { const out = {}; this._tx(() => { for (const t of tables) { try { out[t] = num(this._p(`DELETE FROM ${t} WHERE userId=?`).run(String(u)).changes); } catch { out[t] = 0; } } }); return out; }
  // 2.1.68: «Войти через Призрак» (OAuth/OIDC): сайты, запросы входа, коды, токены, разрешения — одна таблица по видам.
  oauthPut(kind, id, data, owner = null) { this._p('INSERT OR REPLACE INTO oauth(kind,id,owner,data,at) VALUES(?,?,?,?,?)').run(String(kind), String(id), owner == null ? null : String(owner), j(data || {}), Date.now()); }
  oauthGet(kind, id) { const r = this._p('SELECT data, owner, at FROM oauth WHERE kind=? AND id=?').get(String(kind), String(id)); return r ? { ...(p(r.data, {}) || {}), _owner: r.owner, _at: num(r.at) } : null; }
  oauthDel(kind, id) { return num(this._p('DELETE FROM oauth WHERE kind=? AND id=?').run(String(kind), String(id)).changes); }
  oauthList(kind, owner = undefined) { const rows = owner === undefined ? this._p('SELECT id, owner, data, at FROM oauth WHERE kind=? ORDER BY at DESC').all(String(kind)) : this._p('SELECT id, owner, data, at FROM oauth WHERE kind=? AND owner=? ORDER BY at DESC').all(String(kind), String(owner)); return rows.map((r) => ({ ...(p(r.data, {}) || {}), id: r.id, _owner: r.owner, _at: num(r.at) })); }
  oauthPrune(kind, olderThanMs) { return num(this._p('DELETE FROM oauth WHERE kind=? AND at<?').run(String(kind), Date.now() - olderThanMs).changes); }
  // Кто держит пользователя в контактах (кому сказать «аккаунт удалён»).
  peersOf(u) { try { return this._p('SELECT userId FROM peers WHERE peer=?').all(String(u || '')).map((r) => r.userId); } catch { return []; } }
  deleteRoom(id) { this._tx(() => { this._p('DELETE FROM rooms WHERE id=?').run(id); this._p('DELETE FROM room_members WHERE roomId=?').run(id); try { this._p('DELETE FROM comments WHERE roomId=?').run(id); } catch {} try { this._p('DELETE FROM channel_keys WHERE roomId=?').run(id); this._p("DELETE FROM channel_keys WHERE roomId LIKE ? ESCAPE '\\'").run(id.replace(/[\\%_]/g, (c) => '\\' + c) + '/%'); this._p('DELETE FROM channel_secrets WHERE roomId=?').run(id); } catch {} }); if (this._roomCache) this._roomCache.delete?.(id); }
  // Аккаунты с назначенным удалением, срок которого вышел.
  dueDeletions(now = Date.now()) { return this._p('SELECT userId, data FROM accounts').all().map((r) => ({ userId: r.userId, a: p(r.data) })).filter((x) => x.a && x.a.deletion && Number(x.a.deletion.at) > 0 && Number(x.a.deletion.at) <= now); }
  hasAccount(u) { return !!this._p('SELECT 1 FROM accounts WHERE userId=?').get(u); }
  getAccount(u) { const r = this._p('SELECT data FROM accounts WHERE userId=?').get(u); return r ? p(r.data) : null; }
  createAccount(u, r) { const rec = { ...r, createdAt: Date.now() }; this._tx(() => { this._p('INSERT OR REPLACE INTO accounts(userId,data,isAdmin,createdAt,updatedAt) VALUES(?,?,?,?,?)').run(u, j(rec), rec.isAdmin ? 1 : 0, num(rec.createdAt), num(rec.createdAt)); this._p('INSERT OR IGNORE INTO wallets(userId,balance,tx) VALUES(?,0,?)').run(u, j([])); }); }
  _updateAccount(u, patch) { const a = this.getAccount(u); if (!a) return false; const rec = { ...a, ...patch, updatedAt: Date.now() }; this._p('UPDATE accounts SET data=?, isAdmin=?, updatedAt=? WHERE userId=?').run(j(rec), rec.isAdmin ? 1 : 0, num(rec.updatedAt), u); return true; }
  setSeedCred(u, cred) { this._updateAccount(u, { seedCred: cred }); }
  getSeedCred(u) { return this.getAccount(u)?.seedCred || null; }
  setPassword(u, rec) { this._updateAccount(u, { ...rec }); }
  setAdmin(u, val) { return this._updateAccount(u, { isAdmin: !!val }); }
  listAdmins() { return this._p('SELECT userId FROM accounts WHERE isAdmin=1').all().map((r) => r.userId); }
  countAccounts() { return num(this._p('SELECT COUNT(*) c FROM accounts').get().c); }

  // В6: в базе лежит только sha256 токена (утечка файла базы не даёт войти). Старые открытые записи
  // переводятся в хэш при первом использовании.
  putToken(t, u) { this._p('INSERT OR REPLACE INTO tokens(token,userId,createdAt) VALUES(?,?,?)').run(tokHash(t), u, Date.now()); }
  // Привязать токен к устройству (при devices/publish — каждое устройство публикуется на (ре)коннекте, MD9).
  bindTokenDevice(t, deviceId) { if (!t || !deviceId) return false; const r = this._p('UPDATE tokens SET deviceId=? WHERE token=? AND (deviceId IS NULL OR deviceId<>?)').run(String(deviceId), tokHash(t), String(deviceId)); return num(r.changes) > 0; }
  // Токены отозванного устройства — вон: оно должно войти заново паролем.
  revokeDeviceTokens(u, deviceId) { if (!deviceId) return 0; return num(this._p('DELETE FROM tokens WHERE userId=? AND deviceId=?').run(u, String(deviceId)).changes || 0); }
  getToken(t) {
    if (typeof t !== 'string' || !t || t.length > 200) return null;
    let r = this._p('SELECT userId,createdAt,deviceId FROM tokens WHERE token=?').get(tokHash(t));
    if (!r) {
      r = this._p('SELECT userId,createdAt FROM tokens WHERE token=?').get(t);
      if (r) { try { this._p('INSERT OR REPLACE INTO tokens(token,userId,createdAt) VALUES(?,?,?)').run(tokHash(t), r.userId, num(r.createdAt)); this._p('DELETE FROM tokens WHERE token=?').run(t); } catch {} }
    }
    if (r && r.deviceId) { const d = this._p('SELECT revoked FROM devices WHERE userId=? AND deviceId=?').get(r.userId, r.deviceId); if (d && num(d.revoked) === 1) { this._p('DELETE FROM tokens WHERE token=?').run(tokHash(t)); return null; } } // устройство отозвано → токен мёртв
    return r ? { userId: r.userId, createdAt: num(r.createdAt), deviceId: r.deviceId || null } : null;
  }
  deleteToken(t) { this._p('DELETE FROM tokens WHERE token=?').run(tokHash(t)); this._p('DELETE FROM tokens WHERE token=?').run(t); }
  // Отозвать все токены пользователя (кроме текущего) — при смене/сбросе пароля.
  revokeTokens(u, keepToken = null) {
    const keep = keepToken ? tokHash(keepToken) : '';
    return Number(this._p('DELETE FROM tokens WHERE userId=? AND token<>?').run(u, keep).changes || 0);
  }

  // ── Профили ─────────────────────────────────────────────────────────────────
  getProfile(u) { const r = this._p('SELECT data FROM profiles WHERE userId=?').get(u); return r ? p(r.data) : null; }
  setProfile(u, fields) { const cur = this.getProfile(u) || {}; const rec = { ...cur, ...fields, updatedAt: Date.now() }; this._p('INSERT OR REPLACE INTO profiles(userId,data) VALUES(?,?)').run(u, j(rec)); return rec; }

  // ── Очереди офлайн-доставки (receipts/deletions/invites/keyReqs) ─────────────
  _qpush(kind, u, rec, cap, dedup = null) {
    return this._tx(() => {
      if (dedup != null) this._p('DELETE FROM queues WHERE kind=? AND userId=? AND dedup=?').run(kind, u, dedup);
      const r = this._p('INSERT INTO queues(kind,userId,dedup,rec,at) VALUES(?,?,?,?,?)').run(kind, u, dedup, j(rec), Date.now()); // at = момент постановки (для повтора/TTL), не rec.at
      this._p('DELETE FROM queues WHERE id IN (SELECT id FROM queues WHERE kind=? AND userId=? ORDER BY id DESC LIMIT -1 OFFSET ?)').run(kind, u, cap);
      return num(r.lastInsertRowid); // qid — кладём в живой кадр, чтобы ack-клиент мог подтвердить и его
    });
  }
  // ДОСТАВКА 2.0: очередь НЕ «съедается первым, кто подключился». У КАЖДОГО устройства свой курсор
  // (cursors kind='q:<kind>'): устройство получает всё после своего курсора. Раньше drain УДАЛЯЛ
  // строки — десктоп, проснувшись, забирал квитанции/правки/удаления мобилы, и та их не видела никогда.
  //   advance=true  — легаси-клиент (без ack): курсор двигаем сразу при выдаче (как раньше, но per-device).
  //   advance=false — ack-клиент: курсор двигает только явный ack (ackQueue), пока не подтвердил — повторяем.
  // Строки живут до cap (на push) и до QUEUE_TTL (pruneQueues) — не бесконечно.
  _qdrain(kind, u, dev = null, { advance = true, after = null, limit = 0 } = {}) {
    const key = dev == null ? '' : String(dev);
    let from = after != null ? Number(after) : this.getCursor(u, key, 'q:' + kind);
    if (from == null) {
      // Первый контакт устройства: не вываливаем ему всю накопленную очередь (новому устройству
      // нечего править/удалять/подтверждать) — только последние сутки (пережидавшие офлайн), дальше курсор.
      const r = this._p('SELECT COALESCE(MAX(id),0) m FROM queues WHERE kind=? AND userId=? AND at<?').get(kind, u, Date.now() - 86400e3);
      from = num(r && r.m); this.setCursor(u, key, 'q:' + kind, from);
    }
    const lim = limit > 0 ? ` LIMIT ${Math.min(2000, Math.floor(limit))}` : '';
    const rows = this._p(`SELECT id,rec FROM queues WHERE kind=? AND userId=? AND id>? ORDER BY id ASC${lim}`).all(kind, u, from);
    if (rows.length && advance) this.setCursor(u, key, 'q:' + kind, num(rows[rows.length - 1].id));
    return rows.map((r) => ({ ...p(r.rec), _qid: num(r.id) }));
  }
  // Очереди живут 14 дней; conv-purge — 180: устройство, проспавшее месяцы, обязано стереть локальную копию чата.
  pruneQueues(maxAgeMs = 14 * 86400e3, purgeAgeMs = 180 * 86400e3) { const r = this._p("DELETE FROM queues WHERE (kind<>'convpurge' AND at<?) OR (kind='convpurge' AND at<?)").run(Date.now() - maxAgeMs, Date.now() - purgeAgeMs); return num(r.changes); }
  pushReceipt(u, rec) { return this._qpush('receipt', u, rec, 1000); }
  drainReceipts(u, dev = null, o) { return this._qdrain('receipt', u, dev, o); }
  pushDeletion(u, d) { return this._qpush('deletion', u, d, 2000); }
  drainDeletions(u, dev = null, o) { return this._qdrain('deletion', u, dev, o); }
  pushConvPurge(u, rec) { return this._qpush('convpurge', u, rec, 1000); }
  // 2.1.66: судьба моих отправленных — «такого пользователя нет / удалён / сервер не отвечает сутки / так и не доставлено».
  pushDlv(u, rec) { return this._qpush('dlv', u, rec, 500); }
  drainDlv(u, dev = null, o) { return this._qdrain('dlv', u, dev, o); }
  drainConvPurges(u, dev = null, o) { return this._qdrain('convpurge', u, dev, o); }
  pushInvite(u, inv) { return this._qpush('invite', u, inv, 500, inv.id != null ? String(inv.id) : null); }
  drainInvites(u, dev = null, o) { return this._qdrain('invite', u, dev, o); }
  pushKeyReq(u, req) { return this._qpush('keyReq', u, req, 500, `${req.roomId}|${req.from}`); }
  drainKeyReqs(u, dev = null, o) { return this._qdrain('keyReq', u, dev, o); }
  // Правки для офлайн-получателей: дедуп по (msgId|устройство) — в очереди только последняя версия.
  pushEdit(u, e) { return this._qpush('edit', u, e, 4000, `${e.msgId}|${(e.envelope && e.envelope.toDevice) || ''}`); }
  drainEdits(u, dev = null, o) { return this._qdrain('edit', u, dev, o); }

  // ── Курсоры доставки per-device (ДОСТАВКА 2.0: почтовый ящик с подтверждением) ──────────
  // kind: 'ack'  — seq истории, до которого устройство ПОДТВЕРДИЛО «записал на диск»;
  //       'mode' — 1 = устройство работает в ack-режиме (новый клиент);
  //       'q:<kind>' — id очереди, выданный/подтверждённый устройству.
  // Курсоры только вперёд (монотонно): запоздавший/повторный ack не откатывает.
  getCursor(u, dev, kind) { const r = this._p('SELECT pos FROM cursors WHERE userId=? AND deviceId=? AND kind=?').get(u, dev == null ? '' : String(dev), kind); return r ? num(r.pos) : null; }
  setCursor(u, dev, kind, pos) {
    const d = dev == null ? '' : String(dev); const v = Math.max(0, Math.floor(Number(pos) || 0));
    this._p('INSERT INTO cursors(userId,deviceId,kind,pos,updatedAt) VALUES(?,?,?,?,?) ON CONFLICT(userId,deviceId,kind) DO UPDATE SET pos=MAX(cursors.pos, excluded.pos), updatedAt=excluded.updatedAt').run(u, d, kind, v, Date.now());
    return this.getCursor(u, d, kind);
  }
  getAck(u, dev) { return this.getCursor(u, dev, 'ack'); }
  ackDevice(u, dev, seq) { return this.setCursor(u, dev, 'ack', seq); }
  ackQueue(u, dev, kind, id) { return this.setCursor(u, dev, 'q:' + kind, id); }
  isAckMode(u, dev) { return this.getCursor(u, dev, 'mode') === 1; }
  setAckMode(u, dev) { if (!this.isAckMode(u, dev)) this.setCursor(u, dev, 'mode', 1); }
  // Покрытие msgId по устройствам С УЧЁТОМ ack: {accountSeq, devices:{dev:seq}} — сервер решает,
  // «есть копия» (легаси) или «подтверждено записанным» (ack-режим).
  msgSeqByDevice(u, msgId) {
    const rows = this._p('SELECT toDevice, MAX(seq) s FROM history WHERE userId=? AND msgId=? GROUP BY toDevice').all(u, msgId);
    let accountSeq = null; const devices = {};
    for (const r of rows) { if (r.toDevice == null) accountSeq = num(r.s); else devices[r.toDevice] = num(r.s); }
    return { accountSeq, devices };
  }

  // ── История (E2E-конверты) ──────────────────────────────────────────────────
  appendHistory(userId, { roomId, envelope }) {
    const seq = ++this.seq;
    const entry = { seq, at: Date.now(), roomId: roomId || null, msgId: envelope.msgId || null, toDevice: envelope.toDevice || null, envelope };
    this._p('INSERT INTO history(seq,userId,at,roomId,msgId,toDevice,envelope) VALUES(?,?,?,?,?,?,?)').run(seq, userId, entry.at, entry.roomId, entry.msgId, entry.toDevice, j(envelope));
    return entry;
  }
  _rowToEntry(r) { return { seq: num(r.seq), at: num(r.at), roomId: r.roomId || null, msgId: r.msgId || null, toDevice: r.toDevice || null, envelope: p(r.envelope) }; }
  historySince(userId, since = 0, deviceId = null, limit = 0) {
    const lim = limit > 0 ? ` LIMIT ${Math.min(5000, Math.floor(limit))}` : '';
    const rows = deviceId == null
      ? this._p(`SELECT * FROM history WHERE userId=? AND seq>? ORDER BY seq ASC${lim}`).all(userId, since)
      : this._p(`SELECT * FROM history WHERE userId=? AND seq>? AND (toDevice IS NULL OR toDevice=?) ORDER BY seq ASC${lim}`).all(userId, since, deviceId);
    return rows.map((r) => this._rowToEntry(r));
  }
  // Макс. seq юзера — «голова» истории. Клиент на свежем входе ставит cursor=head, чтобы
  // не тянуть весь бэклог как «очередь», а грузить старое отдельно по скроллу.
  historyHead(userId) { const r = this._p('SELECT COALESCE(MAX(seq),0) s FROM history WHERE userId=?').get(userId); return num(r && r.s); }
  // Старые сообщения (для догрузки по скроллу вверх): глобально по аккаунту, seq<before,
  // новые→старые, порцией. Клиент расшифровывает и раскидывает по чатам сам.
  historyBefore(userId, before = 0, limit = 40, deviceId = null, roomId = null) {
    const lim = Math.min(200, Math.max(1, Math.floor(limit || 40)));
    const bef = before > 0 ? Math.floor(before) : (this.seq + 1);
    // 2.1.57: догрузка ОДНОЙ группы — её строки + мои собственные копии (sync-sent: своё отправленное лежит
    // без roomId, клиент сам отберёт нужное). Без этого тихая группа в активном аккаунте листалась
    // страницами чужих чатов и «ничего не находила».
    if (roomId) {
      const rows = deviceId == null
        ? this._p(`SELECT * FROM history WHERE userId=? AND seq<? AND (roomId=? OR (roomId IS NULL AND json_extract(envelope,'$.from')=?)) ORDER BY seq DESC LIMIT ${lim}`).all(userId, bef, roomId, userId)
        : this._p(`SELECT * FROM history WHERE userId=? AND seq<? AND (roomId=? OR (roomId IS NULL AND json_extract(envelope,'$.from')=?)) AND (toDevice IS NULL OR toDevice=?) ORDER BY seq DESC LIMIT ${lim}`).all(userId, bef, roomId, userId, deviceId);
      return rows.map((r) => this._rowToEntry(r));
    }
    const rows = deviceId == null
      ? this._p(`SELECT * FROM history WHERE userId=? AND seq<? ORDER BY seq DESC LIMIT ${lim}`).all(userId, bef)
      : this._p(`SELECT * FROM history WHERE userId=? AND seq<? AND (toDevice IS NULL OR toDevice=?) ORDER BY seq DESC LIMIT ${lim}`).all(userId, bef, deviceId);
    return rows.map((r) => this._rowToEntry(r));
  }
  // Волна 1 (26.09, по образцу ленты Telegram): страница истории ОДНОГО чата вокруг точки.
  //   • peer — личка: строки от собеседника + свои копии (selfsync с подсказкой sp=peer; старые копии без sp —
  //     тоже отдаём, клиент отберёт сам); roomId — комната (как historyBefore); ни того ни другого — общая лента.
  //   • before=seq → старее (seq<before), after=seq → новее (seq>after), around=seq|msgId → limitBefore старее
  //     и limitAfter новее самой точки (точка входит). Ответ: строки по seq ↑, plus oldest/newest — «страница
  //     неполная, дальше в эту сторону ничего нет». Так клиент прыгает к закрепу/цитате одной страницей.
  historyPage(userId, { peer = null, roomId = null, before = 0, after = 0, around = null, limit = 40, limitBefore = 20, limitAfter = 20, deviceId = null } = {}) {
    const clamp = (n, d) => Math.min(200, Math.max(1, Math.floor(Number(n) || d)));
    const conds = ['userId=?']; const args = [userId];
    if (roomId) { conds.push("(roomId=? OR (roomId IS NULL AND json_extract(envelope,'$.from')=?))"); args.push(roomId, userId); }
    else if (peer) { conds.push("roomId IS NULL AND (json_extract(envelope,'$.from')=? OR json_extract(envelope,'$.sp')=? OR (json_extract(envelope,'$.from')=? AND json_extract(envelope,'$.sp') IS NULL))"); args.push(peer, peer, userId); }
    if (deviceId != null) { conds.push('(toDevice IS NULL OR toDevice=?)'); args.push(deviceId); }
    const where = conds.join(' AND ');
    const q = (extra, order, lim, a2) => this._p(`SELECT * FROM history WHERE ${where}${extra} ORDER BY seq ${order} LIMIT ${lim}`).all(...args, ...a2).map((r) => this._rowToEntry(r));
    if (around != null && around !== '') {
      let seq = Number(around);
      if (!Number.isFinite(seq) || seq <= 0) { const r = this._p(`SELECT seq FROM history WHERE userId=? AND msgId=? ORDER BY seq ASC LIMIT 1`).get(userId, String(around)); if (!r) return { messages: [], oldest: false, newest: false, found: false }; seq = num(r.seq); }
      const lb = clamp(limitBefore, 20), la = clamp(limitAfter, 20);
      const older = q(' AND seq<?', 'DESC', lb, [seq]).reverse();
      const here = q(' AND seq=?', 'ASC', 1, [seq]);
      const newer = q(' AND seq>?', 'ASC', la, [seq]);
      return { messages: [...older, ...here, ...newer], oldest: older.length < lb, newest: newer.length < la, found: here.length > 0, seq };
    }
    const lim = clamp(limit, 40);
    if (after > 0) { const rows = q(' AND seq>?', 'ASC', lim, [Math.floor(after)]); return { messages: rows, oldest: false, newest: rows.length < lim }; }
    const bef = before > 0 ? Math.floor(before) : (this.seq + 1);
    const rows = q(' AND seq<?', 'DESC', lim, [bef]).reverse();
    return { messages: rows, oldest: rows.length < lim, newest: false };
  }
  // Срез self-настроек (имена/аватары/папки/ретеншн) — account_data: один маленький блоб на
  // аккаунт, отдаём на входе одним запросом (вместо реконструкции проигрыванием истории).
  getSelfSettings(userId) { try { const r = this._p('SELECT data FROM self_settings WHERE userId=?').get(userId); return r ? p(r.data) : null; } catch { return null; } }
  setSelfSettings(userId, data) { try { this._p('INSERT INTO self_settings(userId,data,updatedAt) VALUES(?,?,?) ON CONFLICT(userId) DO UPDATE SET data=excluded.data, updatedAt=excluded.updatedAt').run(userId, j(data || {}), Date.now()); return true; } catch { return false; } }
  historyForRoom(userId, roomId, since = 0, deviceId = null) {
    const rows = deviceId == null
      ? this._p('SELECT * FROM history WHERE userId=? AND roomId=? AND seq>? ORDER BY seq ASC').all(userId, roomId, since)
      : this._p('SELECT * FROM history WHERE userId=? AND roomId=? AND seq>? AND (toDevice IS NULL OR toDevice=?) ORDER BY seq ASC').all(userId, roomId, since, deviceId);
    return rows.map((r) => this._rowToEntry(r));
  }
  dmPeers(userId) {
    const rows = this._p(`SELECT json_extract(envelope,'$.from') AS peer, MAX(at) AS lastAt, COUNT(*) AS cnt
      FROM history WHERE userId=? AND roomId IS NULL AND peer IS NOT NULL AND peer<>? GROUP BY peer ORDER BY lastAt DESC`).all(userId, userId);
    return rows.map((r) => ({ peer: r.peer, lastAt: num(r.lastAt), count: num(r.cnt) }));
  }
  hasMessage(userId, msgId, toDevice = null) { if (!msgId) return false; return !!this._p("SELECT 1 FROM history WHERE userId=? AND msgId=? AND IFNULL(toDevice,'')=IFNULL(?,'') LIMIT 1").get(userId, msgId, toDevice); }
  // Есть ли у пользователя ЛЮБАЯ копия этого msgId (на любом устройстве) — для учёта доставки
  // «одна доставка на (получатель, msgId)»: мультидевайс не должен считаться повторно.
  hasMessageAnyDevice(userId, msgId) { if (!msgId) return false; return !!this._p('SELECT 1 FROM history WHERE userId=? AND msgId=? LIMIT 1').get(userId, msgId); }
  // Редактирование «у всех»: обновляем конверт по (получатель, msgId, устройство), СОХРАНЯЯ позицию
  // (seq) и время отправки (at) — правка остаётся на месте. Если копии на этом устройстве ещё нет
  // (офлайн/новое устройство) — добавляем новой записью с тем же msgId (клиент применит по msgId).
  editMessage(userId, { roomId, envelope }) {
    const msgId = envelope.msgId || null, dev = envelope.toDevice || null;
    if (!msgId) return this.appendHistory(userId, { roomId, envelope });
    const ex = this._p("SELECT seq,at FROM history WHERE userId=? AND msgId=? AND IFNULL(toDevice,'')=IFNULL(?,'') LIMIT 1").get(userId, msgId, dev);
    if (ex) { this._p('UPDATE history SET envelope=?, roomId=? WHERE seq=?').run(j(envelope), roomId || null, ex.seq); return { seq: num(ex.seq), at: num(ex.at), updated: true }; }
    return this.appendHistory(userId, { roomId, envelope });
  }
  // Метаданные исходного сообщения (для проверки автора и окна 48ч): {at, from, roomId}.
  messageMeta(msgId) { const r = this.findMessage(msgId); return r ? { at: num(r.at), from: (r.envelope && r.envelope.from) || null, roomId: r.roomId || null } : null; }
  // Предпочитаем «настоящую» копию (у получателя), а не selfsync-копию отправителя (с 2.1.94 у неё тот же msgId).
  findMessage(msgId) { const r = this._p("SELECT * FROM history WHERE msgId=? ORDER BY (IFNULL(json_extract(envelope,'$.kind'),'')='selfsync') ASC, seq ASC LIMIT 1").get(msgId); return r ? this._rowToEntry(r) : null; }
  deleteMessage(msgId) {
    const users = this._p('SELECT DISTINCT userId FROM history WHERE msgId=?').all(msgId).map((r) => r.userId);
    if (users.length) { this._p('DELETE FROM history WHERE msgId=?').run(msgId); for (const u of users) this.markPurged(u, [msgId]); }
    return users;
  }
  // ПОЛНОЕ УДАЛЕНИЕ ЧАТА (purge 2.0): стереть у ДАННОГО пользователя всю переписку с пиром.
  //   • полученные от пира — по envelope.from (DM, roomId IS NULL);
  //   • свои копии (selfsync) — по подсказке envelope.sp (клиенты ≥2.1.94 ставят её на все selfsync,
  //     относящиеся к пиру: sync-sent/черновики/квитанции), по списку msgId (sync-sent теперь несёт
  //     msgId сообщения) и по списку seq — строки, которые клиент расшифровал сам (старые копии со
  //     случайным msgId, до 2.1.94) — только собственные DM-строки пользователя;
  //   • все удалённые msgId попадают в журнал purged: повторная доставка такого msgId (ретрай со
  //     спящего устройства, redeliver, старый клиент) молча выбрасывается, deliveryGaps говорит «purged».
  // Возвращает { removed, msgIds } — msgIds удалённых строк (для журнала у собеседника/на его сервере).
  // strict (запрос пришёл от СОБЕСЕДНИКА, а не от самого пользователя): по списку msgId стираются только
  // строки этой лички — от собеседника, помеченные им (sp), или свои копии без чужой пометки. Раньше
  // собеседник мог прислать любые msgId и стереть группы и переписку с третьими людьми (аудит В7).
  deleteConversation(userId, peer, msgIds, seqs = null, { strict = false } = {}) {
    const ids = new Set(); let removed = 0;
    const grab = (rows) => { for (const r of rows) if (r.msgId) ids.add(r.msgId); };
    this._tx(() => {
      if (peer) {
        grab(this._p("SELECT msgId FROM history WHERE userId=? AND roomId IS NULL AND (json_extract(envelope,'$.from')=? OR json_extract(envelope,'$.sp')=?)").all(userId, peer, peer));
        const r = this._p("DELETE FROM history WHERE userId=? AND roomId IS NULL AND (json_extract(envelope,'$.from')=? OR json_extract(envelope,'$.sp')=?)").run(userId, peer, peer); removed += (r && r.changes) || 0;
      }
      const list = Array.isArray(msgIds) ? msgIds.filter((x) => typeof x === 'string' && x) : [];
      for (let i = 0; i < list.length; i += 500) {
        const chunk = list.slice(i, i + 500); const q = chunk.map(() => '?').join(',');
        if (strict) {
          const cond = `userId=? AND roomId IS NULL AND msgId IN (${q}) AND (json_extract(envelope,'$.from')=? OR json_extract(envelope,'$.sp')=? OR (json_extract(envelope,'$.from')=? AND json_extract(envelope,'$.sp') IS NULL))`;
          const rows = this.db.prepare(`SELECT msgId FROM history WHERE ${cond}`).all(userId, ...chunk, peer, peer, userId);
          grab(rows);
          const r = this.db.prepare(`DELETE FROM history WHERE ${cond}`).run(userId, ...chunk, peer, peer, userId); removed += (r && r.changes) || 0;
          // в журнал «стёрто» — только те, которых у пользователя нет вовсе (чтобы не воскресли ретраем),
          // а чужие строки (группы, третьи лица) остаются нетронутыми
          const exist = new Set(this.db.prepare(`SELECT msgId FROM history WHERE userId=? AND msgId IN (${q})`).all(userId, ...chunk).map((x) => x.msgId));
          for (const id of chunk) if (!exist.has(id)) ids.add(id);
        } else {
          grab(this.db.prepare(`SELECT msgId FROM history WHERE userId=? AND msgId IN (${q})`).all(userId, ...chunk));
          const r = this.db.prepare(`DELETE FROM history WHERE userId=? AND msgId IN (${q})`).run(userId, ...chunk); removed += (r && r.changes) || 0;
          for (const id of chunk) ids.add(id); // и те, копий которых уже нет — чтобы не воскресли ретраем
        }
      }
      const sq = (!strict && Array.isArray(seqs)) ? seqs.map((x) => Math.floor(Number(x))).filter((x) => x > 0) : [];
      for (let i = 0; i < sq.length; i += 500) {
        const chunk = sq.slice(i, i + 500); const q = chunk.map(() => '?').join(',');
        grab(this.db.prepare(`SELECT msgId FROM history WHERE userId=? AND roomId IS NULL AND seq IN (${q})`).all(userId, ...chunk));
        const r = this.db.prepare(`DELETE FROM history WHERE userId=? AND roomId IS NULL AND seq IN (${q})`).run(userId, ...chunk); removed += (r && r.changes) || 0;
      }
      if (ids.size) {
        this.markPurged(userId, [...ids]);
        // Хвосты в очередях (правки/квитанции этих сообщений) — тоже долой.
        const all = [...ids];
        for (let i = 0; i < all.length; i += 500) { const chunk = all.slice(i, i + 500); this.db.prepare(`DELETE FROM queues WHERE userId=? AND kind IN ('edit','receipt','deletion') AND json_extract(rec,'$.msgId') IN (${chunk.map(() => '?').join(',')})`).run(userId, ...chunk); }
      }
    });
    return { removed, msgIds: [...ids] };
  }
  // Журнал удалённых msgId (получатель, msgId): защита от воскрешения. Живёт 30 дней (prunePurged).
  markPurged(userId, ids) {
    const now = Date.now(); const st = this._p('INSERT OR REPLACE INTO purged(userId,msgId,at) VALUES(?,?,?)');
    for (const id of ids || []) if (id && typeof id === 'string') st.run(userId, id, now);
  }
  isPurged(userId, msgId) { if (!userId || !msgId) return false; return !!this._p('SELECT 1 FROM purged WHERE userId=? AND msgId=? LIMIT 1').get(userId, msgId); }
  purgedOf(userId, ids) { const out = []; for (const id of ids || []) if (this.isPurged(userId, id)) out.push(id); return out; }
  prunePurged(maxAgeMs = 30 * 86400e3) { const r = this._p('DELETE FROM purged WHERE at<?').run(Date.now() - maxAgeMs); return num(r.changes); }
  // Метка «чат с пиром стёрт до seq S» — чтобы НОВОЕ устройство (или устройство, проспавшее очередь)
  // не собрало чат заново из старых строк (в т.ч. из selfsync-копий до 2.1.94, которые сервер не
  // сопоставляет с пиром). Клиент забирает /purges при входе и отбрасывает всё старее метки.
  setPurgeMark(userId, peer, seq, at = Date.now()) { if (!userId || !peer) return; this._p('INSERT INTO purge_marks(userId,peer,seq,at) VALUES(?,?,?,?) ON CONFLICT(userId,peer) DO UPDATE SET seq=MAX(seq,excluded.seq), at=MAX(at,excluded.at)').run(userId, peer, num(seq), num(at)); }
  purgeMarks(userId) { return this._p('SELECT peer,seq,at FROM purge_marks WHERE userId=?').all(userId).map((r) => ({ peer: r.peer, seq: num(r.seq), at: num(r.at) })); }
  purgeMark(userId, peer) { const r = this._p('SELECT seq,at FROM purge_marks WHERE userId=? AND peer=?').get(userId, peer); return r ? { seq: num(r.seq), at: num(r.at) } : null; }
  // Верификация федеративных операций: исходящий разрушительный POST регистрируется здесь,
  // принимающий сервер переспрашивает нас GET /federation/v1/verify?id=… (48 ч, переживает рестарт).
  fedPendingPut(id, path, hash) { this._p('INSERT OR REPLACE INTO fed_pending(id,path,hash,at) VALUES(?,?,?,?)').run(id, path, hash, Date.now()); }
  fedPendingGet(id) { const r = this._p('SELECT path,hash,at FROM fed_pending WHERE id=?').get(id); return r ? { path: r.path, hash: r.hash, at: num(r.at) } : null; }
  pruneFedPending(maxAgeMs = 48 * 3600e3) { const r = this._p('DELETE FROM fed_pending WHERE at<?').run(Date.now() - maxAgeMs); return num(r.changes); }
  // effectiveSecondsFor(entry, userId, ctx) — срок для строки; needScan(userId, ctx) — можно ли пропустить
  // пользователя целиком (ретеншн «вечно» и ни одной лички/комнаты со сроком → полный скан не нужен).
  pruneHistory(effectiveSecondsFor, needScan = null) {
    const now = Date.now(); let removed = 0;
    const users = this._p('SELECT DISTINCT userId FROM history').all().map((r) => r.userId);
    for (const u of users) {
      const ctx = { dm: this.dmRetentionMap(u) };
      if (needScan && !needScan(u, ctx)) continue;
      const rows = this._p('SELECT * FROM history WHERE userId=?').all(u);
      const drop = []; const ids = [];
      for (const r of rows) { const e = this._rowToEntry(r); const sec = effectiveSecondsFor(e, u, ctx); if (isFinite(sec) && num(r.at) < now - sec * 1000) { drop.push(num(r.seq)); if (!e.roomId && e.msgId) ids.push(e.msgId); } }
      for (let i = 0; i < drop.length; i += 500) { const chunk = drop.slice(i, i + 500); this.db.prepare(`DELETE FROM history WHERE seq IN (${chunk.map(() => '?').join(',')})`).run(...chunk); }
      if (ids.length) this.markPurged(u, ids); // истёкшее по сроку лички не должно воскреснуть ретраем со спящего устройства
      removed += drop.length;
    }
    return removed;
  }
  // ── Автоудаление лички (общее для обоих участников): { ttl, owner, at } на (userId, peer) ─────────────
  // owner — кто включил; менять может только он, пока не выключит (ttl=''). Хранится у КАЖДОГО участника
  // на его сервере (федерация переносит), чтобы оба сервера чистили историю по одному сроку.
  dmRetention(userId, peer) { const r = this._p('SELECT ttl,owner,at FROM dm_retention WHERE userId=? AND peer=?').get(userId, peer); return r ? { ttl: r.ttl || '', owner: r.owner || null, at: num(r.at) } : null; }
  dmRetentionAll(userId) { return this._p('SELECT peer,ttl,owner,at FROM dm_retention WHERE userId=?').all(userId).map((r) => ({ peer: r.peer, ttl: r.ttl || '', owner: r.owner || null, at: num(r.at) })); }
  dmRetentionMap(userId) { const m = new Map(); for (const r of this.dmRetentionAll(userId)) if (r.ttl) m.set(r.peer, r); return m; }
  // Правило владельца: если срок уже включён ДРУГИМ участником — отказ (false). Выключение (ttl='') снимает владельца.
  setDmRetention(userId, peer, { ttl, owner, at }) {
    const cur = this.dmRetention(userId, peer);
    if (cur && cur.ttl && cur.owner && cur.owner !== owner) return { ok: false, current: cur };
    const rec = { ttl: ttl || '', owner: ttl ? owner : null, at: num(at) || Date.now() };
    this._p('INSERT INTO dm_retention(userId,peer,ttl,owner,at) VALUES(?,?,?,?,?) ON CONFLICT(userId,peer) DO UPDATE SET ttl=excluded.ttl, owner=excluded.owner, at=excluded.at').run(userId, peer, rec.ttl, rec.owner, rec.at);
    return { ok: true, current: rec };
  }

  // ── Отложенная отправка ──────────────────────────────────────────────────────
  // Храним УЖЕ зашифрованные конверты: сервер знает только «кому» и «когда», текст ему
  // недоступен. selfBlob — тот же текст под ключом аккаунта отправителя, чтобы список
  // «Отложенные» читался на всех ЕГО устройствах и больше нигде.
  //   mode='time'   — отправить в момент at;
  //   mode='online' — отправить, когда peer появится в сети (at = крайний срок).
  putScheduled(rec) {
    const r = {
      id: String(rec.id), userId: String(rec.userId), at: num(rec.at), mode: rec.mode === 'online' ? 'online' : 'time',
      peer: rec.peer || '', roomId: rec.roomId || '', msgId: rec.msgId || '',
      envelopes: j(rec.envelopes || []), selfBlob: rec.selfBlob || '', createdAt: num(rec.createdAt) || Date.now(),
    };
    this._p('INSERT INTO scheduled(id,userId,at,mode,peer,roomId,msgId,envelopes,selfBlob,createdAt,tries,lastTry) VALUES(?,?,?,?,?,?,?,?,?,?,0,0) ON CONFLICT(id) DO UPDATE SET at=excluded.at, mode=excluded.mode, peer=excluded.peer, roomId=excluded.roomId, msgId=excluded.msgId, envelopes=excluded.envelopes, selfBlob=excluded.selfBlob')
      .run(r.id, r.userId, r.at, r.mode, r.peer, r.roomId, r.msgId, r.envelopes, r.selfBlob, r.createdAt);
    return r;
  }
  // Список для владельца — БЕЗ конвертов (они большие и ему не нужны: текст он берёт из selfBlob).
  listScheduled(userId) {
    return this._p("SELECT id,at,mode,peer,roomId,msgId,selfBlob,createdAt FROM scheduled WHERE userId=? AND id NOT GLOB 'tl_*' ORDER BY at ASC").all(userId)
      .map((r) => ({ id: r.id, at: num(r.at), mode: r.mode, peer: r.peer || '', roomId: r.roomId || '', msgId: r.msgId || '', selfBlob: r.selfBlob || '', createdAt: num(r.createdAt) }));
  }
  getScheduled(id) {
    const r = this._p('SELECT * FROM scheduled WHERE id=?').get(id);
    if (!r) return null;
    return { id: r.id, userId: r.userId, at: num(r.at), mode: r.mode, peer: r.peer || '', roomId: r.roomId || '', msgId: r.msgId || '', envelopes: p(r.envelopes, []) || [], selfBlob: r.selfBlob || '', createdAt: num(r.createdAt), tries: num(r.tries), lastTry: num(r.lastTry) };
  }
  // Отменить может ТОЛЬКО владелец: userId входит в условие удаления.
  delScheduled(id, userId) { return num(this._p('DELETE FROM scheduled WHERE id=? AND userId=?').run(id, userId).changes) > 0; }
  // Что пора отправить по времени + все ожидающие «когда в сети» (их проверяет вызывающий).
  dueScheduled(now = Date.now(), limit = 200) {
    const rows = this._p("SELECT id FROM scheduled WHERE (mode='time' AND at<=?) OR mode='online' ORDER BY at ASC LIMIT ?").all(num(now), limit);
    return rows.map((r) => this.getScheduled(r.id)).filter(Boolean);
  }
  countScheduled(userId) { return num(this._p('SELECT COUNT(*) c FROM scheduled WHERE userId=?').get(userId).c); }
  bumpScheduled(id) { this._p('UPDATE scheduled SET tries=tries+1, lastTry=? WHERE id=?').run(Date.now(), id); }
  // Просроченное «когда в сети» не копим вечно.
  pruneScheduled(maxAgeMs) { return num(this._p('DELETE FROM scheduled WHERE createdAt < ?').run(Date.now() - maxAgeMs).changes); }

  // ── Комнаты ─────────────────────────────────────────────────────────────────
  _saveRoom(r) { this._tx(() => { this._p('INSERT OR REPLACE INTO rooms(id,data,updatedAt) VALUES(?,?,?)').run(r.id, j(r), Date.now()); this._p('DELETE FROM room_members WHERE roomId=?').run(r.id); for (const m of new Set([...(r.members || []), ...(r.subscribers || [])].filter(Boolean))) this._p('INSERT OR IGNORE INTO room_members(userId,roomId) VALUES(?,?)').run(m, r.id); }); return r; }
  createRoom(r) { return this._saveRoom(r); }
  saveRoom(r) { return this._saveRoom(r); }
  getRoom(id) { const r = this._p('SELECT data FROM rooms WHERE id=?').get(id); return r ? p(r.data) : null; }
  allRooms() { return this._p('SELECT data FROM rooms').all().map((r) => p(r.data)); }
  roomsForUser(u) { const ids = this._p('SELECT roomId FROM room_members WHERE userId=?').all(u).map((r) => r.roomId); return ids.map((id) => this.getRoom(id)).filter(Boolean); }

  // ── Кошелёк 👻 ──────────────────────────────────────────────────────────────
  wallet(u) { let r = this._p('SELECT balance,tx FROM wallets WHERE userId=?').get(u); if (!r) { this._p('INSERT OR IGNORE INTO wallets(userId,balance,tx) VALUES(?,0,?)').run(u, j([])); r = { balance: 0, tx: '[]' }; } return { balance: num(r.balance), tx: p(r.tx, []) }; }
  _walletApply(u, delta, tx) {
    return this._tx(() => {
      this._p('INSERT OR IGNORE INTO wallets(userId,balance,tx) VALUES(?,0,?)').run(u, j([]));
      const cur = this._p('SELECT balance,tx FROM wallets WHERE userId=?').get(u);
      const bal = num(cur.balance) + delta;
      if (bal < 0) throw new Error('Недостаточно 👻 на балансе');
      let list = p(cur.tx, []);
      if (tx) { list.unshift({ ...tx, amount: delta, at: Date.now() }); if (list.length > 200) list = list.slice(0, 200); }
      this._p('UPDATE wallets SET balance=?, tx=? WHERE userId=?').run(bal, j(list), u);
      return bal;
    });
  }
  credit(u, a, tx) { return this._walletApply(u, a, tx); }
  debit(u, a, tx) { return this._walletApply(u, -a, tx); }

  // ── Каналы: ключи/секреты/посты ─────────────────────────────────────────────
  grantChannelKeys(roomId, userId, keys) { this._tx(() => { for (const k of keys) this._p('INSERT OR REPLACE INTO channel_keys(roomId,userId,epoch,wrapped) VALUES(?,?,?,?)').run(roomId, userId, String(k.epoch), k.wrapped); }); }
  channelKeyHolders(roomId, epoch) { return this._p('SELECT userId FROM channel_keys WHERE roomId=? AND epoch=?').all(roomId, String(epoch)).map((r) => r.userId); } // 00G: у кого есть ключ эпохи
  getChannelKeys(roomId, userId) { const out = {}; for (const r of this._p('SELECT epoch,wrapped FROM channel_keys WHERE roomId=? AND userId=?').all(roomId, userId)) out[String(r.epoch)] = r.wrapped; return out; }
  setChannelSecret(roomId, epoch, keyHex) { this._p('INSERT OR REPLACE INTO channel_secrets(roomId,epoch,keyHex) VALUES(?,?,?)').run(roomId, String(epoch), keyHex); }
  clearChannelSecrets(roomId) { return Number(this._p('DELETE FROM channel_secrets WHERE roomId=?').run(roomId).changes || 0); }
  getChannelSecrets(roomId) { const out = {}; for (const r of this._p('SELECT epoch,keyHex FROM channel_secrets WHERE roomId=?').all(roomId)) out[String(r.epoch)] = r.keyHex; return out; }
  appendChannelPost(roomId, post) { const seq = ++this.seq; const rseq = this._nextRseq(roomId); const entry = { seq, rseq, at: Date.now(), ...post }; this._p('INSERT INTO channel_posts(seq,roomId,at,data,rseq) VALUES(?,?,?,?,?)').run(seq, roomId, entry.at, j(entry), rseq); if (post && post.msgId) { try { this._p('INSERT OR REPLACE INTO channel_post_ids(roomId,msgId,seq) VALUES(?,?,?)').run(roomId, String(post.msgId), seq); } catch {} } return entry; }
  channelHistory(roomId, since = 0, limit = 0) { const lim = Number(limit) > 0 ? Math.min(5000, Number(limit)) : -1; return this._p('SELECT data, rseq FROM channel_posts WHERE roomId=? AND seq>? ORDER BY seq ASC LIMIT ?').all(roomId, since, lim).map((r) => ({ ...(p(r.data) || {}), ...(r.rseq != null ? { rseq: num(r.rseq) } : {}) })); }
  // 2.1.81 (G2): страница журнала НАЗАД — последние `limit` постов с seq < before (и > floor), по убыванию seq.
  channelHistoryBefore(roomId, before = Infinity, floor = 0, limit = 100) { const b = Number(before) > 0 && isFinite(Number(before)) ? Number(before) : Number.MAX_SAFE_INTEGER; const lim = Math.max(1, Math.min(5001, Number(limit) || 100)); return this._p('SELECT data FROM channel_posts WHERE roomId=? AND seq<? AND seq>? ORDER BY seq DESC LIMIT ?').all(roomId, b, Number(floor) || 0, lim).map((r) => p(r.data)); }
  // (2.1.82) заглушки удалённых в старых режимах отбрасывает server.js
  // 2.1.81 (G1): посты журнала комнаты старше cutoffMs (автоудаление комнаты). Возвращает [{seq, msgId, sec}] удалённых.
  pruneChannelPostsOlder(roomId, cutoffMs, max = 5000, skip = null) { // 2.1.100: skip — msgId с пометкой «не удалять»
    const first = this._p('SELECT at FROM channel_posts WHERE roomId=? ORDER BY seq ASC LIMIT 1').get(roomId); // время растёт вместе с seq: самый старый свежее порога — нечего чистить
    if (!first || num(first.at) >= Number(cutoffMs)) return [];
    const rows = this._p('SELECT seq, data FROM channel_posts WHERE roomId=? AND at<? ORDER BY seq ASC LIMIT ?').all(roomId, Number(cutoffMs) || 0, Math.max(1, max));
    if (!rows.length) return [];
    const gone = [];
    this._tx(() => {
      for (const r of rows) {
        const d = p(r.data) || {};
        if (skip && d.msgId && skip.has(d.msgId)) continue;
        this._p('DELETE FROM channel_posts WHERE seq=?').run(r.seq);
        if (d.msgId) { try { this._p('DELETE FROM channel_post_ids WHERE roomId=? AND msgId=?').run(roomId, String(d.msgId)); } catch {} try { this._p('DELETE FROM channel_reactions WHERE roomId=? AND msgId=?').run(roomId, String(d.msgId)); } catch {} }
        gone.push({ seq: num(r.seq), msgId: d.msgId || null, sec: d.sec || null });
      }
    });
    return gone;
  }
  hasChannelPostId(roomId, msgId) { try { return !!this._p('SELECT 1 FROM channel_post_ids WHERE roomId=? AND msgId=?').get(roomId, String(msgId)); } catch { return false; } }
  // 00G: удалить пост (группа на общем ключе / канал) — у всех; возвращает true, если был.
  // 2.1.82: строка остаётся заглушкой {del:1} — номер поста в комнате не пропадает (иначе клиент принял бы удаление за дыру);
  // содержимое (шифртекст) стирается. msgId остаётся в индексе: повтор той же отправки не воскресит пост.
  deleteChannelPost(roomId, msgId) {
    const cur = this.getChannelPost(roomId, msgId); if (!cur) return false;
    this._tombstone(cur.seq, cur.post, roomId);
    try { this._p('DELETE FROM channel_reactions WHERE roomId=? AND msgId=?').run(roomId, String(msgId)); } catch {}
    return true;
  }
  _tombstone(seq, post, roomId) {
    const t = { msgId: post.msgId, from: post.from, del: 1, delAt: Date.now(), seq, at: post.at, ...(post.rseq != null ? { rseq: post.rseq } : {}) };
    this._p('UPDATE channel_posts SET data=? WHERE seq=?').run(j(t), seq);
  }
  // 2.1.80: удалить посты веток-разделов (sec ∈ secIds) комнаты; возвращает число удалённых.
  deleteChannelPostsBySec(roomId, secIds) {
    const ids = new Set((secIds || []).map(String)); if (!ids.size) return 0; let n = 0;
    this._tx(() => {
      for (const r of this._p('SELECT seq, data FROM channel_posts WHERE roomId=?').all(roomId)) {
        const d = p(r.data); if (!d || d.del || !d.sec || !ids.has(String(d.sec))) continue;
        this._tombstone(num(r.seq), { ...d, seq: num(r.seq) }, roomId); // 2.1.82: заглушка — номер поста в комнате остаётся
        n++;
      }
    });
    return n;
  }
  // 2.1.80: ключи закрытого раздела (ключ-комната «<roomId>/<secId>»).
  deleteChannelKeysRoom(keyRoomId) { try { return Number(this._p('DELETE FROM channel_keys WHERE roomId=?').run(keyRoomId).changes || 0); } catch { return 0; } }
  // 2.1.80: заменить пост целиком (перенос в другой раздел — новые ct/epoch/sec), позиция и время сохраняются.
  replaceChannelPost(roomId, msgId, post) {
    const cur = this.getChannelPost(roomId, msgId); if (!cur) return null;
    const next = { ...post, msgId, seq: cur.seq, at: cur.at, ...(cur.post.rseq != null ? { rseq: cur.post.rseq } : {}) };
    this._p('UPDATE channel_posts SET data=? WHERE seq=?').run(j(next), cur.seq);
    return { seq: cur.seq, at: cur.at, post: next };
  }
  // Пост канала по msgId (для редактирования): возвращает {seq, at, post}.
  getChannelPost(roomId, msgId, { withDeleted = false } = {}) {
    const ok = (d) => d && (withDeleted || !d.del); // 2.1.82: заглушка удалённого — «поста нет»
    try { const ix = this._p('SELECT seq FROM channel_post_ids WHERE roomId=? AND msgId=?').get(roomId, String(msgId)); if (ix) { const r = this._p('SELECT seq,at,data,rseq FROM channel_posts WHERE seq=?').get(ix.seq); if (r) { const d = p(r.data); if (d && r.rseq != null) d.rseq = num(r.rseq); return ok(d) ? { seq: num(r.seq), at: num(r.at), post: d } : null; } } } catch {}
    for (const r of this._p('SELECT seq,at,data,rseq FROM channel_posts WHERE roomId=? ORDER BY seq DESC').all(roomId)) {
      const d = p(r.data); if (d && d.msgId === msgId) { if (r.rseq != null) d.rseq = num(r.rseq); return ok(d) ? { seq: num(r.seq), at: num(r.at), post: d } : null; }
    }
    return null;
  }
  // Правка поста канала: обновляем содержимое, СОХРАНЯЯ позицию (seq) и время (at).
  editChannelPost(roomId, msgId, post) {
    const cur = this.getChannelPost(roomId, msgId);
    if (!cur) return null;
    const merged = { ...cur.post, ...post, seq: cur.seq, at: cur.at, ...(cur.post.rseq != null ? { rseq: cur.post.rseq } : {}) };
    this._p('UPDATE channel_posts SET data=? WHERE seq=?').run(j(merged), cur.seq);
    return { seq: cur.seq, at: cur.at, post: merged };
  }

  // ── Реакции на посты канала ─────────────────────────────────────────────────
  _reactGet(roomId, msgId) { const r = this._p('SELECT data FROM channel_reactions WHERE roomId=? AND msgId=?').get(roomId, msgId); return r ? p(r.data) : null; }
  _reactPut(roomId, msgId, rec) { this._p('INSERT OR REPLACE INTO channel_reactions(roomId,msgId,data) VALUES(?,?,?)').run(roomId, msgId, j(rec)); }
  toggleReaction(roomId, msgId, emoji, userId) {
    const rec = this._reactGet(roomId, msgId) || { emojis: {}, paid: { total: 0, byUser: {} } };
    const arr = (rec.emojis[emoji] ||= []);
    const i = arr.indexOf(userId);
    if (i >= 0) { arr.splice(i, 1); if (!arr.length) delete rec.emojis[emoji]; } else arr.push(userId);
    this._reactPut(roomId, msgId, rec);
    return this.reactionSummary(roomId, msgId, userId);
  }
  addPaidReaction(roomId, msgId, userId, amount) {
    const rec = this._reactGet(roomId, msgId) || { emojis: {}, paid: { total: 0, byUser: {} } };
    rec.paid ||= { total: 0, byUser: {} };
    rec.paid.total += amount; rec.paid.byUser[userId] = (rec.paid.byUser[userId] || 0) + amount;
    this._reactPut(roomId, msgId, rec);
    return this.reactionSummary(roomId, msgId, userId);
  }
  reactionSummary(roomId, msgId, forUser = null) {
    const rec = this._reactGet(roomId, msgId);
    if (!rec) return { counts: {}, total: 0, mine: [], paid: 0, myPaid: 0, paidCount: 0 };
    const counts = {}; const mine = [];
    for (const [emoji, users] of Object.entries(rec.emojis || {})) { if (users.length) counts[emoji] = users.length; if (forUser && users.includes(forUser)) mine.push(emoji); }
    return { counts, total: Object.values(counts).reduce((a, b) => a + b, 0), mine, paid: rec.paid?.total || 0, myPaid: (forUser && rec.paid?.byUser?.[forUser]) || 0, paidCount: rec.paid ? Object.keys(rec.paid.byUser || {}).length : 0 };
  }
  reactionsForRoom(roomId, forUser = null) { const out = {}; for (const r of this._p('SELECT msgId FROM channel_reactions WHERE roomId=?').all(roomId)) out[r.msgId] = this.reactionSummary(roomId, r.msgId, forUser); return out; }
  removeReactions(roomId, msgId) { this._p('DELETE FROM channel_reactions WHERE roomId=? AND msgId=?').run(roomId, msgId); }

  // ── Исходящая очередь федерации (небольшая, держим в памяти + snapshot в meta) ─
  enqueueOutbox(item) { this.outbox.push(item); this.saveOutbox(); }
  outboxAll() { return this.outbox; }
  removeOutbox(id) { const n = this.outbox.length; this.outbox = this.outbox.filter((x) => x.id !== id); if (this.outbox.length !== n) this.saveOutbox(); }
  saveOutbox() { this._meta('outbox', j(this.outbox)); }
  pruneOutbox(cutoffMs, onDrop = null) { const n = this.outbox.length; const gone = onDrop ? this.outbox.filter((x) => x.at < cutoffMs) : null; this.outbox = this.outbox.filter((x) => x.at >= cutoffMs); const dropped = n - this.outbox.length; if (dropped) this.saveOutbox(); if (gone) for (const x of gone) { try { onDrop(x); } catch {} } return dropped; }

  // ── Последний визит ─────────────────────────────────────────────────────────
  setLastSeen(userId, ts) { this._p('INSERT OR REPLACE INTO last_seen(userId,ts) VALUES(?,?)').run(userId, num(ts)); }
  getLastSeen(userId) { const r = this._p('SELECT ts FROM last_seen WHERE userId=?').get(userId); return r ? num(r.ts) : 0; }

  close() { try { this._meta('seq', j(this.seq)); } catch {} try { this.db.close(); } catch {} }
}
