// 0.3.8 (Fox 04.10, Debian: консольный Prizrak-Drive падал «Cannot find module src/core/update-hosts.js»): этот файл
// копируется в prizrak-drive/src/health.js и packages/drive/src/core/health.js, где клиентской библиотеки НЕТ — поэтому
// никаких импортов из неё: timeoutSignal — своя (AbortSignal.timeout есть в Node/Electron; запасной путь — для RN).
function timeoutSignal(ms) {
  try { if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms); } catch {}
  try { const c = new AbortController(); setTimeout(() => { try { c.abort(); } catch {} }, ms); return c.signal; } catch {}
  return undefined;
}
// drive-health.js — «здоровье сети Prizrak-Drive» в духе панели Ceph (Proxmox). Чистые функции, общие для
// консольного и настольного Prizrak-Drive и для мессенджера (desktop). Источник — GET /drive/health на нодах
// (Prizrak-Node 2.1.11+): каждая нода отдаёт свои чанки по числу живых копий, свои драйвы и перестроение.
// Этот модуль опрашивает ноды, сводит картину в одну и формулирует замечания.
//
// Приватность: ноды уже отдают адреса замаскированными (XX.163.253.127), а здесь маскируем адреса самих нод —
// в интерфейсе нигде нет целого IP. Владелец драйва — только хэш (ownerHash), свой узнаётся сверкой.
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';

export function maskAddr(a) {
  let s = String(a || '').replace(/^\w+:\/\//, '').replace(/\/.*$/, '').replace(/^::ffff:/i, '');
  if (/^127\.\d+\.\d+\.\d+(:\d+)?$/.test(s) || /^\[?::1\]?(:\d+)?$/.test(s)) return s.replace(/^[^:]*(?=:\d+$)|^[^:]*$|^\[?::1\]?(?=:\d+$)|^\[?::1\]?$/, 'localhost'); // свой компьютер — не тайна
  if (/^\d{1,3}(\.\d{1,3}){3}(:\d+)?$/.test(s)) return s.replace(/^\d{1,3}/, 'XX');
  if ((s.match(/:/g) || []).length >= 2 && /^\[?[0-9a-f]{1,4}:/i.test(s)) return s.replace(/^(\[?)[0-9a-f]{1,4}/i, '$1XX');
  return s;
}
export function ownerHash(prizrakId) {
  const id = String(prizrakId || '').trim().toLowerCase(); if (!id) return '';
  return bytesToHex(sha256(new TextEncoder().encode('prizrak/drive-owner/v1:' + id))).slice(0, 16);
}
const verParts = (v) => String(v || '').replace(/^v/, '').split(/[.-]/).map((x) => parseInt(x, 10) || 0);
export function cmpVer(a, b) { const x = verParts(a), y = verParts(b); for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d < 0 ? -1 : 1; } return 0; }
const maxVer = (list) => list.filter(Boolean).reduce((m, v) => (!m || cmpVer(v, m) > 0 ? v : m), '');
const httpBase = (u) => String(u || '').trim().replace(/^ws(s?):\/\//i, 'http$1://').replace(/\/drive\/v1\/?$/, '').replace(/\/+$/, '');

/**
 * Опросить ноды. urls — базовые адреса нод (http(s)://host:port, ws-адреса тоже годятся).
 * prev — прошлый результат (Map url → запись): если нода не ответила, её последние данные остаются
 * с пометкой stale (как «stale» PG у Ceph: состояние неизвестно, показываем последнее известное).
 */
export async function collectDriveHealth(urls, { fetchImpl = (...a) => fetch(...a), timeoutMs = 6000, prev = null } = {}) {
  const uniq = [...new Set((urls || []).map(httpBase).filter(Boolean))];
  const out = new Map();
  await Promise.all(uniq.map(async (url) => {
    const p = prev && prev.get ? prev.get(url) : null;
    const rec = { url, addr: maskAddr(url), up: false, data: null, err: '', at: Date.now(), lastOk: 0, firstSeen: (p && p.firstSeen) || Date.now() };
    try {
      const r = await fetchImpl(url + '/drive/health', { signal: timeoutSignal(timeoutMs) });
      if (r.status === 404) { rec.err = 'old'; }                       // нода старше 2.1.11 или без DD_DRIVE
      else if (!r.ok) rec.err = 'http ' + r.status;
      else { const j = await r.json(); if (j && j.ok && j.chunks) { rec.up = true; rec.data = j; rec.lastOk = Date.now(); } else rec.err = 'bad'; }
    } catch (e) { rec.err = (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) ? 'timeout' : 'down'; }
    if (!rec.up && p && p.data) { rec.data = p.data; rec.lastOk = p.lastOk || p.at || 0; rec.stale = true; }
    out.set(url, rec);
  }));
  return out;
}

/**
 * Свести ответы нод в одну картину.
 * mine: { ohs: [ownerHash…], driveIds: [driveId или его первые 16 hex…] } — чтобы пометить «мои» драйвы.
 */
export function summarizeDriveHealth(nodes, { mine = null, now = Date.now(), pruneMs = 3600000, seen = null } = {}) {
  const raw = [...(nodes && nodes.values ? nodes.values() : nodes || [])];
  // одна нода под двумя адресами (localhost и внешний IP) — оставляем одну запись (живую, ближнюю)
  const seenNode = new Map(); const list = [];
  for (const n of raw) {
    // 2.1.119 (скрин Fox 22.09): localhost:8820/8821, которые НИ РАЗУ не ответили, — это не узлы сети, а адреса
    // «на всякий случай» (свой узел на этой машине, если он есть). Не показываем и не считаем: из-за них
    // здоровая сеть горела «ВНИМАНИЕ». Живой локальный узел (ответил сейчас или раньше) остаётся.
    if (n && !n.up && !n.data && /^localhost\b/i.test(String(n.addr || maskAddr(n.url)))) continue;
    const id = n.data && n.data.nodeId; if (!id) { list.push(n); continue; }
    const j = seenNode.get(id);
    if (j == null) { seenNode.set(id, list.length); list.push(n); continue; }
    const cur = list[j]; if (!cur.up && n.up) list[j] = n; else if (cur.up === n.up && /^localhost/.test(n.addr)) list[j] = n;
  }
  const ohs = new Set((mine && mine.ohs) || []);
  const myIds = new Set(((mine && mine.driveIds) || []).map((x) => String(x).toLowerCase().slice(0, 16)));
  const chunks = { total: 0, clean: 0, waiting: 0, degraded: 0, recovering: 0, lost: 0, stale: 0 };
  const rec = { active: false, queue: 0, bytesPerSec: 0, doneTotal: 0, done24h: 0, bytesTotal: 0, inFlight: 0, parallel: 0, perDrive: 0 };
  const drives = new Map(); const nodeRows = [];
  let rf = 3, graceMin = 10;
  for (const n of list) {
    // 0.3.11 (Fox): нода-координатор, недоступная дольше часа (pruneMs), — «труп»: убираем из списка.
    // Её чанки больше не копим как stale — за час сеть их уже перелила на живые драйвы. Таймер: по
    // последнему успешному опросу (lastOk), а если нода не отвечала ни разу — по первому появлению (firstSeen).
    if (!n.up && (now - (n.lastOk || n.firstSeen || n.at || now)) >= pruneMs) continue;
    const d = n.data;
    nodeRows.push({ addr: n.addr, up: !!n.up, stale: !!n.stale, old: n.err === 'old', version: d ? d.version : '', nodeId: d ? d.nodeId : '', lastOk: n.lastOk || 0, chunks: d ? d.chunks.total : 0 });
    if (!d) continue;
    rf = d.rf || rf; graceMin = d.graceMin ?? graceMin;
    if (!n.up) { chunks.total += d.chunks.total || 0; chunks.stale += d.chunks.total || 0; }
    else {
      for (const k of ['total', 'clean', 'waiting', 'degraded', 'recovering', 'lost']) chunks[k] += Number(d.chunks[k]) || 0;
      const r = d.recovery || {};
      rec.active = rec.active || !!r.active; rec.queue += r.queue || 0; rec.bytesPerSec += r.bytesPerSec || 0; rec.doneTotal += r.doneTotal || 0; rec.done24h += r.done24h || 0;
      rec.bytesTotal += r.bytesTotal || 0; rec.inFlight += r.inFlight || 0; rec.parallel = Math.max(rec.parallel, r.parallel || 0); rec.perDrive = Math.max(rec.perDrive, r.perDrive || 0);
    }
    for (const x of d.drives || []) {
      const prevD = drives.get(x.id);
      // один драйв может отчитаться с двух нод (подключён к обеим) — берём «живую» и свежую запись
      if (prevD && (prevD.up && !x.up)) continue;
      const driveUp = !!x.up && !!n.up;
      if (seen) { // 0.3.11 (Fox): помним, когда драйв был на связи в последний раз — чтобы убрать «труп» через час
        let sx = seen.get(x.id); if (!sx) { sx = { firstSeen: now, lastUp: 0 }; seen.set(x.id, sx); }
        if (driveUp) sx.lastUp = now;
      }
      drives.set(x.id, { ...x, up: driveUp, node: n.addr, mine: (x.oh && ohs.has(x.oh)) || myIds.has(String(x.id).slice(0, 16)) });
    }
  }
  let dv = [...drives.values()];
  // 0.3.11 (Fox): драйв, который офлайн дольше часа, — тоже «труп»: убираем из списка (seen хранит,
  // когда он был на связи в последний раз; порог — pruneMs). Если драйв снова поднимется — вернётся сам.
  if (seen) dv = dv.filter((x) => { if (x.up) return true; const sx = seen.get(x.id); return (now - ((sx && (sx.lastUp || sx.firstSeen)) || now)) < pruneMs; });
  const latestNode = maxVer(nodeRows.map((r) => r.version)), latestDrive = maxVer(dv.map((x) => x.version));
  for (const r of nodeRows) r.outdated = !!(r.version && latestNode && cmpVer(r.version, latestNode) < 0);
  for (const x of dv) x.outdated = !!(x.version && latestDrive && cmpVer(x.version, latestDrive) < 0);
  const table = { upIn: 0, upOut: 0, downIn: 0, downOut: 0 };
  for (const x of dv) { const out = !x.sharing || x.maint; if (x.up) table[out ? 'upOut' : 'upIn']++; else table[out ? 'downOut' : 'downIn']++; }
  const eta = rec.bytesPerSec > 0 && rec.queue ? Math.round((rec.queue * 2 * 1024 * 1024) / rec.bytesPerSec) : 0; // ~2 МБ на чанк

  const issues = [];
  const downD = dv.filter((x) => !x.up && !x.maint);
  if (chunks.lost) issues.push({ sev: 'err', code: 'lost', n: chunks.lost });
  for (const r of nodeRows) if (!r.up && !r.old) issues.push({ sev: 'warn', code: 'node-down', addr: r.addr, n: r.chunks, since: r.lastOk });
  if (downD.length) issues.push({ sev: 'warn', code: 'drive-down', n: downD.length, names: downD.map((x) => x.addr || x.id.slice(0, 8)).slice(0, 3) });
  if (chunks.degraded) issues.push({ sev: 'warn', code: 'degraded', n: chunks.degraded });
  if (chunks.waiting) issues.push({ sev: 'warn', code: 'waiting', n: chunks.waiting, min: graceMin });
  if (chunks.recovering || rec.active) issues.push({ sev: 'info', code: 'recovering', n: Math.max(chunks.recovering, 1) });
  const maintD = dv.filter((x) => x.maint); if (maintD.length) issues.push({ sev: 'info', code: 'maint', n: maintD.length });
  const outd = [...nodeRows.filter((r) => r.outdated), ...dv.filter((x) => x.outdated)]; if (outd.length) issues.push({ sev: 'info', code: 'outdated', n: outd.length });
  const old = nodeRows.filter((r) => r.old); if (old.length) issues.push({ sev: 'info', code: 'old-nodes', n: old.length });
  const level = chunks.lost ? 'err' : issues.some((i) => i.sev === 'warn') || chunks.recovering ? 'warn' : 'ok';
  return {
    level, issues, rf, graceMin, chunks, recovery: { ...rec, etaSec: eta },
    table, drives: dv.sort((a, b) => (b.mine - a.mine) || (b.up - a.up) || String(a.addr).localeCompare(String(b.addr))),
    nodes: nodeRows, latest: { node: latestNode, drive: latestDrive },
    mine: dv.some((x) => x.mine), at: Date.now(),
  };
}

// ── тексты замечаний (ru/en; остальные языки интерфейса — английский) ────────────
const plural = (n, one, few, many) => { const a = n % 10, b = n % 100; return b >= 11 && b <= 14 ? many : a === 1 ? one : a >= 2 && a <= 4 ? few : many; };
export function issueText(i, lang = 'ru') {
  const ru = lang === 'ru';
  const ch = (n) => (ru ? `${n} ${plural(n, 'чанк', 'чанка', 'чанков')}` : `${n} chunk${n === 1 ? '' : 's'}`);
  switch (i.code) {
    case 'lost': return ru ? `${ch(i.n)} без живых копий — данные потеряны, если драйвы не вернутся` : `${ch(i.n)} have no live copies — lost unless their drives come back`;
    case 'node-down': return i.n ? (ru ? `Нода ${i.addr} не отвечает — ${ch(i.n)} в неизвестном состоянии` : `Node ${i.addr} is not responding — ${ch(i.n)} in unknown state`) : (ru ? `Нода ${i.addr} не отвечает` : `Node ${i.addr} is not responding`);
    case 'drive-down': return ru ? `${i.n} ${plural(i.n, 'хранилище', 'хранилища', 'хранилищ')} без связи: ${i.names.join(', ')}` : `${i.n} drive${i.n === 1 ? '' : 's'} offline: ${i.names.join(', ')}`;
    case 'degraded': return ru ? `${ch(i.n)}: не хватает копий, сеть доливает недостающие` : `${ch(i.n)} are missing copies, the network is re-replicating`;
    case 'waiting': return ru ? `${ch(i.n)}: ждём возврата хранилища (до ${i.min} мин), потом копии дольются` : `${ch(i.n)}: waiting up to ${i.min} min for the drive to return before re-replicating`;
    case 'recovering': return ru ? 'Идёт перестроение: копии переливаются на другие хранилища' : 'Recovery in progress: copies are being moved to other drives';
    case 'maint': return ru ? `${i.n} ${plural(i.n, 'хранилище', 'хранилища', 'хранилищ')} на плановом обслуживании — копии не переливаются` : `${i.n} drive${i.n === 1 ? '' : 's'} in maintenance — no re-replication`;
    case 'outdated': return ru ? `Устаревшие версии: ${i.n}` : `Outdated versions: ${i.n}`;
    case 'old-nodes': return ru ? `${i.n} ${plural(i.n, 'нода', 'ноды', 'нод')} старше 2.1.11 — статистику не отдают` : `${i.n} node${i.n === 1 ? '' : 's'} older than 2.1.11 — no statistics`;
    default: return i.code;
  }
}
export const LEVEL_TEXT = { ru: { ok: 'В ПОРЯДКЕ', warn: 'ВНИМАНИЕ', err: 'ОШИБКА' }, en: { ok: 'HEALTHY', warn: 'WARNING', err: 'ERROR' } };
export const STATE_TEXT = {
  ru: { clean: ['Цел', 'живы все копии'], recovering: ['Перестраивается', 'копия переливается'], waiting: ['Ждёт возврата', 'хранилище пропало недавно'], degraded: ['Не хватает копий', 'сеть доливает'], stale: ['Нет связи с нодой', 'состояние неизвестно'], lost: ['Потерян', 'живых копий нет'] },
  en: { clean: ['Healthy', 'all copies alive'], recovering: ['Recovering', 'copy being moved'], waiting: ['Waiting', 'drive went away recently'], degraded: ['Missing copies', 're-replicating'], stale: ['Node unreachable', 'state unknown'], lost: ['Lost', 'no live copies'] },
};

// Подписи интерфейса панели (ru/en) — чтобы UI-компонент (health-view.js, обычный скрипт без модулей)
// получал всё готовым: замечания текстом, названия состояний, заголовки.
const UI = {
  ru: { title: 'Здоровье сети', health: 'Состояние', drives: 'Хранилища', sharing: 'Раздаёт', paused: 'Пауза / обслуживание', up: 'На связи', down: 'Нет связи',
    chunks: 'Чанки', copies: 'у каждого {rf} копии', recovery: 'Перестроение', recIdle: 'Перестраивать нечего — у всех чанков {rf} копии.', recDone24: 'За сутки долито копий: {n}.',
    queue: 'в очереди', speed: 'скорость', eta: 'осталось', inflight: 'в работе', parallel: 'потоков', total: 'всего долито', nodes: 'Ноды-координаторы', netDrives: 'Хранилища сети', mine: 'моё', maint: 'обслуживание', pausedS: 'пауза',
    noData: 'Ноды пока не ответили.', old: 'старше 2.1.11', lastData: 'последние данные', healthy: 'целы', noChunks: 'Чанков пока нет' },
  en: { title: 'Network health', health: 'Status', drives: 'Drives', sharing: 'Sharing', paused: 'Paused / maintenance', up: 'Online', down: 'Offline',
    chunks: 'Chunks', copies: '{rf} copies each', recovery: 'Recovery', recIdle: 'Nothing to rebuild — every chunk has {rf} copies.', recDone24: 'Copies restored in the last 24 h: {n}.',
    queue: 'queued', speed: 'speed', eta: 'left', inflight: 'in flight', parallel: 'threads', total: 'restored total', nodes: 'Coordinator nodes', netDrives: 'Network drives', mine: 'mine', maint: 'maintenance', pausedS: 'paused',
    noData: 'No node has answered yet.', old: 'older than 2.1.11', lastData: 'last known data', healthy: 'healthy', noChunks: 'No chunks yet' },
};
export function localizeSummary(sum, lang = 'en') {
  const L = lang === 'ru' ? 'ru' : 'en';
  return { ...sum, lang: L, issues: sum.issues.map((i) => ({ ...i, text: issueText(i, L) })), labels: { ui: UI[L], level: LEVEL_TEXT[L], states: STATE_TEXT[L] } };
}
