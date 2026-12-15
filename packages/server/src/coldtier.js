// coldtier.js — Prizrak-Drive как второй уровень за homeserver'ом («холодное хранилище»).
// Дизайн: claude/Prizrak-drive-tiering.md (решение Fox 21.09.2026).
//
// Homeserver САМ переносит на флот узлов Prizrak-Drive файлы, к которым давно не обращались (порог задаёт
// админ из приложения), и сам собирает их обратно при первом обращении (см. storage.ensureLocal). Клиенты
// ничего не знают: качают вложение с сервера одним запросом, как раньше.
//   • перенос, не копия: после укладки всех чанков и проверки `have` локальный файл удаляется;
//   • второй слой шифрования — серверный (ChaCha20-Poly1305, ключ из ключа сервера): узел не видит структуру;
//   • свои Prizrak-Drive (несколько) — приоритет первой копии через x-drive-pin (как личный диск Избранного);
//   • удаление сквозное: storage.remove → очередь /drive/delete (владелец srv:<домен>), переживает перезапуск;
//   • узлы (packages/deaddrop) не меняются — только их существующий API: put/get/have/delete/stat/usage.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const CHUNK = 2 * 1024 * 1024;              // 2 МБ — как у клиентского Drive (вёдра узла)
export const COLD_DAYS = [0, 1, 3, 5, 7, 14, 30];  // 0 = выключено
export const COLD_MIN_BYTES_DEFAULT = 256 * 1024;   // мелочь (стикеры, голосовые, превью) не уезжает
// 2.1.81 (G6, Fox 03.10): медиа групп и каналов уезжают на Drive через ЧАСЫ после загрузки (по умолчанию 1 ч),
// прочитанный файл держится в кеше сервера N часов после последнего обращения (по умолчанию 6 ч), мелочь (<256 КБ)
// складывается в пачки ~2 МБ (один чанк на узле; индекс pack/off/len), пачка с мусором >50% пересобирается.
export const GROUP_HOURS = [1, 3, 6, 12, 24];
export const CACHE_HOURS = [1, 3, 6, 12, 24, 48];
export const PACK_SMALL = 256 * 1024;         // файл меньше — в пачку
export const PACK_TARGET = 2 * 1024 * 1024;   // размер пачки
export const PACK_WAIT_MS = 3600e3;           // неполная пачка уезжает, если мелочь ждёт дольше часа
const TICK_MS = 5 * 60 * 1000;                // воркер групп — раз в 5 минут
const ADMIN_EVERY_MS = 15 * 60 * 1000;        // общий порог админа — как раньше, раз в 15 минут
const REPACK_PER_TICK = 2;
const PER_TICK_FILES = 50, PER_TICK_BYTES = 1024 * 1024 * 1024;
const GROUP_PER_TICK_FILES = 150; // 2.1.57: вложения групп — принудительно, отдельной очередью (мелочь тоже)

export function coldKeyFrom(edPriv) { return createHash('sha256').update('prizrak/cold-tier/v1').update(Buffer.from(edPriv)).digest(); }
export function sealChunk(key, plain) { const n = randomBytes(12); const c = createCipheriv('chacha20-poly1305', key, n, { authTagLength: 16 }); const ct = Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]); return { n: n.toString('hex'), ct }; }
export function openChunk(key, nHex, ct) { const d = createDecipheriv('chacha20-poly1305', key, Buffer.from(nHex, 'hex'), { authTagLength: 16 }); d.setAuthTag(ct.subarray(ct.length - 16)); return Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]); }

/**
 * @param {object} o
 * @param {import('./storage.js').StorageManager} o.storage
 * @param {string} o.domain
 * @param {Uint8Array} o.edPriv           — приватный ключ сервера (только для вывода ключа чанков)
 * @param {() => {days:number, minKb:number, drives:Array<{id:string,label?:string}>}} o.getCfg
 * @param {() => string[]} o.fleet        — базовые адреса узлов флота (локальный первым)
 * @param {(pin:string) => Promise<{endpoint:string,nodeId?:string,kind?:string,free?:number}|null>} o.resolvePin
 * @param {(k:string, v?:string) => any} o.meta — store._meta (очередь удаления)
 * @param {(m:string) => void} o.log
 */
export function createColdTier({ storage, domain, edPriv, getCfg, fleet, resolvePin, meta, log = () => {}, fetchImpl = fetch, groupDays = null }) {
  const key = coldKeyFrom(edPriv);
  const owner = 'srv:' + domain;
  const stats = { running: false, lastRun: 0, lastMoved: 0, lastMovedBytes: 0, lastError: null, lastDurationMs: 0, movedTotal: 0, movedBytesTotal: 0, errors: 0, deleteQueue: 0, pending: 0, groupMoved: 0, groupPending: 0, packs: 0, packedFiles: 0, repacked: 0, cacheDropped: 0 };
  // Срок группы для блоба: текущая настройка комнаты (если она у нас), иначе срок, пришедший с файлом.
  let _dMemo = new Map(), _dMemoAt = 0; // срок комнаты — не дёргаем базу на каждый файл (тысячи файлов раз в 5 минут)
  const daysOf = (e) => { if (Date.now() - _dMemoAt > 60000) { _dMemo = new Map(); _dMemoAt = Date.now(); } const k = e && e.room; if (k && _dMemo.has(k)) return _dMemo.get(k) || e.rdd || 7; let d = 0; try { d = groupDays ? groupDays(e) : 0; } catch {} if (k) _dMemo.set(k, d); return d || e.rdd || 7; };
  // 2.1.81: через сколько после загрузки — часы админа (по умолчанию 1 ч), но не позже срока комнаты в днях.
  const delayMsOf = (e) => Math.min(cfg().groupHours * 3600e3, Math.max(1, Math.min(7, Math.floor(Number(daysOf(e))) || 7)) * 86400e3);
  // 2.1.82: на Drive через N часов уезжают ВСЕ медиа (личка, группы, каналы, Избранное), не только файлы комнат.
  const groupCand = (limit) => storage.groupDriveCandidates ? storage.groupDriveCandidates({ daysOf, delayMsOf, limit, cacheGraceMs: cfg().cacheHours * 3600e3, all: cfg().allMedia }) : [];
  let timer = null, rr = 0, lastAdminRun = 0;
  const pinCache = new Map(); // pin → { r, at }

  const delq = () => { try { const v = JSON.parse(meta('cold:delq') || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } };
  const setDelq = (arr) => { try { meta('cold:delq', JSON.stringify(arr)); } catch {} stats.deleteQueue = arr.length; };
  stats.deleteQueue = delq().length;

  const cfg = () => { const c = getCfg() || {}; const days = COLD_DAYS.includes(Number(c.days)) ? Number(c.days) : 0; const minBytes = Math.max(0, Number(c.minKb) > 0 ? Number(c.minKb) * 1024 : COLD_MIN_BYTES_DEFAULT); const drives = Array.isArray(c.drives) ? c.drives.filter((d) => d && /^[0-9a-f]{64}$/i.test(String(d.id))).map((d) => ({ id: String(d.id).toLowerCase(), label: String(d.label || '').slice(0, 60), addedAt: d.addedAt || 0 })) : []; const groupHours = GROUP_HOURS.includes(Number(c.groupHours)) ? Number(c.groupHours) : 1; const cacheHours = CACHE_HOURS.includes(Number(c.cacheHours)) ? Number(c.cacheHours) : 6; return { days, minBytes, drives, groupHours, cacheHours, allMedia: c.allMedia !== false }; };

  async function resolveDrive(id) {
    const c = pinCache.get(id); if (c && Date.now() - c.at < 60000) return c.r;
    let r = null; try { r = await resolvePin(id); } catch {}
    pinCache.set(id, { r, at: Date.now() }); return r;
  }
  /** Свой диск для первой копии: живые по кругу. → { pin (nodeId для заголовка), endpoint } | null */
  async function pickPin() {
    const ds = cfg().drives; if (!ds.length) return null;
    const alive = [];
    for (const d of ds) { const r = await resolveDrive(d.id); if (r && r.endpoint) alive.push({ id: d.id, endpoint: r.endpoint, pin: r.nodeId || d.id, free: r.free || 0 }); }
    if (!alive.length) return null;
    return alive[(rr++) % alive.length];
  }
  const endpoints = (first) => [...new Set([first, ...fleet()].filter(Boolean).map((u) => String(u).replace(/\/+$/, '')))];

  async function putChunk(ct, pin) {
    let lastErr = 'нет узлов';
    for (const ep of endpoints(pin && pin.endpoint)) {
      try {
        const r = await fetchImpl(ep + '/drive/put', { method: 'PUT', body: ct, headers: { 'content-type': 'application/octet-stream', 'x-drive-owner': owner, ...(pin && pin.pin ? { 'x-drive-pin': pin.pin } : {}) }, signal: AbortSignal.timeout(60000) });
        if (!r.ok) { lastErr = `${ep} → ${r.status}`; continue; }
        const j = await r.json(); if (j && j.ok && j.id) return { id: String(j.id), ep };
        lastErr = `${ep} → ответ без id`;
      } catch (e) { lastErr = `${ep} → ${(e && e.message) || e}`; }
    }
    throw new Error('drive put: ' + lastErr);
  }
  async function getChunk(id, preferEp) {
    for (const ep of endpoints(preferEp)) {
      try { const r = await fetchImpl(ep + '/drive/get/' + encodeURIComponent(id), { signal: AbortSignal.timeout(60000) }); if (!r.ok) continue; return Buffer.from(await r.arrayBuffer()); } catch {}
    }
    return null;
  }
  async function haveChunk(id, preferEp) {
    let answered = false;
    for (const ep of endpoints(preferEp)) {
      try { const r = await fetchImpl(ep + '/drive/have/' + encodeURIComponent(id), { signal: AbortSignal.timeout(8000) }); if (!r.ok) continue; const j = await r.json(); answered = true; if (j && j.has) return true; } catch {}
    }
    if (!answered) throw new Error('узлы недоступны');
    return false;
  }

  // ── Пачки мелочи (2.1.81) ───────────────────────────────────────────────────────────────────────────
  // Пачка = склейка мелких файлов (их шифртекст), запечатанная ОДНИМ чанком. У файла в индексе — cold.pack (id пачки),
  // cold.c {id, n} (чанк пачки), off/len. Запись пачки — `_meta cold:pack:<id>` { c, ep, pin, bytes, live{id:[off,len]}, dead },
  // список пачек — `cold:packs`. Чтение тянет пачку целиком (короткий кеш в памяти: соседей обычно смотрят вместе).
  const packKey = (pid) => 'cold:pack:' + pid;
  const packIds = () => { try { const v = JSON.parse(meta('cold:packs') || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } };
  const setPackIds = (arr) => { try { meta('cold:packs', JSON.stringify(arr)); } catch {} stats.packs = arr.length; };
  const packGet = (pid) => { try { return JSON.parse(meta(packKey(pid)) || 'null'); } catch { return null; } };
  const packPut = (pid, rec) => { try { meta(packKey(pid), JSON.stringify(rec)); } catch {} };
  const packDrop = (pid) => { try { meta(packKey(pid), ''); } catch {} setPackIds(packIds().filter((x) => x !== pid)); };
  stats.packs = packIds().length;
  const packCache = new Map(); // chunkId → { buf, at }
  async function packPlain(c, ep) {
    const hit = packCache.get(c.id); if (hit && Date.now() - hit.at < 10 * 60e3) { hit.at = Date.now(); return hit.buf; }
    const ct = await getChunk(c.id, ep); if (!ct) throw new Error('пачка не найдена на Prizrak-Drive');
    let buf; try { buf = openChunk(key, c.n, ct); } catch { throw new Error('пачка не расшифровалась (чужой ключ сервера?)'); }
    packCache.set(c.id, { buf, at: Date.now() });
    if (packCache.size > 4) { const oldest = [...packCache.entries()].sort((a, b) => a[1].at - b[1].at)[0]; packCache.delete(oldest[0]); }
    return buf;
  }
  /** Уложить мелкие файлы одной пачкой: склейка → шифр → put → have → у каждого cold {pack, c, off, len}, локальная копия долой. */
  async function packFiles(ids) {
    const parts = []; let off = 0; const live = {};
    for (const id of ids) {
      const e = storage.index[id]; const path = storage.pathOf(id); if (!e || !path || e.cold) continue;
      let b; try { b = readFileSync(path); } catch { continue; }
      parts.push(b); live[id] = [off, b.length]; off += b.length;
    }
    const members = Object.keys(live); if (!members.length) return 0;
    const pin = await pickPin();
    const { n, ct } = sealChunk(key, Buffer.concat(parts));
    const r = await putChunk(ct, pin);
    if (!(await haveChunk(r.id, r.ep))) throw new Error(`узел не подтвердил пачку ${r.id.slice(0, 12)}…`);
    const pid = 'p' + createHash('sha256').update(r.id).digest('hex').slice(0, 16);
    packPut(pid, { c: { id: r.id, n }, ep: r.ep, pin: pin ? pin.id : null, bytes: off, live, dead: 0, at: Date.now() });
    setPackIds([...new Set([...packIds(), pid])]);
    if (pin) pinAdd(pin.id, [r.id]);
    for (const id of members) { const [o, l] = live[id]; storage.markCold(id, { pack: pid, c: { id: r.id, n }, off: o, len: l, bytes: l, at: Date.now(), pin: pin ? pin.id : null, ep: r.ep }, { save: false }); }
    for (const id of members) storage.dropLocal(id, { save: false });
    storage._saveIndex();
    stats.packedFiles += members.length;
    return members.length;
  }
  /** Файл пачки удалён (storage._remove): отметить мусор; пустая пачка — чанк в очередь удаления. */
  function packRelease(pid, id) {
    const rec = packGet(pid); if (!rec || !rec.live || !rec.live[id]) return;
    rec.dead = (rec.dead || 0) + rec.live[id][1]; delete rec.live[id];
    if (!Object.keys(rec.live).length) { enqueueDelete([rec.c.id]); packDrop(pid); return; }
    packPut(pid, rec);
  }
  /** Пачка с мусором больше половины — живых соседей переложить в новую пачку, старую удалить. */
  async function repack(pid) {
    const rec = packGet(pid); if (!rec) return false;
    const plain = await packPlain(rec.c, rec.ep);
    const ids = Object.keys(rec.live).filter((id) => { const e = storage.index[id]; return e && e.cold && e.cold.pack === pid; });
    if (!ids.length) { enqueueDelete([rec.c.id]); packDrop(pid); return true; }
    const parts = []; let off = 0; const live = {};
    for (const id of ids) { const [o, l] = rec.live[id]; parts.push(plain.subarray(o, o + l)); live[id] = [off, l]; off += l; }
    const pin = await pickPin();
    const { n, ct } = sealChunk(key, Buffer.concat(parts));
    const r = await putChunk(ct, pin);
    if (!(await haveChunk(r.id, r.ep))) throw new Error('узел не подтвердил новую пачку');
    const npid = 'p' + createHash('sha256').update(r.id).digest('hex').slice(0, 16);
    packPut(npid, { c: { id: r.id, n }, ep: r.ep, pin: pin ? pin.id : null, bytes: off, live, dead: 0, at: Date.now() });
    setPackIds([...new Set([...packIds().filter((x) => x !== pid), npid])]);
    if (pin) pinAdd(pin.id, [r.id]);
    for (const id of ids) { const e = storage.index[id]; const [o, l] = live[id]; e.cold = { ...e.cold, pack: npid, c: { id: r.id, n }, off: o, len: l, ep: r.ep, pin: pin ? pin.id : null }; }
    storage._saveIndex();
    enqueueDelete([rec.c.id]); try { meta(packKey(pid), ''); } catch {}
    stats.repacked++;
    return true;
  }

  /** Собрать файл с Drive (для storage.ensureLocal). Параллельно по 4 чанка; из пачки — вырезать свой кусок. */
  async function fetchCold(cold) {
    if (cold && cold.pack && cold.c) { const buf = await packPlain(cold.c, cold.ep); if (cold.off + cold.len > buf.length) throw new Error('пачка короче ожидаемого'); return Buffer.from(buf.subarray(cold.off, cold.off + cold.len)); }
    const chunks = (cold && cold.chunks) || []; const out = new Array(chunks.length); let i = 0; let err = null;
    const worker = async () => { while (i < chunks.length && !err) { const k = i++; const c = chunks[k]; const ct = await getChunk(c.id, cold.ep); if (!ct) { err = new Error(`чанк ${k + 1}/${chunks.length} не найден на Prizrak-Drive`); return; } try { out[k] = openChunk(key, c.n, ct); } catch { err = new Error('чанк не расшифровался (чужой ключ сервера?)'); return; } } };
    await Promise.all(Array.from({ length: Math.min(4, chunks.length) }, worker));
    if (err) throw err;
    return Buffer.concat(out);
  }

  /** Перенести один файл: чанки → шифр → put (свой диск первым) → have → убрать локальную копию. */
  async function moveToCold(id, haveMemo = null) {
    const e = storage.index[id]; if (!e || e.local === false) return false;
    if (e.cold && e.cold.pack && e.cold.c) { // мелочь из пачки, прочитанная (кеш): пачка на месте — просто убрать локальную копию
      const cid = e.cold.c.id; let has = haveMemo && haveMemo.has(cid) ? haveMemo.get(cid) : undefined;
      if (has === undefined) { has = await haveChunk(cid, e.cold.ep); if (haveMemo) haveMemo.set(cid, has); }
      if (has) { storage.dropLocal(id); stats.cacheDropped++; return true; }
      try { packRelease(e.cold.pack, id); } catch {} delete e.cold; // пачки нет — файл уедет заново
      if (e.bytes < PACK_SMALL) return false;
    }
    if (e.cold && e.cold.chunks && e.cold.chunks.length) {
      // Уже лежит на Drive (кеш после чтения) — проверяем, что чанки на месте, и просто убираем локальную копию.
      for (const c of e.cold.chunks) if (!(await haveChunk(c.id, e.cold.ep))) { delete e.cold; break; }
      if (e.cold) { storage.dropLocal(id); stats.cacheDropped++; return true; }
    }
    const path = storage.pathOf(id); if (!path) return false;
    const buf = readFileSync(path);
    const pin = await pickPin();
    const chunks = []; let ep = null;
    for (let off = 0; off < buf.length; off += CHUNK) {
      const { n, ct } = sealChunk(key, buf.subarray(off, Math.min(buf.length, off + CHUNK)));
      const r = await putChunk(ct, pin); chunks.push({ id: r.id, n }); ep = ep || r.ep;
    }
    for (const c of chunks) if (!(await haveChunk(c.id, ep))) throw new Error(`узел не подтвердил чанк ${c.id.slice(0, 12)}…`);
    // Индекс пишется ОДИН раз (в dropLocal): сбой между двумя строками оставит файл на месте — безопасно.
    storage.markCold(id, { chunks, bytes: buf.length, at: Date.now(), pin: pin ? pin.id : null, ep }, { save: false });
    if (pin) pinAdd(pin.id, chunks.map((c) => c.id));
    storage.dropLocal(id);
    return true;
  }

  // Список чанков, которые ОБЯЗАНЫ лежать на своём диске (как pin-list Избранного): диск (приложение
  // Prizrak-Drive) сам забирает свой список с homeserver'а и дотягивает чанки — «узел найдётся сам, а диск
  // сам заберёт ваши файлы». Хранится отдельно от пользовательских pin-list'ов: `_meta cold:pins:<driveId>`.
  const pinKey = (id) => 'cold:pins:' + String(id).toLowerCase();
  function pinList(driveId) { try { const v = JSON.parse(meta(pinKey(driveId)) || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } }
  function pinAdd(driveId, ids) { if (!driveId || !ids || !ids.length) return; const cur = pinList(driveId); const set = new Set(cur); for (const id of ids) set.add(id); const arr = [...set].slice(-200000); try { meta(pinKey(driveId), JSON.stringify(arr)); } catch {} }
  function pinRemove(ids) { if (!ids || !ids.length) return; const rm = new Set(ids); for (const d of cfg().drives) { const cur = pinList(d.id); if (!cur.some((x) => rm.has(x))) continue; try { meta(pinKey(d.id), JSON.stringify(cur.filter((x) => !rm.has(x)))); } catch {} } }
  function pinClear(driveId) { try { meta(pinKey(driveId), ''); meta('cold:pinrep:' + String(driveId).toLowerCase(), ''); } catch {} }
  function pinReport(driveId, rep) { try { meta('cold:pinrep:' + String(driveId).toLowerCase(), JSON.stringify({ have: Math.max(0, Number(rep && rep.have) || 0), node: (rep && rep.node) || null, at: Date.now() })); } catch {} }
  function pinReportOf(driveId) { try { return JSON.parse(meta('cold:pinrep:' + String(driveId).toLowerCase()) || 'null'); } catch { return null; } }

  function enqueueDelete(ids) { if (!ids || !ids.length) return; const q = delq(); for (const id of ids) if (!q.includes(id)) q.push(id); setDelq(q); }
  async function flushDeletes() {
    const q = delq(); if (!q.length) return 0;
    const ids = q.slice(0, 5000); let okAny = false;
    await Promise.all(endpoints(null).map(async (ep) => { try { const r = await fetchImpl(ep + '/drive/delete', { method: 'POST', headers: { 'content-type': 'application/json', 'x-drive-owner': owner }, body: JSON.stringify({ ids }), signal: AbortSignal.timeout(30000) }); if (r.ok) okAny = true; } catch {} }));
    if (okAny) { setDelq(q.slice(ids.length)); pinRemove(ids); }
    return okAny ? ids.length : 0;
  }

  async function run({ force = false } = {}) {
    if (stats.running) return { running: true };
    const c = cfg();
    stats.running = true; const t0 = Date.now(); let moved = 0, movedBytes = 0, failed = 0; stats.lastError = null;
    try {
      // 1) Медиа групп и каналов — ВСЕГДА (не зависит от общего порога админа): «через N часов после загрузки — на Drive».
      //    Крупные — по одному (чанки по 2 МБ); мелочь (<256 КБ) — пачками ~2 МБ; прочитанное (кеш) — локальная копия долой.
      let gMoved = 0; const haveMemo = new Map(); const now = Date.now();
      const all = groupCand(5000);
      const small = all.filter((x) => !x.cold && x.bytes < PACK_SMALL);
      const big = all.filter((x) => x.cold || x.bytes >= PACK_SMALL).slice(0, GROUP_PER_TICK_FILES);
      for (const x of big) {
        if (movedBytes >= PER_TICK_BYTES) break;
        try { if (await moveToCold(x.id, haveMemo)) { moved++; gMoved++; if (!x.cold) movedBytes += x.bytes; } }
        catch (e) { failed++; stats.errors++; stats.lastError = `${x.id.slice(0, 10)}…: ${(e && e.message) || e}`; log('перенос вложения группы не удался: ' + stats.lastError); if (failed >= 3) break; }
      }
      if (small.length && failed < 3) {
        small.sort((a, b) => a.at - b.at);
        const groups = []; let cur = [], sum = 0;
        for (const x of small) { if (sum + x.bytes > PACK_TARGET && cur.length) { groups.push(cur); cur = []; sum = 0; } cur.push(x); sum += x.bytes; }
        // неполная пачка — только если мелочь ждёт дольше часа сверх срока (иначе копим дальше)
        if (cur.length) { const e0 = storage.index[cur[0].id]; if (sum >= PACK_TARGET || force || (e0 && (e0.at || 0) < now - delayMsOf(e0) - PACK_WAIT_MS)) groups.push(cur); }
        for (const g of groups.slice(0, 20)) {
          try { const n = await packFiles(g.map((x) => x.id)); moved += n; gMoved += n; movedBytes += g.reduce((s2, x) => s2 + x.bytes, 0); }
          catch (e) { failed++; stats.errors++; stats.lastError = `пачка: ${(e && e.message) || e}`; log('пачка мелочи не уложилась: ' + stats.lastError); if (failed >= 3) break; }
        }
      }
      stats.groupMoved += gMoved;
      // 1б) Пачки, где мусора больше половины, — пересобрать.
      if (failed < 3) {
        let done = 0;
        for (const pid of packIds()) {
          if (done >= REPACK_PER_TICK) break;
          const rec = packGet(pid); if (!rec) { setPackIds(packIds().filter((x) => x !== pid)); continue; }
          if (!((rec.dead || 0) > (rec.bytes || 0) / 2)) continue;
          try { await repack(pid); done++; } catch (e) { failed++; stats.lastError = `пересборка пачки: ${(e && e.message) || e}`; log(stats.lastError); break; }
        }
      }
      // 1в) 2.1.82: диск сервера почти полон (> 80 %) — увозим самые старые локальные файлы на Drive, не дожидаясь срока
      //     (раньше при нехватке места старые вложения просто удалялись). Кеш уже уехавших убирает сам storage.
      if (failed < 3 && storage.maxBytes && storage.totalBytes() > storage.maxBytes * 0.8) {
        const target = storage.maxBytes * 0.7;
        const old = Object.entries(storage.index).filter(([, e]) => e.local !== false && !e.cold).sort((a, b) => (a[1].at || 0) - (b[1].at || 0));
        for (const [id, e] of old) {
          if (storage.totalBytes() <= target || movedBytes >= PER_TICK_BYTES) break;
          try { if (e.bytes < PACK_SMALL) { if (await packFiles([id])) { moved++; movedBytes += e.bytes; } } else if (await moveToCold(id)) { moved++; movedBytes += e.bytes; } }
          catch (er) { failed++; stats.errors++; stats.lastError = `диск полон, перенос: ${(er && er.message) || er}`; log(stats.lastError); if (failed >= 3) break; }
        }
      }
      // 2) Общий порог админа (всё, к чему давно не обращались) — раз в 15 минут.
      const adminDue = force || Date.now() - lastAdminRun >= ADMIN_EVERY_MS - 1000; if (adminDue) lastAdminRun = Date.now();
      const cand = (c.days && failed < 3 && adminDue) ? storage.coldCandidates({ olderThanMs: c.days * 86400000, minBytes: c.minBytes, limit: PER_TICK_FILES }) : [];
      for (const x of cand) {
        if (movedBytes >= PER_TICK_BYTES) break;
        try { if (await moveToCold(x.id)) { moved++; movedBytes += x.bytes; } }
        catch (e) { failed++; stats.errors++; stats.lastError = `${x.id.slice(0, 10)}…: ${(e && e.message) || e}`; log('перенос не удался: ' + stats.lastError); if (failed >= 3) break; } // флот лёг — не долбим
      }
      try { await flushDeletes(); } catch {}
    } finally {
      stats.running = false; stats.lastRun = Date.now(); stats.lastMoved = moved; stats.lastMovedBytes = movedBytes; stats.movedTotal += moved; stats.movedBytesTotal += movedBytes; stats.lastDurationMs = Date.now() - t0;
      stats.pending = c.days ? storage.coldCandidates({ olderThanMs: c.days * 86400000, minBytes: c.minBytes, limit: 100000 }).length : 0;
      stats.groupPending = groupCand(100000).length;
      if (moved || failed) log(`холодное хранилище: перенесено ${moved} (${(movedBytes / 1048576).toFixed(1)} МБ), ошибок ${failed}, за ${Math.round((Date.now() - t0) / 1000)} с`);
    }
    return { moved, movedBytes, failed, pending: stats.pending, groupPending: stats.groupPending };
  }
  function schedule() { if (timer) clearTimeout(timer); timer = setTimeout(() => { run().catch((e) => log('ошибка: ' + (e && e.message || e))).finally(schedule); }, TICK_MS); timer.unref?.(); }

  /** Состояние своих дисков для панели админа. */
  async function drivesStatus() {
    const ds = cfg().drives; const out = [];
    for (const d of ds) {
      const r = await resolveDrive(d.id);
      const rep = pinReportOf(d.id);
      const row = { id: d.id, label: d.label, addedAt: d.addedAt, online: !!(r && r.endpoint), kind: r ? r.kind || 'node' : null, nodeId: r ? r.nodeId || null : null, free: r ? r.free || 0 : 0, chunks: 0, drives: 0, serverBytes: 0, pinned: pinList(d.id).length, have: rep ? rep.have : null, reportAt: rep ? rep.at : 0 };
      if (row.online) {
        try { const s = await fetchImpl(r.endpoint + '/drive/stat', { signal: AbortSignal.timeout(5000) }); if (s.ok) { const j = await s.json(); row.chunks = Number(j.chunks) || 0; row.drives = Number(j.drives) || 0; if (j.local && j.local.capBytes) { row.capBytes = Number(j.local.capBytes) || 0; row.usedBytes = Number(j.local.usedBytes) || 0; } } } catch {}
        try { const u = await fetchImpl(r.endpoint + '/drive/usage?owner=' + encodeURIComponent(owner), { signal: AbortSignal.timeout(5000) }); if (u.ok) { const j = await u.json(); row.serverBytes = Number(j && j.bytes) || 0; } } catch {}
      }
      out.push(row);
    }
    return out;
  }
  function state() { const c = cfg(); const cs = storage.coldStats(); return { days: c.days, minKb: Math.round(c.minBytes / 1024), drives: c.drives.length, groupHours: c.groupHours, cacheHours: c.cacheHours, groupHoursOpts: GROUP_HOURS, cacheHoursOpts: CACHE_HOURS, hotBytes: storage.totalBytes(), hotCount: Object.values(storage.index).filter((e) => e.local !== false).length, ...cs, ...stats, pending: c.days ? storage.coldCandidates({ olderThanMs: c.days * 86400000, minBytes: c.minBytes, limit: 100000 }).length : 0, nextRun: timer ? Date.now() + TICK_MS : 0 };
  }
  function start() { schedule(); return api; }
  // 2.1.82: storage.onPressure — места нет: прогон вне очереди (не чаще раза в 30 с).
  let _soonT = null; function runSoon() { if (_soonT || !timer) return; _soonT = setTimeout(() => { _soonT = null; run().catch(() => {}); }, 30000); _soonT.unref?.(); }
  function stop() { if (timer) clearTimeout(timer); timer = null; }
  /** Проверка диска перед добавлением: найден ли во флоте, что за он. */
  async function checkDrive(id) {
    pinCache.delete(id); const r = await resolveDrive(id);
    if (!r || !r.endpoint) return { resolved: false };
    const out = { resolved: true, kind: r.kind || 'node', nodeId: r.nodeId || null, free: r.free || 0, chunks: 0, drives: 0 };
    try { const s = await fetchImpl(r.endpoint + '/drive/stat', { signal: AbortSignal.timeout(5000) }); if (s.ok) { const j = await s.json(); out.chunks = Number(j.chunks) || 0; out.drives = Number(j.drives) || 0; } } catch {}
    return out;
  }
  const api = { putChunk, getChunk, haveChunk, run, runSoon, start, stop, state, drivesStatus, checkDrive, fetchCold, enqueueDelete, flushDeletes, moveToCold, pickPin, packFiles, packRelease, repack, packGet, packIds, pinList, pinAdd, pinRemove, pinClear, pinReport, owner, key, CHUNK, _pinCache: pinCache };
  return api;
}
