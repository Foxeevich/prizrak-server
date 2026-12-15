// storage.js — менеджер файлового хранилища медиа.
// Возможности, которые просил админ:
//   • НЕСКОЛЬКО путей хранения (можно ДОБАВЛЯТЬ — напр. подключили новый диск);
//   • общий ЛИМИТ размера (чтобы не забить ФС на 100%): при превышении
//     вытесняются самые старые блобы;
//   • ретеншн-очистка по возрасту;
//   • статистика использования.
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, statSync, appendFileSync, createReadStream, createWriteStream, openSync, writeSync, closeSync } from 'node:fs';
import { join } from 'node:path';

// В8: id блоба идёт в имя файла — только безопасные символы (раньше «../x» писал вне каталога).
export const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
function safeId(id) { if (typeof id !== 'string' || !SAFE_ID_RE.test(id) || id === '__proto__') throw new Error('Недопустимый id файла'); return id; }

export class StorageManager {
  constructor({ paths, maxBytes }) {
    this.paths = (paths && paths.length ? paths : ['./data/media']).slice();
    this.maxBytes = maxBytes || 5 * 1024 * 1024 * 1024; // по умолчанию 5 ГБ
    this.index = {}; // id → { path, bytes, at, mime, nonce, la?, cold?, local? }
    // 21.09 (холодное хранилище, см. claude/Prizrak-drive-tiering.md): `la` — последнее обращение; `cold` —
    // файл лежит на Prizrak-Drive ({ chunks:[{id,n}], bytes, at, pin }); `local:false` — локального файла нет
    // (только на Drive). Сборка с Drive — через this.cold.fetch(cold) (ставит сервер), удаление чанков —
    // this.onColdRemove(ids).
    this.cold = null; this.onColdRemove = null; this._saveTimer = null;
    for (const p of this.paths) mkdirSync(p, { recursive: true });
    this._loadIndex();
  }
  _saveSoon() { if (this._saveTimer) return; this._saveTimer = setTimeout(() => { this._saveTimer = null; this._saveIndex(); }, 20000); this._saveTimer.unref?.(); }
  isLocal(id) { const e = this.index[id]; return !!e && e.local !== false; }
  /** Отметить обращение к файлу (порог переноса на Drive считается от него). */
  touch(id) { const e = this.index[id]; if (!e) return; e.la = Date.now(); this._saveSoon(); }
  /** Файл лежит на Drive и локально отсутствует → собрать его на диск (кеш). true — файл на месте. Бросает, если Drive недоступен. */
  async ensureLocal(id) {
    const e = this.index[id]; if (!e) return false;
    if (e.local !== false) return true;
    if (!e.cold || !this.cold || typeof this.cold.fetch !== 'function') throw new Error('файл на Prizrak-Drive, а сборка не настроена');
    const buf = await this.cold.fetch(e.cold);
    if (!buf || buf.length !== e.bytes) throw new Error('файл с Prizrak-Drive собрался не целиком');
    this._evictUntilFits(buf.length, { strict: false }); // чтение не отказываем: это кеш, уйдёт через N часов
    const path = this._pickPath(); writeFileSync(join(path, id + '.blob'), buf);
    e.path = path; e.local = true; e.la = Date.now(); this._saveIndex();
    return true;
  }
  /** Запомнить, что файл уложен на Drive (локальная копия пока остаётся). */
  markCold(id, cold, { save = true } = {}) { const e = this.index[id]; if (!e) return; e.cold = cold; if (save) this._saveIndex(); }
  /** Убрать локальную копию файла, уложенного на Drive (сам файл остаётся доступен через ensureLocal). */
  dropLocal(id, { save = true } = {}) { const e = this.index[id]; if (!e || !e.cold || e.local === false) return false; e.local = false; if (save) this._saveIndex(); try { rmSync(join(e.path, id + '.blob')); } catch {} return true; } // сперва индекс (с записью о Drive), потом файл: сбой посередине оставит лишний файл, но не потеряет данные
  /** Кандидаты на перенос: локальные, не мелкие, без обращений дольше порога (старые первыми). */
  coldCandidates({ olderThanMs, minBytes = 0, limit = 50 }) {
    const cutoff = Date.now() - olderThanMs; const out = [];
    for (const [id, e] of Object.entries(this.index)) { if (e.local === false || e.bytes < minBytes) continue; if ((e.la || e.at || 0) >= cutoff) continue; out.push({ id, la: e.la || e.at || 0, bytes: e.bytes, cold: !!e.cold }); }
    return out.sort((a, b) => a.la - b.la).slice(0, limit);
  }
  /** 2.1.57: вложения групп, которым пора на Drive: с момента ЗАГРУЗКИ прошло больше срока группы
   *  (daysOf(entry) → 1..7). Размер не важен — уезжает всё. Кеш уже уехавшего файла (его только что
   *  читали) держим сутки после последнего обращения, чтобы не собирать с Drive на каждый просмотр. */
  //  2.1.81 (G6): delayMsOf(entry) → мс после загрузки (часы админа, по умолчанию 1 ч); кеш — cacheGraceMs (6 ч).
  //  2.1.82 (Fox 03.10): all — ВСЕ файлы (личка, группы, каналы, Избранное), не только помеченные комнатой.
  groupDriveCandidates({ daysOf, delayMsOf = null, limit = 200, cacheGraceMs = 24 * 3600e3, now = Date.now(), all = false }) {
    const out = [];
    for (const [id, e] of Object.entries(this.index)) {
      if ((!e.rdd && !all) || e.local === false) continue;
      let delay; if (delayMsOf) { try { delay = Number(delayMsOf(e)); } catch {} }
      if (!(delay > 0)) delay = Math.max(1, Math.min(7, Math.floor(Number(daysOf ? daysOf(e) : 0)) || e.rdd || 7)) * 86400e3;
      if ((e.at || 0) >= now - delay) continue;
      if (e.cold && (e.la || 0) >= now - cacheGraceMs) continue;
      out.push({ id, at: e.at || 0, bytes: e.bytes, cold: !!e.cold });
    }
    return out.sort((a, b) => a.at - b.at).slice(0, limit);
  }
  /** 2.1.57: срок хранения группы действует и на её вложения (как на историю). ttlOf(entry) → сек | Infinity. */
  pruneGroupMedia(ttlOf, now = Date.now()) {
    let n = 0;
    for (const [id, e] of Object.entries(this.index)) {
      if (!e.room) continue;
      let ttl = Infinity; try { ttl = ttlOf(e); } catch {}
      if (isFinite(ttl) && ttl > 0 && (e.at || 0) < now - ttl * 1000) { this._remove(id); n++; }
    }
    if (n) this._saveIndex();
    return n;
  }
  coldStats() { let coldBytes = 0, coldCount = 0, cachedCount = 0; for (const e of Object.values(this.index)) if (e.cold) { coldCount++; coldBytes += e.bytes; if (e.local !== false) cachedCount++; } return { coldBytes, coldCount, cachedCount }; }
  _indexFile() { return join(this.paths[0], 'prizrak-media-index.json'); }
  _loadIndex() { try { if (existsSync(this._indexFile())) this.index = JSON.parse(readFileSync(this._indexFile(), 'utf8')); } catch {} }
  _saveIndex() { try { writeFileSync(this._indexFile(), JSON.stringify(this.index)); } catch {} }

  totalBytes() { return Object.values(this.index).reduce((s, e) => s + (e.local === false ? 0 : e.bytes), 0); }

  // Выбрать путь с наименьшим использованием (балансировка по дискам).
  _pickPath() {
    const usage = Object.fromEntries(this.paths.map((p) => [p, 0]));
    for (const e of Object.values(this.index)) if (e.local !== false && usage[e.path] != null) usage[e.path] += e.bytes;
    return this.paths.reduce((best, p) => (usage[p] < usage[best] ? p : best), this.paths[0]);
  }

  addPath(dir) {
    if (!this.paths.includes(dir)) { mkdirSync(dir, { recursive: true }); this.paths.push(dir); }
    return this.paths.slice();
  }

  // 2.1.57: метка «вложение группы» — `room` (id комнаты) и `rdd` (через сколько дней после загрузки файл
  // обязан уехать на Prizrak-Drive, 1..7). Ставится при загрузке (клиент отправителя знает, куда шлёт) и
  // едет с копией на другие серверы федерации. Контент сервер по-прежнему не видит.
  static tagOf(o) {
    const out = {}; if (!o) return out;
    if (typeof o.room === 'string' && /^![A-Za-z0-9]{4,64}:[A-Za-z0-9.\-]{1,253}$/.test(o.room)) out.room = o.room;
    const d = Math.floor(Number(o.rdd)); if (d >= 1 && d <= 7) out.rdd = d; else if (out.room) out.rdd = 7;
    // 2.1.74 (Fox 29.09): файл ЛИЧКИ помечен парой собеседников [a, b] — сервер сам чистит его по сроку автоудаления
    // этой переписки (dm_retention), вместе с кусками на Prizrak-Drive, даже если оба приложения выключены.
    if (!out.room && Array.isArray(o.dm) && o.dm.length === 2 && o.dm.every((u) => typeof u === 'string' && StorageManager.USER_RE.test(u)) && o.dm[0] !== o.dm[1]) out.dm = [...o.dm].sort();
    return out;
  }
  static get USER_RE() { return /^[A-Za-z0-9._\-]{1,64}:[A-Za-z0-9.\-]{1,253}(:\d{1,5})?$/; }
  /** 2.1.74: файл переслали/сохранили — сроком лички его больше не чистим. */
  keep(id) { const e = this.index[id]; if (!e || e.keep) return false; e.keep = true; this._saveSoon(); return true; }
  /** 2.1.74: файлы личек старше срока автоудаления пары — удалить (Drive-куски — через onColdRemove). ttlOfPair([a,b]) → секунды или Infinity. */
  pruneDmMedia(ttlOfPair, now = Date.now()) {
    let n = 0;
    for (const [id, e] of Object.entries(this.index)) {
      if (!Array.isArray(e.dm) || e.keep || e.room) continue;
      let ttl = Infinity; try { ttl = ttlOfPair(e.dm); } catch {}
      if (isFinite(ttl) && ttl > 0 && (e.at || 0) < now - ttl * 1000) { this._remove(id); n++; }
    }
    if (n) this._saveIndex();
    return n;
  }
  /** Поставить метку группы уже лежащему блобу (копия с другого сервера). */
  tag(id, o) { const e = this.index[id]; const t = StorageManager.tagOf(o); if (!e || !t.rdd) return false; Object.assign(e, t); this._saveSoon(); return true; }
  /** Сохранить блоб (ciphertext — hex). Возвращает id. Соблюдает лимит. */
  put(id, { ciphertext, nonce, mime, room, rdd, dm }) {
    safeId(id);
    const buf = Buffer.from(ciphertext, 'hex');
    if (buf.length > this.maxBytes) throw new Error('Файл больше общего лимита хранилища');
    this._evictUntilFits(buf.length);
    const path = this._pickPath();
    const file = join(path, id + '.blob');
    writeFileSync(file, buf);
    this.index[id] = { path, bytes: buf.length, at: Date.now(), mime, nonce, ...StorageManager.tagOf({ room, rdd, dm }) };
    this._saveIndex();
    return id;
  }
  get(id) {
    const e = this.index[id]; if (!e || e.local === false) return null;
    try { return { ciphertext: readFileSync(join(e.path, id + '.blob')).toString('hex'), nonce: e.nonce, mime: e.mime }; }
    catch { return null; }
  }
  /** Сохранить блоб из буфера (без hex — для больших файлов). */
  putRaw(id, buf, { nonce, mime, room, rdd, dm }) {
    safeId(id);
    if (buf.length > this.maxBytes) throw new Error('Файл больше общего лимита хранилища');
    this._evictUntilFits(buf.length);
    const path = this._pickPath();
    writeFileSync(join(path, id + '.blob'), buf);
    this.index[id] = { path, bytes: buf.length, at: Date.now(), mime, nonce, ...StorageManager.tagOf({ room, rdd, dm }) };
    this._saveIndex();
    return id;
  }
  getRaw(id) { const e = this.index[id]; if (!e || e.local === false) return null; try { return { buffer: readFileSync(join(e.path, id + '.blob')), nonce: e.nonce, mime: e.mime }; } catch { return null; } }
  has(id) { return !!this.index[id]; }
  metaOf(id) { const e = this.index[id]; return e ? { nonce: e.nonce || '', mime: e.mime || '', bytes: e.bytes, room: e.room || null, rdd: e.rdd || 0, dm: e.dm || null, keep: !!e.keep } : null; }
  pathOf(id) { const e = this.index[id]; return e && e.local !== false ? join(e.path, id + '.blob') : null; }
  // Поток чтения блоба (для передачи между серверами без буфера в памяти).
  readStream(id) { const p = this.pathOf(id); return p ? createReadStream(p) : null; }
  // Приём блоба потоком (сервер↔сервер): пишем прямо в файл, не держим 80МБ в памяти.
  async putStream(id, readable, { nonce = '', mime = '' } = {}) {
    safeId(id);
    const path = this._pickPath(); const file = join(path, id + '.blob');
    await new Promise((res, rej) => { const ws = createWriteStream(file); readable.on('error', rej); ws.on('error', rej); ws.on('finish', res); readable.pipe(ws); });
    const bytes = statSync(file).size;
    if (bytes > this.maxBytes) { try { rmSync(file); } catch {} throw new Error('Файл больше общего лимита хранилища'); }
    if (this.totalBytes() + bytes > this.maxBytes && !this._evictUntilFits(bytes, { strict: false })) { try { rmSync(file); } catch {} const err = new Error('Хранилище сервера заполнено'); err.code = 507; err.full = true; throw err; } // 2.1.82: копию не принимаем, ничего не вытесняя
    this.index[id] = { path, bytes, at: Date.now(), mime, nonce };
    this._saveIndex();
    return id;
  }

  // ── Чанковая (частичная) загрузка больших файлов ──────────────────────────
  _tmpDir() { const d = join(this.paths[0], 'tmp'); mkdirSync(d, { recursive: true }); return d; }
  _tmpFile(uploadId) { return join(this._tmpDir(), uploadId.replace(/[^a-f0-9]/gi, '') + '.part'); }
  appendChunk(uploadId, buf) { appendFileSync(this._tmpFile(uploadId), buf); }
  // Волна 2 (26.09): часть по смещению — клиент шлёт части ПАРАЛЛЕЛЬНО (несколько соединений), порядок прихода любой.
  writeChunkAt(uploadId, off, buf) {
    const f = this._tmpFile(uploadId); const fd = openSync(f, existsSync(f) ? 'r+' : 'w');
    try { writeSync(fd, buf, 0, buf.length, off); } finally { closeSync(fd); }
  }
  tmpSize(uploadId) { try { return statSync(this._tmpFile(uploadId)).size; } catch { return 0; } }
  finishUpload(id, uploadId, { nonce, mime, room, rdd, dm }) {
    const f = this._tmpFile(uploadId);
    if (!existsSync(f)) throw new Error('Нет данных загрузки');
    const buf = readFileSync(f);
    try { this.putRaw(id, buf, { nonce, mime, room, rdd, dm }); } finally { try { rmSync(f); } catch {} }
    return id;
  }
  abortUpload(uploadId) { try { rmSync(this._tmpFile(uploadId)); } catch {} }
  _remove(id) {
    const e = this.index[id]; if (!e) return;
    if (e.local !== false) { try { rmSync(join(e.path, id + '.blob')); } catch {} }
    if (e.cold && this.onColdRemove) { try { this.onColdRemove((e.cold.chunks || []).map((c) => c.id), e.cold, id); } catch {} } // 2.1.81: у файла из пачки — cold.pack (пачке отмечается мусор)
    delete this.index[id];
  }
  /** Публичное удаление блоба по id (освобождает место сразу). Идемпотентно. */
  remove(id) { const had = !!this.index[id]; this._remove(id); if (had) this._saveIndex(); return had; }
  // 2.1.82 (Fox 03.10: «потеря недопустима»): при нехватке места НИКОГДА не удаляем файлы — только локальные копии того,
  // что уже лежит на Prizrak-Drive (кеш). Не хватило — новый файл не принимаем («хранилище заполнено»), а холодное
  // хранилище (onPressure) срочно увозит старое на Drive. Раньше вытеснялись самые старые вложения — насовсем.
  _evictUntilFits(incoming, { strict = true } = {}) {
    let total = this.totalBytes();
    if (total + incoming <= this.maxBytes) return true;
    const cached = Object.entries(this.index).filter(([, e]) => e.cold && e.local !== false).sort((a, b) => (a[1].la || a[1].at) - (b[1].la || b[1].at));
    let dropped = 0;
    for (const [id, e] of cached) { if (total + incoming <= this.maxBytes) break; if (this.dropLocal(id, { save: false })) { total -= e.bytes; dropped++; } }
    if (dropped) this._saveIndex();
    if (total + incoming <= this.maxBytes) return true;
    try { if (this.onPressure) this.onPressure(); } catch {}
    if (strict) { const err = new Error('Хранилище сервера заполнено — файл не принят (старые файлы переезжают на Prizrak-Drive, попробуйте позже)'); err.code = 507; err.full = true; throw err; }
    return false;
  }
  /** Удалить блобы старше retentionSeconds. 2.1.81 (G6): файлы комнат живут, сколько журнал комнаты (pruneGroupMedia). */
  pruneOlderThan(retentionSeconds) {
    if (!isFinite(retentionSeconds)) return 0;
    const cutoff = Date.now() - retentionSeconds * 1000; let n = 0;
    for (const [id, e] of Object.entries(this.index)) if (e.at < cutoff && !e.room) { this._remove(id); n++; }
    if (n) this._saveIndex();
    return n;
  }
  setMaxBytes(n) { this.maxBytes = n; this._evictUntilFits(0, { strict: false }); } // 2.1.82: уменьшили лимит — убираем только кеш, файлы не удаляем
  stats() {
    const perPath = Object.fromEntries(this.paths.map((p) => [p, 0]));
    for (const e of Object.values(this.index)) if (e.local !== false && perPath[e.path] != null) perPath[e.path] += e.bytes;
    return { paths: this.paths, maxBytes: this.maxBytes, usedBytes: this.totalBytes(), count: Object.keys(this.index).length, perPath, ...this.coldStats() };
  }
}
