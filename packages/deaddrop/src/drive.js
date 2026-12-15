// drive.js — Ghost Drive порт узла (Фаза D2). Аддитивно, включается флагом DD_DRIVE=1.
//
// Узел принимает ИСХОДЯЩИЕ соединения воркеров Prizrak-Drive по WS `/drive/v1`
// (воркеры за серым IP — сами звонят сюда). Узел — координатор: раскладывает
// чанки-хранилища по воркерам (HRW), достаёт их обратно, гоняет аудит; воркеры
// только хранят зашифрованные чанки (zero-knowledge). Также рассылает воркерам
// `netstats` (сумма ёмкости/занятости флота) и `stats` (награды 👻; в D2 — 0,
// реальные начисления придут из Банка в D3).
//
// Совместимо с протоколом приложения: см. prizrak-drive/src/protocol.js.

import { WebSocketServer } from 'ws';
import { blake3 } from '@noble/hashes/blake3';
import { bytesToHex } from '@noble/hashes/utils';
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync, readFileSync, unlinkSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { verify, hexToBytes } from './crypto.js';

const enc = new TextEncoder();
const HEX64 = /^[0-9a-f]{64}$/i;
const REQ_TIMEOUT = 15000;
const NETSTATS_MS = 3000;
const HEARTBEAT_MS = 20000;   // пинг воркеров; молчащих дольше 3× — выселяем (иначе zombie-записи)
const STALE_MS = 65000;
const FLEET_GOSSIP_MS = 15000; // как часто обмениваться списком драйвов с пирами-узлами
const FLEET_STALE_MS = 60000;  // запись флота устарела, если не обновлялась дольше
const HEAL_MS = 30000;         // как часто координатор проверяет rf и добирает реплики (когда всё целое)
// 2.1.18 (Fox 18.10: «при отвале диска — перестроение с МАКСИМАЛЬНОЙ скоростью, 36 ч неприемлемо»):
// перестроение идёт пулом. DD_HEAL_PAR — чанков одновременно, DD_HEAL_PER_DRIVE — записей на один драйв разом,
// DD_HEAL_MBPS — общий потолок скорости (0 — без потолка, по умолчанию так), очередь не пуста → следующий проход
// почти сразу (HEAL_FAST_MS). Дефолты резко подняты: 4→32 чанков и 2→8 записей/диск (раньше на это уходили часы).
const HEAL_PAR = Math.max(1, Math.min(256, Number(process.env.DD_HEAL_PAR) || 24));
const HEAL_PER_DRIVE = Math.max(1, Math.min(64, Number(process.env.DD_HEAL_PER_DRIVE) || 4));
const HEAL_BPS = Math.max(0, Number(process.env.DD_HEAL_MBPS ?? 0)) * 1024 * 1024;
// 2.1.23 (Fox 27.11): теперь это ОБЩИЙ потолок памяти под чанки+base64 на ВСЕХ горячих путях — лечение,
// put/coordinate, репликация, приём реплик (раньше бюджет был только у лечения, а всплеск put/приёма раздувал
// JS-heap до 3+ ГБ и бил в лимит 4 ГБ → node::OnFatalError/abort; см. crashes.log 26–27.11). Дефолт поднят
// 96→160 МБ, т.к. бюджет теперь делят все пути; актуальный пик памяти ≈ ×2,37 от этого (buf + base64).
const HEAL_MEM = Math.max(16, Number(process.env.DD_HEAL_MEM_MB ?? process.env.DD_MEM_MB) || 160) * 1024 * 1024;
const HEAL_FAST_MS = 300;
const HEAL_BATCH = 500;        // чанков за один проход (дальше — следующий проход сразу)
// 2.1.11 (как у Ceph: OSD down → out через 10 мин, флаг noout): пропавший драйв сначала ЖДЁМ —
// вдруг это перезагрузка или моргнула связь, — и только потом доливаем копии на другие драйвы.
// Плановое обслуживание (prizrak-drivectl maint on) продлевает ожидание до 24 ч.
const GRACE_MS = Math.max(0, Number(process.env.DD_DRIVE_GRACE_MIN ?? 10)) * 60e3;
const MAINT_MAX_MS = 24 * 3600e3;
const GONE_FORGET_MS = 30 * 86400e3;  // сменённый драйв не вернулся за 30 дней — забываем о нём
// 2.1.18 (Fox 18.10: «диск оффлайн больше часа — сам убирается из списка»): свой отключившийся драйв виден
// в /drive/health этот срок, потом исчезает из списка. Дефолт 1 час; перекрывается drive_offline_sec из админки Банка.
const OWN_DOWN_SHOW_MS = Math.max(60e3, Number(process.env.DD_OWN_DOWN_SHOW_MIN ?? 60) * 60e3);
const HEALTH_CACHE_MS = 5000;

// Маска адреса для публичной статистики: первое число IPv4 (или первая группа IPv6) → XX.
// 81.163.253.127:8820 → XX.163.253.127:8820. Имена хостов не трогаем.
export function maskAddr(a) {
  let s = String(a || '').replace(/^\w+:\/\//, '').replace(/\/.*$/, '').replace(/^::ffff:/i, '');
  if (/^127\.\d+\.\d+\.\d+(:\d+)?$/.test(s) || /^\[?::1\]?(:\d+)?$/.test(s)) return s.replace(/^[^:]*(?=:\d+$)|^[^:]*$|^\[?::1\]?(?=:\d+$)|^\[?::1\]?$/, 'localhost'); // свой компьютер — не тайна
  if (/^\d{1,3}(\.\d{1,3}){3}(:\d+)?$/.test(s)) return s.replace(/^\d{1,3}/, 'XX');
  const m6 = /^\[?([0-9a-f]{1,4})(:[0-9a-f:]*)\]?(:\d+)?$/i.exec(s);
  if (m6 && s.includes(':') && (s.match(/:/g) || []).length >= 2) return s.replace(/^(\[?)[0-9a-f]{1,4}/i, '$1XX');
  return s;
}
// Хэш владельца (prizrakId) — чтобы клиент узнал «свои» драйвы, не публикуя userId в открытую.
export function ownerHash(prizrakId) {
  const id = String(prizrakId || '').trim().toLowerCase(); if (!id) return '';
  return createHash('sha256').update('prizrak/drive-owner/v1:' + id).digest('hex').slice(0, 16);
}

// HRW (rendezvous): для чанка выбираем rf воркеров с наибольшим хэш-весом.
// Детерминированно и равномерно; при уходе воркера переезжает лишь его доля.
function hrwPick(chunkId, driveIds, rf) {
  const scored = driveIds.map((id) => {
    const h = blake3(enc.encode(chunkId + '|' + id));
    let s = 0n;
    for (let i = 0; i < 8; i++) s = (s << 8n) | BigInt(h[i]);
    return { id, s };
  });
  scored.sort((a, b) => (a.s < b.s ? 1 : a.s > b.s ? -1 : 0));
  return scored.slice(0, rf).map((x) => x.id);
}

// Взвешенное рандеву-хеширование: чем больше СВОБОДНОГО места у драйва, тем выше
// шанс быть выбранным (равномерная нагрузка). score = −ln(u)/free — берём rf НАИМЕНЬШИХ.
// Детерминированно по chunkId: при уходе драйва переезжает лишь его доля чанков.
function weightedPick(key, entries, rf) {
  // 2.1.13: один драйв — одно место. Раньше у драйва, подключённого к нескольким узлам, в списке было две записи
  // (своя + из gossip) с почти одинаковым весом → в тройку попадали обе, и чанк получал 2 копии вместо 3.
  const seen = new Set(); entries = entries.filter((e) => e && e.id && !seen.has(e.id) && seen.add(e.id));
  const scored = entries.map(({ id, free }) => {
    const h = blake3(enc.encode(key + '|' + id));
    let s = 0n;
    for (let i = 0; i < 7; i++) s = (s << 8n) | BigInt(h[i]); // 56 бит
    const u = (Number(s) + 1) / 72057594037927936;           // (0,1]
    const w = Math.max(1, Number(free) || 1);                 // вес = свободные байты
    return { id, score: -Math.log(u) / w };
  });
  scored.sort((a, b) => a.score - b.score);
  return scored.slice(0, Math.max(0, rf)).map((x) => x.id);
}

// 2.1.21 (Fox: «4 драйва в одной подсети — рухнет подсеть, пропадут все копии; учесть географию»).
// Зона отказа драйва = домен, который падает целиком. Приоритет источника:
//   1) явная зона, заданная оператором в настройках драйва (знает: «эти — в одной подсети/стойке/городе»);
//   2) из IP подключения — /24 для IPv4, /48 для IPv6 (за одним NAT/подсетью = одна зона, автоматически);
//   3) из endpoint-узла (хотя бы драйвы на разных узлах считаем разными зонами).
function ipZone(a) {
  a = String(a || '').replace(/^::ffff:/i, '').trim();
  if (!a) return '';
  if (a.includes('.')) { const p = a.split('.'); if (p.length === 4) return 'ip4:' + p[0] + '.' + p[1] + '.' + p[2]; }
  if (a.includes(':')) { const p = a.split(':').filter(Boolean); if (p.length) return 'ip6:' + p.slice(0, 3).join(':'); }
  return '';
}
function driveZone(e) {
  if (!e) return '?';
  if (e.zone) return 'z:' + String(e.zone).slice(0, 48);
  const z = ipZone(e.addr); if (z) return z;
  try { return 'ep:' + new URL(e.endpoint).host; } catch { return e.endpoint ? 'ep:' + String(e.endpoint) : '?'; }
}

// Зоно-устойчивый выбор rf драйвов: те же веса HRW (−ln u / free, равномерная загрузка),
// но копии РАЗНОСЯТСЯ по зонам отказа — сперва по одной в каждую зону, лишь затем вторую и т.д.
// base (опц.) — Map(зона→сколько копий уже есть): долив идёт в НЕДОпредставленные зоны, не в переполненные.
// Детерминизм сохраняется (сортировка по HRW-весу), так что раскладка стабильна при уходе драйвов.
function zonedPick(key, entries, rf, base) {
  const seen = new Set(); entries = entries.filter((e) => e && e.id && !seen.has(e.id) && seen.add(e.id));
  rf = Math.max(0, rf | 0); if (!rf || !entries.length) return [];
  const scored = entries.map((e) => {
    const h = blake3(enc.encode(key + '|' + e.id));
    let s = 0n; for (let i = 0; i < 7; i++) s = (s << 8n) | BigInt(h[i]);
    const u = (Number(s) + 1) / 72057594037927936;
    const w = Math.max(1, Number(e.free) || 1);
    return { id: e.id, zone: driveZone(e), score: -Math.log(u) / w };
  });
  scored.sort((a, b) => a.score - b.score);
  const zc = new Map(); if (base) for (const [z, n] of base) zc.set(z, n);
  const chosen = new Set(); const out = [];
  // Поднимаем лимит на зону, пока не наберём rf ИЛИ не разберём все драйвы. Сперва заполняем пустые
  // зоны (cap=1), затем вторую копию в зону и т.д. Потолок cap не фиксируем — иначе при высоком base
  // (много копий уже в одной зоне) и малом rf долив не находил бы кандидатов.
  let maxBase = 0; if (base) for (const n of base.values()) if (n > maxBase) maxBase = n;
  let cap = 1, guard = scored.length + maxBase + rf + 4;
  while (out.length < rf && guard-- > 0) {
    let added = 0;
    for (const x of scored) {
      if (out.length >= rf) break;
      if (chosen.has(x.id)) continue;
      if ((zc.get(x.zone) || 0) >= cap) continue;
      chosen.add(x.id); out.push(x.id); zc.set(x.zone, (zc.get(x.zone) || 0) + 1); added++;
    }
    if (out.length >= rf || chosen.size >= scored.length) break;
    if (!added) cap++;
  }
  return out;
}

export class DriveHub {
  constructor({ server, nodeId = '', version = '', rf = 3, log, localDir = null, localCapBytes = 0,
                publicUrl = '', peers = null, fetchImpl = null, fleet: fleetOpt = null, stateDir = null, graceMs = GRACE_MS } = {}) {
    this.nodeId = nodeId;
    this.version = String(version || '');
    this.rf = Math.max(1, rf | 0);
    this.ownDownShowMs = OWN_DOWN_SHOW_MS; // окно показа своего офлайн-драйва; перекрывается из админки Банка (setOfflineSec)
    this.log = log || (() => {});
    this.workers = new Map(); // driveId → {ws, prizrakId, capacityBytes, usedBytes, chunks, ghosts, lastSeen}
    this.placement = new Map(); // chunkId → Set(driveId)  (локальные реплики этого узла)
    this.pending = new Map(); // key → resolve
    this.rid = 1;
    // ── Флот (кросс-узловое хранилище) ──────────────────────────────────────────
    this.publicUrl = String(publicUrl || '').replace(/\/+$/, '');
    this.peers = typeof peers === 'function' ? peers : () => [];   // () → [endpoint,…] других узлов
    this.fetch = fetchImpl || ((...a) => fetch(...a));
    this.fleet = new Map();   // driveId → {endpoint, cap, used, lastSeen, local}
    this.catalog = new Map(); // chunkId → {size, targets:[driveId]}  (что мы координируем)
    this.fleetEnabled = fleetOpt !== false; // можно выключить для юнит-тестов low-level put
    this.graceMs = Math.max(0, Number(graceMs) || 0);
    this.startedAt = Date.now();
    this._seen = new Map();     // driveId → когда последний раз был живым (для паузы перед лечением)
    this._maint = new Map();    // driveId → до какого времени плановое обслуживание (noout)
    this._own = new Map();      // driveId → {version, cap, used, addr, oh, sharing, lastSeen} — свои драйвы, в т.ч. ушедшие
    this._healing = false; this._healNow = new Set(); this._hlFast = null; this._hlMem = 0;
    this._tm = { read: { n: 0, ms: 0 }, xfer: { n: 0, ms: 0 }, write: { n: 0, ms: 0 } }; this._dspeed = new Map(); this._tkAt = 0; this._tkBytes = 0; this._jsonOnly = new Set(); this._noPull = new Set();
    this._heal24 = [];          // [{t, bytes}] — долитые копии (скорость перестроения)
    this._healDone = 0; this._healBytes = 0;
    this._healthCache = null;
    // Локальное авторитетное хранилище узла: бэкап истории кладётся сюда СРАЗУ и
    // не зависит от того, онлайн ли волонтёрский Prizrak-Drive. Подключённые воркеры
    // получают чанк как дополнительную реплику (best-effort). Контент-адрес = BLAKE3(ct),
    // тот же, что у чанков клиента — совместимо один-в-один.
    this.local = null;
    if (localDir) {
      try {
        mkdirSync(localDir, { recursive: true });
        let bytes = 0, count = 0;
        for (const f of readdirSync(localDir)) {
          if (!/^[0-9a-f]{64}\.bin$/.test(f)) continue;
          try { bytes += statSync(join(localDir, f)).size; count++; } catch {}
        }
        this.local = { dir: localDir, cap: Math.max(0, Math.floor(Number(localCapBytes) || 0)), bytes, count };
        this.log(`[drive] локальное хранилище: ${localDir} (${count} чанк(ов), ${bytes} Б, потолок ${this.local.cap} Б)`);
      } catch (e) { this.log('[drive] локальное хранилище недоступно: ' + (e.message || e)); }
    }
    // Ф2.7: персистентная атрибуция чанков владельцам (рефкаунт) — переживает рестарт, нужна
    // для освобождения места при удалении из Избранного и уборки бесхозных чанков.
    this._attr = { v: 1, chunks: {} };          // chunkId → { size, owners: { owner: refcount } }
    this._byOwner = new Map();                  // owner → байты (производное от _attr)
    this._attrPath = this.local ? join(dirname(this.local.dir), 'drive-attr.json') : null;
    this._attrDirty = false; this._attrT = null;
    this._loadAttr();
    // 2.1.11: каталог «чанк → на каких драйвах лежит» живёт на диске. Раньше он был только в памяти:
    // после рестарта узла (в т.ч. автообновления) координатор забывал раскладку и старые чанки не лечились.
    this._catPath = stateDir ? join(stateDir, 'drive-catalog.json') : (this.local ? join(dirname(this.local.dir), 'drive-catalog.json') : null);
    this._catDirty = false; this._catT = null;
    this._loadCatalog();
    // 2.1.18: rf и окно офлайна «растягиваются» из админки Банка и фиксируются на диске. Банк лёг — работаем
    // с последним сохранённым значением (node.js периодически опрашивает /api/drive/econ и зовёт setRf/setOfflineSec).
    this._econPath = stateDir ? join(stateDir, 'drive-econ.json') : (this.local ? join(dirname(this.local.dir), 'drive-econ.json') : null);
    this._loadEcon();
    this.wss = new WebSocketServer({ server, path: '/drive/v1' });
    this.wss.on('connection', (ws, req) => { ws._addr = this._peerAddr(req); this._onConn(ws); });
    this._ns = setInterval(() => this._broadcast(), NETSTATS_MS);
    if (this._ns.unref) this._ns.unref();
    this._hb = setInterval(() => this._heartbeat(), HEARTBEAT_MS);
    if (this._hb.unref) this._hb.unref();
    if (this.fleetEnabled) {
      this._gs = setInterval(() => this._gossipFleet().catch(() => {}), FLEET_GOSSIP_MS);
      if (this._gs.unref) this._gs.unref();
      this._hl = setInterval(() => this._heal().catch(() => {}), HEAL_MS);
      if (this._hl.unref) this._hl.unref();
    }
  }

  close() {
    clearInterval(this._ns);
    clearInterval(this._hb);
    if (this._gs) clearInterval(this._gs);
    if (this._hl) clearInterval(this._hl);
    if (this._hlFast) clearTimeout(this._hlFast);
    if (this._attrT) { clearTimeout(this._attrT); this._attrT = null; }
    if (this._attrDirty && this._attrPath) { try { writeFileSync(this._attrPath, JSON.stringify(this._attr)); this._attrDirty = false; } catch {} } // Ф2.7: не терять атрибуцию при остановке
    if (this._catT) { clearTimeout(this._catT); this._catT = null; }
    if (this._catDirty) this._writeCatalog();
    try { this.wss.close(); } catch {}
  }

  // ── rf и окно офлайна из админки Банка (2.1.18) ──────────────────────────────
  // Банк (admin.php → /api/drive/econ) — единственный источник правды. Узел тянет значения,
  // фиксирует на диске и применяет ЖИВЬЁМ. rf вырос → сразу добираем копии; rf упал → снимаем лишние
  // (освобождаем место). Банк недоступен → остаёмся на последнем сохранённом значении.
  setRf(n) {
    const rf = Math.max(1, Math.min(10, n | 0));
    if (rf === this.rf) return false;
    this.rf = rf; this._healthCache = null; this._saveEcon();
    this.log(`[drive] rf → ${rf} (из админки Банка); запускаю перестроение немедленно`);
    if (this.fleetEnabled) { if (this._hlFast) clearTimeout(this._hlFast); this._heal().catch(() => {}); } // не ждём 30 с
    return true;
  }
  setOfflineSec(sec) {
    const ms = Math.max(60e3, (Number(sec) || 0) * 1000);
    if (ms === this.ownDownShowMs) return false;
    this.ownDownShowMs = ms; this._healthCache = null; this._saveEcon();
    this.log(`[drive] окно показа офлайн-драйвов → ${Math.round(ms / 60e3)} мин (из админки Банка)`);
    return true;
  }
  /** Применить снимок econ Банка (оба значения разом). Возвращает true, если что-то изменилось. */
  applyEcon({ rf, offlineSec } = {}) {
    let ch = false;
    if (rf != null && Number(rf) >= 1) ch = this.setRf(Number(rf)) || ch;
    if (offlineSec != null && Number(offlineSec) > 0) ch = this.setOfflineSec(Number(offlineSec)) || ch;
    return ch;
  }
  _loadEcon() {
    if (!this._econPath) return;
    try {
      const raw = JSON.parse(readFileSync(this._econPath, 'utf8'));
      if (raw && Number(raw.rf) >= 1) this.rf = Math.max(1, Math.min(10, Number(raw.rf) | 0));
      if (raw && Number(raw.offlineSec) > 0) this.ownDownShowMs = Math.max(60e3, Number(raw.offlineSec) * 1000);
      this.log(`[drive] econ из кэша: rf=${this.rf}, окно офлайна ${Math.round(this.ownDownShowMs / 60e3)} мин`);
    } catch {}
  }
  _saveEcon() {
    if (!this._econPath) return;
    try { mkdirSync(dirname(this._econPath), { recursive: true }); writeFileSync(this._econPath, JSON.stringify({ rf: this.rf, offlineSec: Math.round(this.ownDownShowMs / 1000) })); } catch {}
  }

  // ── локальное контент-адресуемое хранилище (авторитетный держатель) ──────────
  _localPath(id) { return join(this.local.dir, id + '.bin'); }
  _localHas(id) { return !!this.local && existsSync(this._localPath(id)); }
  _localGet(id) { try { return this._localHas(id) ? readFileSync(this._localPath(id)) : null; } catch { return null; } }
  _localPut(id, data) {
    if (!this.local) return false;
    if (bytesToHex(blake3(data)) !== id.toLowerCase()) return false; // целостность
    if (this._localHas(id)) return true;                              // дубль
    if (this.local.cap && this.local.bytes + data.length > this.local.cap) return false; // потолок
    try { writeFileSync(this._localPath(id), data); this.local.bytes += data.length; this.local.count++; return true; }
    catch { return false; }
  }

  // Пинг воркеров и выселение «зомби» (сокет жив по readyState, но приложение ушло).
  _heartbeat() {
    const now = Date.now();
    for (const [id, w] of this.workers) {
      if (w.ws.readyState !== 1) { this.workers.delete(id); continue; }
      if (now - (w.lastSeen || 0) > STALE_MS) {
        this.workers.delete(id);
        try { w.ws.terminate ? w.ws.terminate() : w.ws.close(); } catch {}
        this.log(`[drive] воркер ${id.slice(0, 12)}… выселен (нет ответа ${STALE_MS} мс); всего ${this.workers.size}`);
        continue;
      }
      try { w.ws.ping(); } catch {}
    }
  }

  // ── соединение воркера ──────────────────────────────────────────────────────
  _onConn(ws) {
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let m; try { m = JSON.parse(data.toString()); } catch { return; }
      const w = ws._driveId && this.workers.get(ws._driveId);
      if (w && w.ws === ws) w.lastSeen = Date.now();
      this._onFrame(ws, m);
    });
    ws.on('pong', () => { const w = ws._driveId && this.workers.get(ws._driveId); if (w && w.ws === ws) w.lastSeen = Date.now(); });
    ws.on('close', () => {
      const id = ws._driveId;
      if (id && this.workers.get(id)?.ws === ws) {
        this.workers.delete(id);
        for (const set of this.placement.values()) set.delete(id);
        this.log(`[drive] воркер ${id.slice(0, 12)}… отключился; всего ${this.workers.size}`);
      }
    });
    ws.on('error', () => {});
  }

  _onFrame(ws, m) {
    switch (m.t) {
      case 'hello': return this._hello(ws, m);
      case 'report': {
        const w = this.workers.get(ws._driveId);
        if (w) {
          w.usedBytes = Number(m.bytesStored || 0); w.chunks = Number(m.chunks || 0); if (m.capacityBytes) w.capacityBytes = Number(m.capacityBytes); w.lastSeen = Date.now();
          if (typeof m.sharing === 'boolean') w.sharing = m.sharing;
          if (m.maintUntil != null) this._setMaint(w.driveId, Number(m.maintUntil) || 0);
          this._touchOwn(w);
        }
        return;
      }
      case 'maint': { // 2.1.11: плановое обслуживание от самого драйва (prizrak-drivectl maint on/off)
        const w = this.workers.get(ws._driveId);
        if (w) { this._setMaint(w.driveId, Number(m.until) || 0); this._touchOwn(w); this._send(ws, { t: 'maint-ok', until: this._maint.get(w.driveId) || 0 }); }
        return;
      }
      case 'put-ok': case 'put-err': {
        const key = `put:${ws._driveId}:${m.id}`;
        const p = this.pending.get(key);
        if (p) { this.pending.delete(key); p(m.t === 'put-ok'); }
        return;
      }
      case 'get-res': case 'have-res': case 'audit-res': case 'list-res': case 'pong': {
        const p = this.pending.get(`rid:${m.rid}`);
        if (p) { this.pending.delete(`rid:${m.rid}`); p(m); }
        return;
      }
      case 'del-ok': return; // Ф2.7: подтверждение удаления чанка воркером (fire-and-forget)
    }
  }

  _hello(ws, m) {
    const proto = m.proto || '';
    const driveId = String(m.driveId || '');
    const prizrakId = String(m.prizrakId || '');
    const capGB = Number(m.capacityGB || 0);
    if (!HEX64.test(driveId)) { try { ws.close(); } catch {} return; }
    // Подпись driveId над "proto|driveId|prizrakId|capacityGB" — привязывает награды.
    const payload = `${proto}|${driveId}|${prizrakId}|${capGB}`;
    let ok = false;
    try { ok = verify(hexToBytes(driveId), hexToBytes(m.sig || ''), enc.encode(payload)); } catch {}
    if (!ok) { this._send(ws, { t: 'bye', reason: 'bad-sig' }); try { ws.close(); } catch {} return; }
    ws._driveId = driveId;
    this.workers.set(driveId, {
      ws, driveId, prizrakId,
      capacityBytes: Math.max(0, Math.round(capGB * 1024 * 1024 * 1024)),
      usedBytes: Number(m.bytesStored || 0), chunks: Number(m.chunks || 0), ghosts: 0, lastSeen: Date.now(),
      version: String(m.version || '').slice(0, 32), sharing: m.sharing !== false, addr: ws._addr || '', oh: ownerHash(prizrakId), zone: String(m.zone || '').slice(0, 48),
    });
    if (m.maintUntil != null) this._setMaint(driveId, Number(m.maintUntil) || 0);
    this._touchOwn(this.workers.get(driveId));
    this._seen.set(driveId, Date.now());
    this._send(ws, { t: 'welcome', nodeId: this.nodeId, name: 'prizrak-node', version: this.version, epoch: 1, storage: this._nodeStorage() });
    this.log(`[drive] воркер ${driveId.slice(0, 12)}… prizrakId=${prizrakId || '—'} cap=${capGB}ГБ; всего ${this.workers.size}`);
  }

  _send(ws, obj) { try { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); } catch {} }

  // Хранилище ЭТОГО узла (локальный держатель): выделено и занято — для таблицы в приложении.
  _nodeStorage() {
    return this.local ? { capBytes: this.local.cap, usedBytes: this.local.bytes } : { capBytes: 0, usedBytes: 0 };
  }

  _broadcast() {
    let cap = 0, used = 0;
    for (const w of this.workers.values()) { cap += w.capacityBytes || 0; used += w.usedBytes || 0; }
    const st = this._nodeStorage();
    const ns = { t: 'netstats', totalCapacityBytes: cap, totalUsedBytes: used, drives: this.workers.size,
                 nodeCapBytes: st.capBytes, nodeUsedBytes: st.usedBytes };
    for (const w of this.workers.values()) { this._send(w.ws, ns); this._send(w.ws, { t: 'stats', ghosts: w.ghosts || 0 }); }
  }

  _live() { return [...this.workers.keys()].filter((id) => this.workers.get(id).ws.readyState === 1); }

  // ── API флота (для клиентского пути Ghost Drive, F2, и тестов) ───────────────
  async put(chunkId, data) {
    if (!HEX64.test(chunkId)) return { ok: false, stored: 0, reason: 'bad-id' };
    // 1) локально — авторитетно и мгновенно (бэкап не зависит от онлайна воркеров)
    const local = this._localPut(chunkId, data);
    // 2) реплики на подключённых воркеров (best-effort). Если локально не сохранили —
    //    ждём воркеров (иначе не блокируем клиента на 15 с из-за возможного зомби).
    const ids = this._live();
    const chosen = ids.length ? hrwPick(chunkId, ids, this.rf) : [];
    const commit = (oks) => {
      const stored = chosen.filter((_, i) => oks[i]);
      if (stored.length) {
        let set = this.placement.get(chunkId);
        if (!set) { set = new Set(); this.placement.set(chunkId, set); }
        for (const id of stored) set.add(id);
      }
      return stored;
    };
    if (!local) {
      if (!chosen.length) return { ok: false, stored: 0, reason: 'no-workers' };
      const mem = data.length; await this._memAcquire(mem);            // 2.1.23: бюджет памяти (buf+base64) — защита от OOM
      try {
        const b64 = Buffer.from(data).toString('base64');
        const stored = commit(await Promise.all(chosen.map((id) => this._putOne(id, chunkId, b64))));
        return { ok: stored.length > 0, stored: stored.length, rf: this.rf, local: false, workers: stored };
      } finally { this._memRelease(mem); }
    }
    // локальная копия уже есть — реплики фоном ПОД БЮДЖЕТОМ памяти, клиента не держим
    if (chosen.length) (async () => {
      const mem = data.length; await this._memAcquire(mem);
      try { const b64 = Buffer.from(data).toString('base64'); commit(await Promise.all(chosen.map((id) => this._putOne(id, chunkId, b64)))); }
      catch {} finally { this._memRelease(mem); }
    })();
    return { ok: true, stored: 1, rf: this.rf, local: true, workers: [] };
  }

  _putOne(driveId, id, b64) {
    return new Promise((resolve) => {
      const w = this.workers.get(driveId);
      if (!w || w.ws.readyState !== 1) return resolve(false);
      const key = `put:${driveId}:${id}`;
      const to = setTimeout(() => { this.pending.delete(key); resolve(false); }, REQ_TIMEOUT);
      this.pending.set(key, (ok) => { clearTimeout(to); resolve(ok); });
      this._send(w.ws, { t: 'put', id, data: b64 });
    });
  }

  _reqOne(driveId, type, extra) {
    return new Promise((resolve) => {
      const w = this.workers.get(driveId);
      if (!w || w.ws.readyState !== 1) return resolve(null);
      const rid = this.rid++;
      const to = setTimeout(() => { this.pending.delete(`rid:${rid}`); resolve(null); }, REQ_TIMEOUT);
      this.pending.set(`rid:${rid}`, (m) => { clearTimeout(to); resolve(m); });
      this._send(w.ws, { t: type, rid, ...extra });
    });
  }

  async get(chunkId) {
    const lb = this._localGet(chunkId);        // локальная копия — быстрее и надёжнее
    if (lb) return lb;
    const holders = [...(this.placement.get(chunkId) || [])].filter((id) => this.workers.get(id)?.ws.readyState === 1);
    const list = holders.length ? holders : this._live();
    for (const id of list) {
      const r = await this._reqOne(id, 'get', { id: chunkId });
      if (r && r.data) return Buffer.from(r.data, 'base64');
    }
    return null;
  }

  async have(chunkId) {
    if (this._localHas(chunkId)) return true;
    const holders = [...(this.placement.get(chunkId) || [])].filter((id) => this.workers.get(id)?.ws.readyState === 1);
    if (holders.length) return true;
    for (const id of this._live()) { const r = await this._reqOne(id, 'have', { id: chunkId }); if (r && r.has) return true; }
    return false;
  }

  // Аудит proof-of-storage: BLAKE3 запрошенного среза чанка от держателя.
  async audit(chunkId, offset, len) {
    const holders = [...(this.placement.get(chunkId) || [])].filter((id) => this.workers.get(id)?.ws.readyState === 1);
    for (const id of (holders.length ? holders : this._live())) {
      const r = await this._reqOne(id, 'audit', { id: chunkId, offset, len });
      if (r && r.hash) return { driveId: id, hash: r.hash };
    }
    return null;
  }

  // ── ФЛОТ: кросс-узловое хранилище (rf по разным узлам, место, самолечение) ────

  // Свои живые драйвы как записи флота (со свободным местом).
  _ownDrives() {
    const out = [];
    for (const id of this._live()) {
      const w = this.workers.get(id);
      const cap = w.capacityBytes || 0, used = w.usedBytes || 0;
      const mt = this._maint.get(id) || 0;
      out.push({ driveId: id, cap, used, free: Math.max(0, cap - used), version: w.version || '', addr: w.addr || '', zone: w.zone || '', ...(mt > Date.now() ? { maintUntil: mt } : {}) });
    }
    return out;
  }

  // Снимок ЖИВОГО флота: свои драйвы (всегда свежие) + драйвы пиров из gossip (не устаревшие).
  _fleetEntries() {
    const now = Date.now();
    const out = this._ownDrives().map((d) => ({ id: d.driveId, free: d.free, endpoint: this.publicUrl, local: true, zone: d.zone || '', addr: d.addr || '' }));
    const own = new Set(out.map((e) => e.id)); // 2.1.13: свой драйв, о котором рассказал и сосед, — только своей записью (без дубля)
    for (const [id, e] of this.fleet) {
      if (own.has(id)) continue;
      if (now - (e.lastSeen || 0) > FLEET_STALE_MS) continue;
      out.push({ id, free: Math.max(0, (e.cap || 0) - (e.used || 0)), endpoint: e.endpoint, local: false, zone: e.zone || '', addr: e.addr || '' });
    }
    return out;
  }

  _pruneFleet() {
    const now = Date.now();
    for (const [id, e] of this.fleet) if (now - (e.lastSeen || 0) > FLEET_STALE_MS) this.fleet.delete(id);
    // 2.1.22: _seen/_dspeed росли без границы (запись на КАЖДЫЙ когда-либо виденный драйв — а их сотни-тысячи за долгую
    // работу). Чистим давно не живых (нет ни среди своих воркеров, ни во флоте). Это и подтекающая память за дни аптайма.
    for (const [id, t] of this._seen) if (now - (t || 0) > FLEET_STALE_MS && !this.workers.has(id) && !this.fleet.has(id)) this._seen.delete(id);
    for (const id of [...this._dspeed.keys()]) if (!this.workers.has(id) && !this.fleet.has(id) && !this._seen.has(id)) this._dspeed.delete(id);
    // пометки «пир без /drive/pull|replicate-bin» сбрасываем раз в час (вдруг узел обновился) — и чтобы Set не рос.
    if (!this._capClrAt || now - this._capClrAt > 3600e3) { this._capClrAt = now; this._noPull.clear(); this._jsonOnly.clear(); }
  }

  // Влить список драйвов пира (вызывается и из /drive/gossip, и из ответа на наш gossip).
  ingestGossip(endpoint, drives) {
    endpoint = String(endpoint || '').replace(/\/+$/, '');
    if (!endpoint || endpoint === this.publicUrl) return;
    const now = Date.now();
    for (const d of (drives || [])) {
      if (!HEX64.test(d.driveId || '')) continue;
      this.fleet.set(d.driveId, { endpoint, cap: Number(d.cap) || 0, used: Number(d.used) || 0, lastSeen: now, local: false, version: String(d.version || '').slice(0, 32), zone: String(d.zone || '').slice(0, 48), addr: String(d.addr || '').slice(0, 64) });
      if (d.maintUntil != null) this._setMaint(d.driveId, Number(d.maintUntil) || 0);
      this._seen.set(d.driveId, now);
    }
  }

  // Периодический обмен: шлём пирам свои драйвы, вливаем их.
  async _gossipFleet() {
    const peers = (this.peers() || []).map((p) => String(p).replace(/\/+$/, '')).filter((p) => p && p !== this.publicUrl);
    const mine = { endpoint: this.publicUrl, drives: this._ownDrives() };
    for (const base of peers) {
      try {
        const r = await this.fetch(base + '/drive/gossip', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(mine), signal: AbortSignal.timeout(5000),
        });
        if (!r.ok) continue;
        const j = await r.json();
        if (j && j.endpoint && Array.isArray(j.drives)) this.ingestGossip(j.endpoint, j.drives);
      } catch {}
    }
    this._pruneFleet();
  }

  // Координатор: клиентский PUT приходит сюда. Backstop локально + раскладка по rf драйвам ФЛОТА.
  // pinNodeId (опц.): «личный диск» владельца — если он равен this.nodeId, гарантируем одну
  // реплику на нашем собственном драйве (Ф2.5), а не только по вероятности weightedPick.
  async coordinate(chunkId, data, owner, pinNodeId) {
    if (!HEX64.test(chunkId)) return { ok: false, stored: 0, reason: 'bad-id' };
    const local = this._localPut(chunkId, data); // авторитетная копия + источник для лечения
    const mem = data.length; await this._memAcquire(mem);              // 2.1.23: бюджет памяти (buf+base64) — защита от OOM
    let placed;
    try {
      const b64 = Buffer.from(data).toString('base64');
      placed = await this._placeAcrossFleet(chunkId, b64, data.length, pinNodeId);
    } finally { this._memRelease(mem); }
    if (owner) this._attribute(chunkId, String(owner), data.length); // Ф2.1: учёт места владельца (логический, без ×rf)
    // stored = число долговечных копий: backstop узла (если есть) + реплики на драйвах флота
    const stored = (local ? 1 : 0) + placed.length;
    // pinned=true — личная копия владельца точно осталась на этом узле (свой драйв или backstop).
    const ownIds = (pinNodeId && pinNodeId === this.nodeId) ? new Set(this._ownDrives().map((d) => d.driveId)) : null;
    const pinned = ownIds ? (ownIds.size ? placed.some((id) => ownIds.has(id)) : !!local) : false;
    return { ok: stored > 0, stored, rf: this.rf, local, placed: placed.length, workers: placed, pinned };
  }

  // Разложить чанк на rf драйвов флота (свои → WS put; чужие → POST peer/drive/replicate).
  async _placeAcrossFleet(chunkId, b64, size, pinNodeId) {
    const entries = this._fleetEntries();
    let targets = zonedPick(chunkId, entries, this.rf); // копии — по разным зонам отказа
    // Ф2.5 «личный диск»: этот узел закреплён владельцем → одна реплика гарантированно на нашем
    // собственном драйве (берём с наибольшим свободным местом), остальные rf-1 — по флоту.
    if (pinNodeId && pinNodeId === this.nodeId) {
      const own = this._ownDrives();
      if (own.length && !targets.some((id) => own.some((d) => d.driveId === id))) {
        const pinId = own.slice().sort((a, b) => (b.free || 0) - (a.free || 0))[0].driveId;
        const pinE = entries.find((e) => e.id === pinId); const baseZ = new Map(); if (pinE) baseZ.set(driveZone(pinE), 1);
        const rest = zonedPick(chunkId, entries.filter((e) => e.id !== pinId), Math.max(0, this.rf - 1), baseZ);
        targets = [pinId, ...rest];
      }
    }
    const byId = new Map(entries.map((e) => [e.id, e]));
    const placed = [];
    await Promise.all(targets.map(async (id) => {
      const e = byId.get(id); if (!e) return;
      const ok = e.local ? await this._putOne(id, chunkId, b64)
                         : await this._replicateToPeer(e.endpoint, chunkId, b64, id);
      if (ok) {
        placed.push(id);
        if (e.local) { let set = this.placement.get(chunkId); if (!set) { set = new Set(); this.placement.set(chunkId, set); } set.add(id); }
      }
    }));
    // в каталог — только реально принявшие копию драйвы (раньше писали все выбранные, и провалившийся
    // put выглядел «целой» копией до самого ухода драйва)
    const prev = this.catalog.get(chunkId);
    const tg = [...new Set([...(prev ? prev.targets.filter((t) => byId.has(t)) : []), ...placed])];
    this.catalog.set(chunkId, { size, targets: tg, gone: prev && prev.gone ? prev.gone : {} });
    this._saveCatalog();
    return placed;
  }

  // Переслать чанк на конкретный узел, чтобы тот положил его на СВОЙ драйв.
  async _replicateToPeer(endpoint, id, b64, driveId) {
    // 2.1.16: двоичное тело (−25 % трафика, без base64 на CPU); старый узел ответит 404 — запомним и пойдём JSON'ом
    if (!this._jsonOnly.has(endpoint)) {
      try {
        const r = await this.fetch(endpoint + '/drive/replicate-bin', {
          method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-drive-chunk': id, ...(driveId ? { 'x-drive-target': driveId } : {}) },
          body: Buffer.from(b64, 'base64'), signal: AbortSignal.timeout(REQ_TIMEOUT),
        });
        if (r.status === 404) this._jsonOnly.add(endpoint);
        else { if (!r.ok) return false; const j = await r.json(); return !!(j && j.ok); }
      } catch { return false; }
    }
    try {
      const r = await this.fetch(endpoint + '/drive/replicate', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id, data: b64, driveId }), signal: AbortSignal.timeout(REQ_TIMEOUT),
      });
      if (!r.ok) return false;
      const j = await r.json(); return !!(j && j.ok);
    } catch { return false; }
  }

  // Приём реплики от другого узла: кладём на указанный (или лучший свой) драйв.
  async acceptReplica(id, data, driveId) {
    if (!HEX64.test(id)) return { ok: false, reason: 'bad-id' };
    if (bytesToHex(blake3(data)) !== id.toLowerCase()) return { ok: false, reason: 'hash' };
    const mem = data.length; await this._memAcquire(mem);              // 2.1.23: бюджет памяти (buf+base64) — защита от OOM
    try {
      const b64 = Buffer.from(data).toString('base64');
      const record = (drv) => { let set = this.placement.get(id); if (!set) { set = new Set(); this.placement.set(id, set); } set.add(drv); };
      if (driveId && this.workers.get(driveId)?.ws.readyState === 1) {
        if (await this._putOne(driveId, id, b64)) { record(driveId); return { ok: true, driveId }; }
      }
      for (const cand of weightedPick(id, this._ownDrives().map((d) => ({ id: d.driveId, free: d.free })), 1)) {
        if (await this._putOne(cand, id, b64)) { record(cand); return { ok: true, driveId: cand }; }
      }
      return { ok: false, reason: 'no-local-drive' };
    } finally { this._memRelease(mem); }
  }

  // ── Самолечение (2.1.11) ─────────────────────────────────────────────────────
  // По каждому координируемому чанку:
  //  • драйв пропал недавно (< graceMs) или на плановом обслуживании — ЖДЁМ, копии не льём;
  //  • ждать больше нечего — доливаем недостающие копии на другие драйвы. Источник — backstop узла,
  //    а если его нет — ЛЮБАЯ живая копия (свой драйв по WS или драйв пира через /drive/get);
  //  • сменённый драйв вернулся: копий уже хватает — снимаем с него лишнюю, не хватает — берём обратно.
  _inGrace(id, now = Date.now()) {
    if ((this._maint.get(id) || 0) > now) return true;
    const seen = this._seen.get(id);
    return seen != null && now - seen < this.graceMs;
  }
  async _sourceChunk(chunkId, liveTargets, byId) {
    const lb = this._localGet(chunkId); if (lb) return lb;
    const order = [...liveTargets].sort((a, b) => ((this._dspeed.get(a) || {}).fail || 0) - ((this._dspeed.get(b) || {}).fail || 0)); // 2.1.16: отваливающиеся — последними
    for (const id of order) {
      const e = byId.get(id); if (!e) continue;
      let buf = null;
      if (e.local) { const r = await this._reqOne(id, 'get', { id: chunkId }); if (r && r.data) buf = Buffer.from(r.data, 'base64'); }
      else {
        try { const r = await this.fetch(e.endpoint + '/drive/get/' + chunkId, { signal: AbortSignal.timeout(REQ_TIMEOUT) }); if (r.ok) buf = Buffer.from(await r.arrayBuffer()); } catch {}
      }
      if (buf && buf.length && bytesToHex(blake3(buf)) === chunkId.toLowerCase()) return buf;
    }
    return null;
  }
  // 2.1.21: ноды-источники (с живой копией) для прямого pull. Свои копии доступны через наш /drive/get. Перемешиваем —
  // чтобы разные цели тянули с разных источников (распределение чтения по сотням нод).
  _sourceNodeUrls(liveT, byId) {
    const urls = new Set(); let hasLocal = false;
    for (const id of liveT) { const e = byId.get(id); if (!e) continue; if (e.local) hasLocal = true; else if (e.endpoint) urls.add(e.endpoint); }
    if (hasLocal && this.publicUrl) urls.add(this.publicUrl);
    const arr = [...urls];
    for (let i = arr.length - 1; i > 0; i--) { const j = (Math.random() * (i + 1)) | 0; const t = arr[i]; arr[i] = arr[j]; arr[j] = t; }
    return arr;
  }
  // Командуем удалённой ноде забрать чанк НАПРЯМУЮ у источника (байты мимо нас). {ok,bytes} | {ok:false} | null (нет /drive/pull → relay).
  async _pullOnPeer(endpoint, id, from, driveId) {
    if (this._noPull.has(endpoint)) return null;
    try {
      const r = await this.fetch(endpoint + '/drive/pull', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id, from, driveId }), signal: AbortSignal.timeout(REQ_TIMEOUT * 2),
      });
      if (r.status === 404) { this._noPull.add(endpoint); return null; }
      if (!r.ok) return { ok: false };
      return await r.json().catch(() => ({ ok: false }));
    } catch { return { ok: false }; }
  }
  // По команде координатора: забрать чанк у одной из нод-источников и положить на свой драйв (прямой перелив источник→мы).
  async pullReplica(id, from, driveId) {
    const lb = this._localGet(id);
    if (lb && lb.length && bytesToHex(blake3(lb)).toLowerCase() === String(id).toLowerCase()) { const r = await this.acceptReplica(id, lb, driveId); return { ...(r || {}), bytes: lb.length }; }
    for (const url0 of (Array.isArray(from) ? from : []).slice(0, 8)) {
      const url = String(url0 || '').replace(/\/$/, ''); if (!url || url === this.publicUrl) continue;
      try {
        const r = await this.fetch(url + '/drive/get/' + id, { signal: AbortSignal.timeout(REQ_TIMEOUT) });
        if (!r.ok) continue;
        const buf = Buffer.from(await r.arrayBuffer());
        if (!buf.length || bytesToHex(blake3(buf)).toLowerCase() !== String(id).toLowerCase()) continue;
        const acc = await this.acceptReplica(id, buf, driveId);
        if (acc && acc.ok) return { ok: true, bytes: buf.length };
      } catch {}
    }
    return { ok: false, reason: 'no-source' };
  }
  async _dropReplica(id, chunkId, byId) {
    const e = byId.get(id); if (!e) return;
    if (e.local) { this._delOne(id, chunkId); const set = this.placement.get(chunkId); if (set) set.delete(id); }
    else await this._deleteReplicaOnPeer(e.endpoint, chunkId, id);
  }
  // 2.1.16 (Fox 04.10: «доливать 3–4 копии одновременно, с ограничением; очередь не пуста — следующий проход сразу»).
  // Проход: планируем, кому чего не хватает, и льём копии ПУЛОМ (HEAL_PAR потоков, не больше HEAL_PER_DRIVE одновременных
  // записей на один драйв, общий потолок скорости HEAL_BPS). Остались недолитые — следующий проход через HEAL_FAST_MS,
  // а не через 30 с. Замер времени шагов (чтение источника / передача / запись) — в /drive/health.recovery.timing.
  async _heal() {
    if (this._healing || !this.catalog.size) return;
    this._healing = true;
    let more = false;
    try {
      const now = Date.now();
      const entries = this._fleetEntries();
      const live = new Set(entries.map((e) => e.id));
      for (const id of live) this._seen.set(id, now);
      const byId = new Map(entries.map((e) => [e.id, e]));
      let changed = false;
      const jobs = []; // {chunkId, rec, liveT, due, picks}
      for (const [chunkId, rec] of this.catalog) {
        if (!rec.gone) rec.gone = {};
        let liveT = rec.targets.filter((id) => live.has(id));
        // 1) вернувшиеся сменённые драйвы
        for (const [id, since] of Object.entries(rec.gone)) {
          if (live.has(id)) {
            if (liveT.length >= this.rf) await this._dropReplica(id, chunkId, byId);
            else if (!rec.targets.includes(id)) { rec.targets.push(id); liveT.push(id); }
            delete rec.gone[id]; changed = true;
          } else if (now - since > GONE_FORGET_MS) { delete rec.gone[id]; changed = true; }
        }
        const missing = rec.targets.filter((id) => !live.has(id));
        if (liveT.length >= this.rf) {
          if (missing.length) { for (const id of missing) rec.gone[id] = now; rec.targets = liveT; changed = true; }
          // 2.1.18: rf уменьшили в админке Банка → снять лишние копии и освободить место на драйвах.
          // Оставляем rf «лучших» живых (по свободному месту, детерминированно), остальные удаляем.
          if (liveT.length > this.rf) {
            const keep = new Set(zonedPick(chunkId, entries.filter((e) => liveT.includes(e.id)), this.rf)); // оставляем rf с максимальным разносом по зонам
            const drop = liveT.filter((id) => !keep.has(id));
            for (const id of drop) await this._dropReplica(id, chunkId, byId);
            rec.targets = rec.targets.filter((id) => !drop.includes(id));
            changed = true;
            if (drop.length) this.log(`[drive] rf↓: снял ${drop.length} лишн. копи(й) ${chunkId.slice(0, 12)}… (теперь ${this.rf})`);
          }
          continue;
        }
        const waiting = missing.filter((id) => this._inGrace(id, now));
        const due = missing.filter((id) => !waiting.includes(id));
        const keep = [...liveT, ...waiting];
        const need = this.rf - keep.length;
        if (need <= 0) continue;                       // все пропавшие ещё в паузе — ждём
        const exclude = new Set([...rec.targets, ...Object.keys(rec.gone)]);
        const baseZ = new Map(); for (const tid of keep) { const te = byId.get(tid); if (te) { const z = driveZone(te); baseZ.set(z, (baseZ.get(z) || 0) + 1); } } // уже живые/ждущие копии — по зонам
        const picks = zonedPick(chunkId, entries.filter((e) => !exclude.has(e.id)), need, baseZ); // долив — в НЕДОпредставленные зоны
        if (!picks.length) continue;                   // некуда лить — ждём новых драйвов
        jobs.push({ chunkId, rec, liveT, due, picks });
      }
      if (jobs.length) {
        jobs.sort((a, b) => a.liveT.length - b.liveT.length); // 2.1.21: сперва самое рисковое — у кого меньше всего живых копий
        const batch = jobs.slice(0, HEAL_BATCH); more = jobs.length > batch.length;
        const perDrive = new Map(); const self = this;
        const canDrive = (id) => (perDrive.get(id) || 0) < HEAL_PER_DRIVE;
        const take = (id, d) => perDrive.set(id, (perDrive.get(id) || 0) + d);
        let next = 0; const inFlight = new Set();
        const runOne = async (j) => {
          const { chunkId, rec, liveT, due, picks } = j;
          for (const id of picks) take(id, 1);
          this._healNow.add(chunkId);
          const t0 = Date.now();
          let memHeld = 0;
          try {
            const placed = [];
            const sources = this._sourceNodeUrls(liveT, byId);               // ноды-источники с живой копией (для прямого pull)
            const localPicks = picks.filter((id) => byId.get(id)?.local);
            const remotePicks = picks.filter((id) => { const e = byId.get(id); return e && !e.local; });
            const relayPicks = [];
            // ── 1) удалённые цели: ПРЯМОЙ pull — целевая нода сама тянет чанк у источника МИМО оркестратора.
            //     Так сотни/тысячи нод переливают параллельно, а не через одну трубу. Оркестратор шлёт лишь команду. ──
            await Promise.all(remotePicks.map(async (id) => {
              const e = byId.get(id); if (!e) return;
              if (!sources.length || this._noPull.has(e.endpoint)) { relayPicks.push(id); return; }
              const ts = Date.now();
              const pr = await this._pullOnPeer(e.endpoint, chunkId, sources, id);
              if (pr === null) { relayPicks.push(id); return; }              // старый узел без /drive/pull → откат на relay
              const dt = Date.now() - ts; this._tm.xfer.n++; this._tm.xfer.ms += dt;
              const ok = !!(pr && pr.ok); const bytes = (pr && pr.bytes) || 0;
              this._noteDriveSpeed(id, ok ? bytes : 0, dt, ok);
              if (ok) { placed.push(id); if (bytes) { this._heal24.push({ t: Date.now(), bytes }); this._healBytes += bytes; } this._healDone++; }
            }));
            // ── 2) локальные цели + откат-relay (старые узлы): нужен буфер у себя — читаем копию и толкаем ──
            if (localPicks.length || relayPicks.length) {
              const buf = await this._sourceChunk(chunkId, liveT, byId);
              const t1 = Date.now(); this._tm.read.n++; this._tm.read.ms += t1 - t0;
              if (buf) {
                memHeld = buf.length; await this._memAcquire(memHeld); // 2.1.20: бюджет памяти (защита от OOM)
                await this._throttle(buf.length * (localPicks.length + relayPicks.length));
                const b64 = buf.toString('base64');
                await Promise.all([...localPicks, ...relayPicks].map(async (id) => {
                  const e = byId.get(id); if (!e) return;
                  const ts = Date.now();
                  const ok = e.local ? await this._putOne(id, chunkId, b64) : await this._replicateToPeer(e.endpoint, chunkId, b64, id);
                  const dt = Date.now() - ts; const k = e.local ? 'write' : 'xfer'; this._tm[k].n++; this._tm[k].ms += dt;
                  this._noteDriveSpeed(id, ok ? buf.length : 0, dt, ok);
                  if (ok) {
                    placed.push(id);
                    if (e.local) { let set = this.placement.get(chunkId); if (!set) { set = new Set(); this.placement.set(chunkId, set); } set.add(id); }
                    this._heal24.push({ t: Date.now(), bytes: buf.length }); this._healDone++; this._healBytes += buf.length;
                  }
                }));
              }
            }
            if (placed.length) {
              for (const id of due.slice(0, placed.length)) rec.gone[id] = Date.now();   // заменённые — в «ушедшие»
              const replaced = new Set(due.slice(0, placed.length));
              rec.targets = [...rec.targets.filter((id) => !replaced.has(id)), ...placed];
              changed = true;
              this.log(`[drive] heal ${chunkId.slice(0, 12)}… копий ${liveT.length}→${liveT.length + placed.length}/${this.rf}`);
            } else more = true;
          } finally { if (memHeld) this._memRelease(memHeld); this._healNow.delete(chunkId); for (const id of picks) take(id, -1); }
        };
        // пул: не больше HEAL_PAR чанков разом и не больше HEAL_PER_DRIVE записей на драйв
        await new Promise((resolve) => {
          const pump = () => {
            try {
              while (inFlight.size < HEAL_PAR && next < batch.length) {
                // ищем первую работу, чьи драйвы не заняты; нет такой — ждём освобождения
                let k = -1; for (let i = next; i < batch.length && i < next + HEAL_PAR * 4; i++) { if (batch[i] && batch[i].picks.every(canDrive)) { k = i; break; } }
                if (k < 0) { if (!inFlight.size) { next++; continue; } break; } // всё занято — ждём; совсем некуда — пропускаем
                const j = batch[k]; batch[k] = batch[next]; batch[next] = j; next++;
                // 2.1.19: и runOne, и pump внутри .then обёрнуты — синхронный бросок pump больше не даёт
                // неперехваченный rejection (краш main-процесса узла). При сбое — лог и аккуратное завершение прохода.
                const pr = runOne(j).catch(() => {}).then(() => { inFlight.delete(pr); pump(); });
                inFlight.add(pr);
              }
              if (!inFlight.size && next >= batch.length) resolve();
            } catch (e) { try { this.log('[drive] heal pump err: ' + (e && e.message)); } catch {} if (!inFlight.size) { try { resolve(); } catch {} } }
          };
          pump();
        });
        if (changed) this._saveCatalog();
      }
      const cut = Date.now() - 24 * 3600e3; while (this._heal24.length && this._heal24[0].t < cut) this._heal24.shift();
      if (this._heal24.length > 50000) this._heal24.splice(0, this._heal24.length - 50000); // 2.1.20: жёсткий потолок (защита от роста памяти при непрерывном лечении)
      if (changed) this._saveCatalog();
    } finally {
      this._healing = false; this._healNow.clear();
      if (more && this.fleetEnabled) { clearTimeout(this._hlFast); this._hlFast = setTimeout(() => this._heal().catch(() => {}), HEAL_FAST_MS); if (this._hlFast.unref) this._hlFast.unref(); }
    }
  }
  // 2.1.20: бюджет памяти лечения. buf + его base64 (~2,37× buf) держатся в памяти, пока копия льётся; без потолка
  // 32 параллельных чанка по 16 МБ давали пик >1 ГБ и OOM в сборщике мусора V8 (фатально, uncaughtException не ловит).
  async _memAcquire(bytes) {
    if (!(bytes > 0) || bytes >= HEAL_MEM) return; // один чанк крупнее всего бюджета — пускаем в одиночку, не блокируя навсегда
    let waited = 0;
    while ((this._hlMem || 0) + bytes > HEAL_MEM && waited < 60000) { await new Promise((r) => setTimeout(r, 25)); waited += 25; }
    this._hlMem = (this._hlMem || 0) + bytes;
  }
  _memRelease(bytes) { this._hlMem = Math.max(0, (this._hlMem || 0) - bytes); }

  /** Общий потолок скорости перестроения (HEAL_BPS байт/с): перед отправкой ждём, если за секунду уже налили лимит. */
  async _throttle(bytes) {
    if (!HEAL_BPS) return;
    const now = Date.now();
    if (now - this._tkAt >= 1000) { this._tkAt = now; this._tkBytes = 0; }
    this._tkBytes += bytes;
    if (this._tkBytes > HEAL_BPS) { const wait = Math.min(2000, Math.ceil((this._tkBytes - HEAL_BPS) / HEAL_BPS * 1000)); await new Promise((r) => setTimeout(r, wait)); this._tkAt = Date.now(); this._tkBytes = 0; }
  }
  /** Скорость и надёжность каждого драйва-приёмника (скользящее среднее) — для /drive/health и выбора источника. */
  _noteDriveSpeed(id, bytes, ms, ok) {
    let d = this._dspeed.get(id); if (!d) { d = { bps: 0, n: 0, fail: 0 }; this._dspeed.set(id, d); }
    d.n++; if (!ok) { d.fail++; return; }
    const bps = ms > 0 ? bytes / (ms / 1000) : 0; d.bps = d.bps ? Math.round(d.bps * 0.7 + bps * 0.3) : Math.round(bps);
  }

  _loadCatalog() {
    if (!this._catPath) return;
    let raw; try { raw = JSON.parse(readFileSync(this._catPath, 'utf8')); } catch { return; }
    if (!raw || raw.v !== 2 || !Array.isArray(raw.d) || !raw.c) return;
    const now = Date.now();
    for (const [id, v] of Object.entries(raw.c)) {
      if (!HEX64.test(id) || !Array.isArray(v)) continue;
      const targets = (v[1] || []).map((i) => raw.d[i]).filter(Boolean);
      const gone = {}; for (const [i, t] of Object.entries(v[2] || {})) if (raw.d[i]) gone[raw.d[i]] = Number(t) || now;
      this.catalog.set(id, { size: Number(v[0]) || 0, targets, gone });
      for (const t of targets) if (!this._seen.has(t)) this._seen.set(t, now); // после рестарта — пауза для всех
    }
    this.log(`[drive] каталог загружен: ${this.catalog.size} чанк(ов)`);
  }
  _writeCatalog() {
    if (!this._catPath) return;
    const d = [], ix = new Map(); const I = (id) => { let i = ix.get(id); if (i == null) { i = d.length; d.push(id); ix.set(id, i); } return i; };
    const c = {};
    for (const [id, r] of this.catalog) {
      const g = {}; for (const [gid, t] of Object.entries(r.gone || {})) g[I(gid)] = t;
      c[id] = [r.size || 0, r.targets.map(I), g];
    }
    try { mkdirSync(dirname(this._catPath), { recursive: true }); writeFileSync(this._catPath + '.tmp', JSON.stringify({ v: 2, d, c })); renameSync(this._catPath + '.tmp', this._catPath); this._catDirty = false; } catch (e) { this.log('[drive] каталог не записан: ' + (e.message || e)); }
  }
  _saveCatalog() {
    if (!this._catPath) return;
    this._catDirty = true;
    if (this._catT) return;
    this._catT = setTimeout(() => { this._catT = null; if (this._catDirty) this._writeCatalog(); }, 2000);
    if (this._catT.unref) this._catT.unref();
  }

  // ── плановое обслуживание и свои драйвы ─────────────────────────────────────
  _setMaint(id, until) {
    const now = Date.now();
    if (!until || until <= now) { this._maint.delete(id); return; }
    this._maint.set(id, Math.min(until, now + MAINT_MAX_MS));
  }
  _touchOwn(w) {
    if (!w) return;
    this._own.set(w.driveId, { version: w.version || '', cap: w.capacityBytes || 0, used: w.usedBytes || 0, addr: w.addr || '', oh: w.oh || '', sharing: w.sharing !== false, lastSeen: Date.now() });
  }
  _peerAddr(req) {
    try {
      const xf = req && req.headers && (req.headers['x-forwarded-for'] || req.headers['x-real-ip']);
      const a = xf ? String(xf).split(',')[0].trim() : (req && req.socket && req.socket.remoteAddress) || '';
      return String(a).replace(/^::ffff:/i, '');
    } catch { return ''; }
  }

  // ── /drive/health (2.1.11) — состояние как у Ceph: драйвы up/down, чанки по копиям, перестроение ──
  // Публично, но без чувствительного: id драйвов укорочены, адреса замаскированы (XX.x.x.x),
  // владелец — только хэш (клиент сверяет со своим, userId не светится).
  health() {
    const now = Date.now();
    if (this._healthCache && now - this._healthCache.at < HEALTH_CACHE_MS) return this._healthCache.data;
    const entries = this._fleetEntries();
    const live = new Set(entries.map((e) => e.id));
    const zoneById = new Map(entries.map((e) => [e.id, driveZone(e)]));
    const fleetZones = new Set(zoneById.values()); // сколько различных зон отказа сейчас во флоте
    let singleZone = 0; // чанки, у которых ВСЕ живые копии в одной зоне (риск: рухнет зона — пропадёт чанк)
    const c = { total: 0, clean: 0, waiting: 0, degraded: 0, recovering: 0, lost: 0 };
    for (const [chunkId, rec] of this.catalog) {
      c.total++;
      const liveIds = rec.targets.filter((id) => live.has(id));
      if (fleetZones.size > 1 && liveIds.length >= 2) { const zs = new Set(liveIds.map((id) => zoneById.get(id))); if (zs.size === 1) singleZone++; }
      if (this._healNow.has(chunkId)) { c.recovering++; continue; }
      const liveN = liveIds.length;
      if (liveN >= this.rf) { c.clean++; continue; }
      const missing = rec.targets.filter((id) => !live.has(id));
      if (liveN === 0 && !this._localHas(chunkId) && !missing.some((id) => this._inGrace(id, now))) { c.lost++; continue; }
      if (missing.length && missing.every((id) => this._inGrace(id, now)) && liveN + missing.length >= this.rf) c.waiting++;
      else c.degraded++;
    }
    const drives = [];
    for (const [id, o] of this._own) {
      const w = this.workers.get(id); const up = !!(w && w.ws.readyState === 1);
      if (!up && now - (o.lastSeen || 0) > this.ownDownShowMs) { this._own.delete(id); continue; }
      const mt = this._maint.get(id) || 0;
      drives.push({ id: id.slice(0, 16), up, sharing: up ? (w.sharing !== false) : !!o.sharing, maint: mt > now, maintUntil: mt > now ? mt : 0,
        version: (w && w.version) || o.version || '', cap: (w && w.capacityBytes) || o.cap || 0, used: (w && w.usedBytes) || o.used || 0,
        addr: maskAddr((w && w.addr) || o.addr), oh: (w && w.oh) || o.oh || '', lastSeen: up ? now : o.lastSeen || 0, healBps: (this._dspeed.get(id) || {}).bps || 0, healFail: (this._dspeed.get(id) || {}).fail || 0 });
    }
    const minute = now - 60e3; let b60 = 0; for (const x of this._heal24) if (x.t >= minute) b60 += x.bytes;
    const data = {
      ok: true, v: 1, at: now, nodeId: this.nodeId.slice(0, 16), version: this.version, rf: this.rf, graceMin: Math.round(this.graceMs / 60e3), offlineMin: Math.round(this.ownDownShowMs / 60e3),
      node: { addr: maskAddr(this.publicUrl), uptimeSec: Math.round((now - this.startedAt) / 1000), storage: this._nodeStorage() },
      chunks: c,
      recovery: { active: this._healNow.size > 0 || c.recovering > 0, queue: c.degraded, inFlight: this._healNow.size, parallel: HEAL_PAR, perDrive: HEAL_PER_DRIVE, limitBps: HEAL_BPS, doneTotal: this._healDone, bytesTotal: this._healBytes, bytesPerSec: Math.round(b60 / 60), done24h: this._heal24.length,
        timing: Object.fromEntries(Object.entries(this._tm).map(([k, v]) => [k, { n: v.n, avgMs: v.n ? Math.round(v.ms / v.n) : 0 }])) },
      drives, fleetDrives: entries.length,
      geo: { zones: fleetZones.size, singleZone }, // 2.1.21: гео-разнос — зон во флоте и чанков с риском одной зоны
    };
    this._healthCache = { at: now, data };
    return data;
  }

  // Ф2.7: персистентная атрибуция с рефкаунтом. owner учитывается по РАЗМЕРУ один раз (логический,
  // без ×rf), но refcount растёт с каждой ссылкой (одинаковый файл в двух фаворитах). Место
  // владельца освобождается, когда его refcount падает до 0; чанк физически стирается, когда его
  // не держит НИ один владелец.
  _loadAttr() {
    if (!this._attrPath) return;
    try {
      const raw = JSON.parse(readFileSync(this._attrPath, 'utf8'));
      if (raw && raw.chunks) this._attr = { v: 1, chunks: raw.chunks };
    } catch {}
    this._byOwner = new Map();
    for (const c of Object.values(this._attr.chunks)) {
      for (const [o, n] of Object.entries(c.owners || {})) if (n > 0) this._byOwner.set(o, (this._byOwner.get(o) || 0) + (c.size || 0));
    }
  }
  _saveAttr() {
    if (!this._attrPath) return;
    this._attrDirty = true;
    if (this._attrT) return;
    this._attrT = setTimeout(() => {
      this._attrT = null; if (!this._attrDirty) return; this._attrDirty = false;
      try { writeFileSync(this._attrPath, JSON.stringify(this._attr)); } catch {}
    }, 1500);
    if (this._attrT.unref) this._attrT.unref();
  }
  _attribute(chunkId, owner, size) {
    if (!owner) return;
    const c = this._attr.chunks[chunkId] || (this._attr.chunks[chunkId] = { size: size || 0, owners: {} });
    if (size && !c.size) c.size = size;
    const prev = c.owners[owner] || 0;
    c.owners[owner] = prev + 1;
    if (prev === 0) this._byOwner.set(owner, (this._byOwner.get(owner) || 0) + (c.size || 0));
    this._saveAttr();
  }
  usage(owner) { return (this._byOwner && this._byOwner.get(String(owner))) || 0; }

  // Ф2.7: удалить чанк ВЕЗДЕ — backstop-копия, свои воркер-драйвы (WS delete) и реплики на пирах.
  _localDelete(id) {
    if (!this.local) return false;
    const p = this._localPath(id);
    try { if (existsSync(p)) { const sz = statSync(p).size; unlinkSync(p); this.local.bytes = Math.max(0, this.local.bytes - sz); this.local.count = Math.max(0, this.local.count - 1); } return true; } catch { return false; }
  }
  _delOne(driveId, id) {
    const w = this.workers.get(driveId);
    if (w && w.ws && w.ws.readyState === 1) { try { this._send(w.ws, { t: 'delete', id }); } catch {} }
  }
  async _deleteReplicaOnPeer(endpoint, id, driveId) {
    try { await this.fetch(endpoint + '/drive/delete-replica', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, driveId }), signal: AbortSignal.timeout(REQ_TIMEOUT) }); } catch {}
  }
  async _deleteChunkEverywhere(id) {
    this._localDelete(id);
    const set = this.placement.get(id);
    if (set) { for (const driveId of set) this._delOne(driveId, id); this.placement.delete(id); }
    const rec = this.catalog.get(id);
    if (rec && Array.isArray(rec.targets)) {
      const byId = new Map(this._fleetEntries().map((e) => [e.id, e]));
      for (const t of [...rec.targets, ...Object.keys(rec.gone || {})]) { const e = byId.get(t); if (e && !e.local) this._deleteReplicaOnPeer(e.endpoint, id, t); else if (e) this._delOne(t, id); }
    }
    this.catalog.delete(id);
    this._saveCatalog();
  }
  // Приём peer-запроса на удаление реплики: снять чанк со СВОИХ драйвов и backstop.
  async deleteReplica(id, driveId) {
    if (!HEX64.test(id)) return { ok: false };
    this._localDelete(id);
    if (driveId) this._delOne(driveId, id);
    const set = this.placement.get(id);
    if (set) { for (const d of set) this._delOne(d, id); this.placement.delete(id); }
    return { ok: true };
  }
  // Освободить у владельца конкретные чанки (удаление файла из Избранного). Возвращает
  // {released, deleted, freed}. deleted — сколько чанков стало бесхозными и физически стёрто.
  async release(owner, ids) {
    owner = String(owner || ''); let released = 0, deleted = 0, freed = 0;
    for (const id of (ids || [])) {
      const c = this._attr.chunks[id]; if (!c) continue;
      const prev = c.owners[owner] || 0; if (prev === 0) continue;
      if (prev - 1 <= 0) { delete c.owners[owner]; this._byOwner.set(owner, Math.max(0, (this._byOwner.get(owner) || 0) - (c.size || 0))); freed += c.size || 0; }
      else c.owners[owner] = prev - 1;
      released++;
      if (Object.keys(c.owners).length === 0) { await this._deleteChunkEverywhere(id); delete this._attr.chunks[id]; deleted++; }
    }
    if (released) this._saveAttr();
    return { released, deleted, freed };
  }
  // Сверка: клиент присылает ПОЛНЫЙ набор ещё нужных чанков владельца (keep). Всё, что за ним
  // числится и НЕ в keep — освобождаем (удалённые ранее фавориты, бесхозняк). keep-чанки, ещё не
  // атрибутированные (наследие до Ф2.7), бутстрапим как принадлежащие owner — чтобы будущий GC их не снёс.
  async reconcile(owner, keepIds) {
    owner = String(owner || ''); const keep = new Set(keepIds || []);
    let deleted = 0, freed = 0, bootstrapped = 0;
    for (const id of keep) {
      const c = this._attr.chunks[id];
      if (!c) { this._attr.chunks[id] = { size: 0, owners: { [owner]: 1 } }; bootstrapped++; }
      else if (!(c.owners[owner] > 0)) { c.owners[owner] = 1; if (Object.keys(c.owners).length === 1) this._byOwner.set(owner, (this._byOwner.get(owner) || 0) + (c.size || 0)); bootstrapped++; }
    }
    for (const [id, c] of Object.entries(this._attr.chunks)) {
      if ((c.owners[owner] || 0) > 0 && !keep.has(id)) {
        delete c.owners[owner]; this._byOwner.set(owner, Math.max(0, (this._byOwner.get(owner) || 0) - (c.size || 0))); freed += c.size || 0;
        if (Object.keys(c.owners).length === 0) { await this._deleteChunkEverywhere(id); delete this._attr.chunks[id]; deleted++; }
      }
    }
    this._saveAttr();
    return { ok: true, kept: keep.size, bootstrapped, deleted, freed };
  }
  // Ф2.7: убрать с BACKSTOP бесхозные чанки — те, что НЕ числятся ни за одним владельцем в _attr
  // И старше graceSec (по mtime). Безопасно, когда клиенты уже прислали reconcile (их живые чанки
  // забутстрапились в _attr). Ручной триггер оператора (POST /drive/gc), по умолчанию не крутится.
  gcUnclaimed(graceSec = 30 * 86400) {
    if (!this.local) return { ok: false, reason: 'no-backstop' };
    const cutoff = Date.now() - Math.max(0, Number(graceSec) || 0) * 1000;
    let scanned = 0, removed = 0, freed = 0;
    try {
      for (const f of readdirSync(this.local.dir)) {
        if (!/^[0-9a-f]{64}\.bin$/.test(f)) continue;
        scanned++;
        const id = f.slice(0, 64);
        if (this._attr.chunks[id]) continue;                 // числится за кем-то — не трогаем
        const p = join(this.local.dir, f);
        let st; try { st = statSync(p); } catch { continue; }
        if (st.mtimeMs > cutoff) continue;                    // grace — слишком свежий
        try { unlinkSync(p); this.local.bytes = Math.max(0, this.local.bytes - st.size); this.local.count = Math.max(0, this.local.count - 1); removed++; freed += st.size; } catch {}
      }
    } catch {}
    return { ok: true, scanned, removed, freed };
  }
  stats() {
    let cap = 0, used = 0;
    for (const w of this.workers.values()) { cap += w.capacityBytes || 0; used += w.usedBytes || 0; }
    const s = { drives: this.workers.size, totalCapacityBytes: cap, totalUsedBytes: used, chunks: this.placement.size };
    if (this.local) { s.local = { chunks: this.local.count, bytes: this.local.bytes, capBytes: this.local.cap }; }
    s.fleet = { drives: this._fleetEntries().length, catalog: this.catalog.size, owners: this._byOwner ? this._byOwner.size : 0 };
    return s;
  }
}
