// autoupdate.js — самообновление headless-сервера Prizrak (без участия оператора).
//
// Как работает (cfg.autoupdate === true):
//   • раз в случайные 60–120 минут читаем подписанный манифест (Ed25519 ключом мейнтейнера, тот же,
//     что у десктопов/мобилы) с одного из фидов: <feed>/manifest-server-headless.json;
//   • если version в манифесте новее нашей — качаем zip по files.server.url, сверяем SHA-256 и размер,
//     распаковываем во временную папку рядом с приложением (<base>/updates/stage/…);
//   • переносим node_modules из текущей установки и добиваем `npm install --omit=dev` (сеть есть —
//     мы же скачали zip); если npm не смог, но зависимости в package.json не менялись — идём дальше;
//   • конфиг НЕ трогаем: только ДОБАВЛЯЕМ отсутствующие ключи из packages/server/config.defaults.json
//     новой версии (файл пишется атомарно, все текущие значения сохраняются);
//   • ждём, пока не будет активных звонков через relay (проверка раз в 30с, но не дольше
//     updateRestartWaitMaxMin), затем атомарно меняем каталоги: app → app.prev, stage → app,
//     пишем updates/pending.json и выходим с кодом 0 — systemd (Restart=always) поднимает новую версию;
//   • страховка: если новая версия не смогла подняться 4 раза подряд — откат на app.prev.
//
// Раскладка (см. docs deploy): /opt/prizrak/app (код), /opt/prizrak/prizrak.config.json (PRIZRAK_CONFIG),
// /opt/prizrak/updates (наше). Работает при любой базе: base = родитель каталога приложения.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync, renameSync, cpSync, statSync, lstatSync, chmodSync, readdirSync } from 'node:fs';
import { join, dirname, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { inflateRawSync } from 'node:zlib';
import { ed25519 } from '@noble/curves/ed25519';
import { hexToBytes } from '@noble/hashes/utils';

export const UPDATE_PUBKEY = '1b50aa53633c2b4922f8a1deb3f3dea71f350fac80aae5f6061d9b7abc7a1a2e';
// В14 (аудит 2026-09-19): список ДОПУСТИМЫХ ключей мейнтейнера — для ротации. Новый ключ сначала попадает
// сюда релизом, и только когда все обновились, им начинают подписывать; старый потом удаляется из списка.
export const UPDATE_PUBKEYS = [UPDATE_PUBKEY];
// С 2.1.47: два собственных зеркала канала обновлений (решение Fox 19.09.2026), без Банка. Опрашиваются оба,
// берётся самая новая версия с верной подписью, пакет качается с того же зеркала.
export const DEFAULT_FEEDS = [
  'https://download.prizrak.im/update/api/manifest-server-headless.json', // основной (решение Fox 20.09.2026); пока не поднят — молча пропускается
  'https://prizrak.im/update/api/manifest-server-headless.json',
  'https://ru.prizrak.im/update/api/manifest-server-headless.json',
];
// Прежний список по умолчанию: он попал в конфиги при init/merge — такой конфиг считаем «не заданным».
const OLD_DEFAULT_FEEDS = [
  'https://prizrak.im/download/manifest-server-headless.json',
  'https://prizrak.paymoney.online/download/manifest-server-headless.json',
];
const OLD_DEFAULT_FEEDS_2 = [ // список 2.1.47–2.1.48 (без download.prizrak.im) — тоже считаем «не заданным»
  'https://prizrak.im/update/api/manifest-server-headless.json',
  'https://ru.prizrak.im/update/api/manifest-server-headless.json',
];
// Пакет — с того же зеркала, что отдало манифест: …/update/api/x.json → …/update/<файл>, …/download/x.json → …/download/<файл>.
export function mirrorUrl(feed, fileUrl) {
  const name = String(fileUrl || '').split('?')[0].split('/').pop();
  const base = String(feed).replace(/\/api\/[^/]+$/, '/').replace(/\/[^/]*$/, '/');
  return name ? base + name : fileUrl;
}
const MIN_MS = 60 * 60 * 1000, MAX_MS = 120 * 60 * 1000;

function sortKeys(v) { if (Array.isArray(v)) return v.map(sortKeys); if (v && typeof v === 'object') { const o = {}; for (const k of Object.keys(v).sort()) o[k] = sortKeys(v[k]); return o; } return v; }
export function verifyManifest(m, pubHex = UPDATE_PUBKEYS) {
  if (Array.isArray(pubHex)) return pubHex.some((k) => verifyManifest(m, k));
  try { if (!m || typeof m.sig !== 'string' || !m.version) return false; const { sig, ...rest } = m; return ed25519.verify(hexToBytes(sig), new TextEncoder().encode(JSON.stringify(sortKeys(rest))), hexToBytes(pubHex)); } catch { return false; }
}
export function isNewer(a, b) { const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number); for (let i = 0; i < Math.max(pa.length, pb.length); i++) { const x = pa[i] || 0, y = pb[i] || 0; if (x !== y) return x > y; } return false; }

// ── Минимальный распаковщик zip (store/deflate, без zip64) — чтобы не зависеть от `unzip` в системе ──
export function unzipTo(zipPath, destDir) {
  const buf = readFileSync(zipPath);
  let eocd = -1; for (let i = buf.length - 22; i >= Math.max(0, buf.length - 70000); i--) { if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; } }
  if (eocd < 0) throw new Error('zip: нет EOCD');
  const count = buf.readUInt16LE(eocd + 10); let off = buf.readUInt32LE(eocd + 16);
  const out = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error('zip: битая центральная директория');
    const method = buf.readUInt16LE(off + 10), csize = buf.readUInt32LE(off + 20), usize = buf.readUInt32LE(off + 24);
    const nlen = buf.readUInt16LE(off + 28), elen = buf.readUInt16LE(off + 30), clen = buf.readUInt16LE(off + 32);
    const extAttr = buf.readUInt32LE(off + 38), lho = buf.readUInt32LE(off + 42);
    const name = buf.subarray(off + 46, off + 46 + nlen).toString('utf8');
    off += 46 + nlen + elen + clen;
    if (name.includes('..') || name.startsWith('/')) throw new Error('zip: подозрительный путь ' + name);
    const mode = (extAttr >>> 16) & 0o7777; const isDir = name.endsWith('/') || ((extAttr >>> 16) & 0o170000) === 0o040000;
    const isLink = ((extAttr >>> 16) & 0o170000) === 0o120000;
    const target = join(destDir, name);
    if (isDir) { mkdirSync(target, { recursive: true }); continue; }
    if (isLink) continue; // симлинки не переносим
    if (buf.readUInt32LE(lho) !== 0x04034b50) throw new Error('zip: битый локальный заголовок ' + name);
    const ln = buf.readUInt16LE(lho + 26), le = buf.readUInt16LE(lho + 28); const start = lho + 30 + ln + le;
    const raw = buf.subarray(start, start + csize);
    let data; if (method === 0) data = raw; else if (method === 8) data = inflateRawSync(raw); else throw new Error('zip: метод сжатия ' + method + ' не поддержан (' + name + ')');
    if (data.length !== usize) throw new Error('zip: размер не сошёлся ' + name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, data);
    // Права нормализуем: файлы 644, исполняемые 755 — независимо от того, с какими правами собран архив
    // (с Мака через маунт приезжают 600 → сервис не от root не сможет прочитать модуль → EACCES при старте).
    try { chmodSync(target, (mode & 0o111) ? 0o755 : 0o644); } catch {}
    out.push(name);
  }
  return out;
}

function sha256File(p) { return createHash('sha256').update(readFileSync(p)).digest('hex'); }
async function fetchJson(url, ms = 15000) { const r = await fetch(url + (url.includes('?') ? '&' : '?') + 't=' + Date.now(), { signal: AbortSignal.timeout(ms), headers: { 'cache-control': 'no-cache' } }); if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); }
async function downloadTo(url, dest, expectSize, ms = 10 * 60 * 1000) {
  const r = await fetch(url, { signal: AbortSignal.timeout(ms) }); if (!r.ok) throw new Error('HTTP ' + r.status + ' при скачивании');
  const buf = Buffer.from(await r.arrayBuffer());
  if (expectSize && buf.length !== expectSize) throw new Error(`размер ${buf.length} ≠ ${expectSize}`);
  writeFileSync(dest, buf); return buf.length;
}
function run(cmd, args, cwd, ms) { return new Promise((res, rej) => { execFile(cmd, args, { cwd, timeout: ms, env: { ...process.env, CI: '1' }, maxBuffer: 8 * 1024 * 1024 }, (e, so, se) => e ? rej(new Error((se || so || e.message).toString().slice(-800))) : res((so || '').toString())); }); }
function depsOf(pkgPath) { try { const p = JSON.parse(readFileSync(pkgPath, 'utf8')); return JSON.stringify(sortKeys({ d: p.dependencies || {}, o: p.optionalDependencies || {} })); } catch { return null; } }
function writeJsonAtomic(path, obj) { const tmp = path + '.tmp-' + process.pid; writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n'); renameSync(tmp, path); }

// Слить в живой конфиг ТОЛЬКО отсутствующие ключи из config.defaults.json новой версии.
export function mergeConfigDefaults(liveCfgPath, defaultsPath, log = () => {}) {
  if (!liveCfgPath || !existsSync(liveCfgPath) || !existsSync(defaultsPath)) return [];
  let live, defs; try { live = JSON.parse(readFileSync(liveCfgPath, 'utf8')); defs = JSON.parse(readFileSync(defaultsPath, 'utf8')); } catch (e) { log('конфиг/дефолты не прочитались: ' + e.message); return []; }
  if (!live || typeof live !== 'object' || !defs || typeof defs !== 'object') return [];
  const added = [];
  for (const [k, v] of Object.entries(defs)) { if (k.startsWith('_')) continue; if (!(k in live)) { live[k] = v; added.push(k); } }
  if (added.length) { writeJsonAtomic(liveCfgPath, live); log('в конфиг добавлены новые параметры: ' + added.join(', ')); }
  return added;
}

// Раскладка: appDir = корень релиза (там, где package.json и packages/). ВСЁ служебное — ВНУТРИ appDir
// (.updates/), потому что рядом могут лежать данные/конфиг/storage оператора (напр. сервер прямо в
// /opt/prizrak) — мы никогда не трогаем ничего, кроме файлов самого релиза.
export function layoutFor(serverFile = fileURLToPath(import.meta.url)) {
  const appDir = resolve(dirname(serverFile), '..', '..', '..'); // packages/server/src → корень релиза
  const updates = join(appDir, '.updates');
  return { appDir, updates, pending: join(updates, 'pending.json'), prev: join(updates, 'prev'), stage: join(updates, 'stage') };
}
// Что именно заменяем при обновлении: ТОЛЬКО верхнеуровневые записи, которые есть в архиве релиза
// (packages/, deploy/, scripts/, docs/, package.json, VERSION, …) + node_modules. Данные (data/, storage/,
// prizrak.config.json, store.sqlite, .updates) не входят в релиз и не трогаются.
const NEVER_TOUCH = new Set(['.updates', 'data', 'storage', 'node_modules_keep']);
function releaseEntries(root) { return readdirSync(root).filter((n) => !NEVER_TOUCH.has(n) && !/\.config\.json$/.test(n) && !/\.(sqlite|db|json\.bak)$/.test(n)); }
// Рекурсивно вернуть права на запись (чтобы можно было удалить) — лучшее усилие, симлинки не трогаем.
function chmodTree(p) {
  let s; try { s = lstatSync(p); } catch { return; }
  if (s.isSymbolicLink()) return;
  try { chmodSync(p, s.isDirectory() ? 0o700 : 0o600); } catch {}
  if (s.isDirectory()) { let kids = []; try { kids = readdirSync(p); } catch {} for (const n of kids) chmodTree(join(p, n)); }
}
// Снести каталог так, чтобы это НИКОГДА не роняло обновление:
//   1) обычное удаление; 2) не вышло — вернуть права и повторить; 3) всё равно нет — УНЕСТИ С ДОРОГИ
//   переименованием (напр. node_modules от root, сервис не от root). На rename нужны права лишь на
//   родитель (.updates/), а туда апдейтер заведомо пишет. Так застрявший prev/stage больше не блокирует релиз.
function rmForce(path, log = () => {}) {
  if (!existsSync(path)) return true;
  try { rmSync(path, { recursive: true, force: true }); return true; } catch {}
  try { chmodTree(path); rmSync(path, { recursive: true, force: true }); return true; } catch (e) {
    try { const trash = path + '.stuck-' + Date.now(); renameSync(path, trash); log('не удалось удалить ' + path + ' (' + ((e && e.message) || e) + ') — перенёс в ' + trash + ', удалите вручную'); return true; }
    catch (e2) { log('⚠ не удалось ни удалить, ни перенести ' + path + ': ' + ((e2 && e2.message) || e2)); return false; }
  }
}
// Поменять местами записи релиза: appDir/<e> → prev/<e>, src/<e> → appDir/<e>. Возвращает список записей.
function swapEntries(appDir, srcDir, prevDir, entries, log = () => {}) {
  rmForce(prevDir, log); mkdirSync(prevDir, { recursive: true });
  const done = [];
  try {
    for (const e of entries) {
      const cur = join(appDir, e), nw = join(srcDir, e), old = join(prevDir, e);
      if (existsSync(cur)) renameSync(cur, old);
      if (existsSync(nw)) renameSync(nw, cur);
      done.push(e);
    }
  } catch (err) { // частично не вышло → вернуть как было
    for (const e of done.reverse()) { try { const cur = join(appDir, e), old = join(prevDir, e); if (existsSync(cur)) renameSync(cur, join(srcDir, e)); if (existsSync(old)) renameSync(old, cur); } catch {} }
    throw err;
  }
  return done;
}

// Страховка при старте: новая версия не поднимается → откат файлов из .updates/prev. Зовётся ДО listen.
export function bootGuard({ version, log }) {
  const L = layoutFor(); if (!existsSync(L.pending)) return null;
  let p; try { p = JSON.parse(readFileSync(L.pending, 'utf8')); } catch { try { rmSync(L.pending); } catch {} return null; }
  if (p.version !== version) { try { rmSync(L.pending); } catch {} return null; } // мы не та версия, что ждали (напр. после отката) — снять флаг
  p.attempts = (p.attempts || 0) + 1;
  if (p.attempts > 4 && existsSync(L.prev)) {
    log(`новая версия ${version} не поднимается (${p.attempts} попыток) → ОТКАТ на предыдущую`);
    try {
      const failed = join(L.updates, 'failed-' + version); rmForce(failed, log); mkdirSync(failed, { recursive: true });
      for (const e of (p.entries || readdirSync(L.prev))) { const cur = join(L.appDir, e), old = join(L.prev, e); if (existsSync(cur)) renameSync(cur, join(failed, e)); if (existsSync(old)) renameSync(old, cur); }
      rmSync(L.pending);
    } catch (e) { log('откат не удался: ' + e.message); }
    setTimeout(() => process.exit(0), 200); return 'rollback';
  }
  try { writeJsonAtomic(L.pending, p); } catch {}
  return p;
}
// Новая версия отработала минуту → фиксируем успех (снимаем pending, чистим prev/stage).
export function bootOk({ log }) {
  const L = layoutFor();
  setTimeout(() => {
    try { if (existsSync(L.pending)) { rmSync(L.pending); log('обновление подтверждено (работает > 60с), предыдущая версия удалена'); } } catch {}
    for (const d of [L.prev, L.stage]) rmForce(d, log);
    // подчистить мусор от прошлых застрявших уборок, чтобы он не копился
    try { for (const n of readdirSync(L.updates)) if (/\.stuck-\d+$|^failed-/.test(n)) rmForce(join(L.updates, n), log); } catch {}
  }, 60000).unref?.();
}

// 21.09: зеркала для выбора админом из приложения («Авто» = все сразу, как раньше).
export const UPDATE_MIRRORS = [
  { id: 'auto', label: 'Авто (все зеркала)', host: null },
  { id: 'download', label: 'download.prizrak.im · RU', host: 'https://download.prizrak.im' },
  { id: 'ru', label: 'ru.prizrak.im · RU', host: 'https://ru.prizrak.im' },
  { id: 'world', label: 'prizrak.im · EU', host: 'https://prizrak.im' },
];
export function startAutoUpdate({ cfg, version, getMirror = () => 'auto', isBusy = () => false, beforeExit = async () => {}, log = (m) => console.log('[autoupdate] ' + m) }) {
  if (!cfg || cfg.autoupdate !== true) return null;
  const L = layoutFor();
  if (!existsSync(join(L.appDir, 'package.json')) || !existsSync(join(L.appDir, 'packages', 'server'))) { log(`каталог приложения не похож на релиз (${L.appDir}) — автообновление выключено`); return null; }
  const cfgFeeds = Array.isArray(cfg.updateFeeds) && cfg.updateFeeds.length ? cfg.updateFeeds : null;
  const feeds = cfgFeeds && ![OLD_DEFAULT_FEEDS, OLD_DEFAULT_FEEDS_2].some((o) => JSON.stringify(cfgFeeds) === JSON.stringify(o)) ? cfgFeeds : DEFAULT_FEEDS;
  const waitMax = Math.max(1, Number(cfg.updateRestartWaitMaxMin) || 360) * 60 * 1000;
  const state = { lastCheck: 0, lastResult: null, busy: false, timer: null, staged: null, nextAt: 0, pendingVersion: null };
  const schedule = (ms) => { if (state.timer) clearTimeout(state.timer); state.nextAt = Date.now() + ms; state.timer = setTimeout(() => tick().catch((e) => log('ошибка: ' + (e && e.message || e))), ms); state.timer.unref?.(); };
  const nextDelay = () => MIN_MS + Math.floor(Math.random() * (MAX_MS - MIN_MS));
  // Выбранное админом зеркало: «auto» — все фиды; иначе фид этого хоста (из списка или стандартный путь).
  const mirrorId = () => { const m = String(getMirror() || 'auto'); return UPDATE_MIRRORS.some((x) => x.id === m) ? m : 'auto'; };
  const activeFeeds = () => {
    const m = UPDATE_MIRRORS.find((x) => x.id === mirrorId());
    if (!m || !m.host) return feeds;
    return [feeds.find((f) => f.startsWith(m.host + '/')) || `${m.host}/update/api/manifest-server-headless.json`];
  };

  async function check() {
    state.lastCheck = Date.now();
    // Все зеркала сразу; берём самую новую версию с верной подписью (застывшее зеркало не скажет «актуально»).
    const err = [];
    const got = await Promise.all(activeFeeds().map(async (feed) => {
      try {
        const mm = await fetchJson(feed);
        if (!verifyManifest(mm, process.env.PRIZRAK_UPDATE_PUBKEY || UPDATE_PUBKEYS)) { err.push(`${feed}: манифест НЕ подписан ключом мейнтейнера — игнорируем`); return null; }
        if (mm.product && !/^server/.test(String(mm.product))) { err.push(`${feed}: чужой продукт`); return null; }
        if (mm.expires && Date.parse(mm.expires) && Date.parse(mm.expires) < Date.now()) { err.push(`${feed}: манифест просрочен`); return null; }
        return { m: mm, feed };
      } catch (e) { err.push(`${feed}: ${e.message}`); return null; }
    }));
    const okm = got.filter(Boolean).sort((a, b) => (isNewer(a.m.version, b.m.version) ? -1 : isNewer(b.m.version, a.m.version) ? 1 : 0));
    if (!okm.length) { state.lastResult = 'фиды недоступны: ' + err.join('; '); log(state.lastResult); return null; }
    const m = okm[0].m, feedUsed = okm[0].feed;
    // files.server2 — ключ, который читают версии ≥2.1.30 (замена файлов на месте). 2.1.29 читал files.server и
    // менял каталог целиком (опасно при данных в том же каталоге) — таким серверам манифест намеренно не даёт
    // пакета: их обновляют руками один раз.
    const f = m.files && (m.files.server2 || null);
    if (!f || !f.url || !f.sha256) { state.lastResult = 'в манифесте нет files.server2'; return null; }
    if (!isNewer(m.version, version)) { state.lastResult = `актуально (${version}, манифест ${m.version})`; return null; }
    return { version: m.version, file: { ...f, url: mirrorUrl(feedUsed, f.url) }, notes: m.notes || '', feed: feedUsed };
  }

  async function stage(u) {
    try { mkdirSync(L.updates, { recursive: true }); const probe = join(L.updates, '.w'); writeFileSync(probe, '1'); rmSync(probe); } catch (e) { throw new Error(`нет прав на запись в ${L.appDir} (сервис запущен от ${process.env.USER || process.getuid?.() || '?'}) — chown каталог пользователю сервиса или ReadWritePaths в unit: ${e.message}`); }
    const zip = join(L.updates, `prizrak-server-${u.version}.zip`);
    log(`найдена версия ${u.version} — скачиваем ${u.file.url}`);
    await downloadTo(u.file.url, zip, Number(u.file.size) || 0);
    const h = sha256File(zip); if (h !== String(u.file.sha256).toLowerCase()) { rmSync(zip, { force: true }); throw new Error('SHA-256 архива не совпал с манифестом — отбой'); }
    const stageDir = L.stage; rmForce(stageDir, log); mkdirSync(stageDir, { recursive: true });
    unzipTo(zip, stageDir);
    // корень релиза = единственный каталог внутри (prizrak-server-X.Y.Z) либо сам stageDir
    let root = stageDir; try { const kids = readdirSafe(stageDir).filter((n) => statSync(join(stageDir, n)).isDirectory()); if (kids.length === 1 && existsSync(join(stageDir, kids[0], 'package.json'))) root = join(stageDir, kids[0]); } catch {}
    if (!existsSync(join(root, 'packages', 'server', 'src', 'server.js'))) throw new Error('в архиве нет packages/server/src/server.js');
    const newVer = (() => { try { return readFileSync(join(root, 'VERSION'), 'utf8').trim(); } catch { return u.version; } })();
    if (newVer !== u.version) log(`внимание: VERSION в архиве ${newVer} ≠ ${u.version} в манифесте`);
    // зависимости: перенести текущие node_modules и добить npm install
    const nmOld = join(L.appDir, 'node_modules'), nmNew = join(root, 'node_modules');
    if (existsSync(nmOld) && !existsSync(nmNew)) { try { cpSync(nmOld, nmNew, { recursive: true, dereference: false, errorOnExist: false, force: true }); } catch (e) { log('копия node_modules не удалась: ' + e.message); } }
    let npmOk = false; try { await run('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], root, 10 * 60 * 1000); npmOk = true; log('npm install — ок'); } catch (e) { log('npm install не удался: ' + e.message); }
    if (!npmOk) { if (depsOf(join(root, 'package.json')) !== depsOf(join(L.appDir, 'package.json')) || !existsSync(nmNew)) throw new Error('зависимости изменились, а npm недоступен — отбой'); log('зависимости не менялись — используем текущие node_modules'); }
    // конфиг: добавить новые ключи (ничего не заменяем)
    mergeConfigDefaults(process.env.PRIZRAK_CONFIG, join(root, 'packages', 'server', 'config.defaults.json'), log);
    rmSync(zip, { force: true });
    return { root, version: u.version };
  }

  async function swapAndRestart(st) {
    const t0 = Date.now();
    while (isBusy()) { if (Date.now() - t0 > waitMax) { log('ждали окончания звонков дольше лимита — перезапускаем как есть'); break; } await new Promise((r) => setTimeout(r, 30000)); }
    // Заменяем ТОЛЬКО записи релиза (что есть в архиве) + node_modules; данные/конфиг/storage остаются на месте.
    const entries = [...new Set([...releaseEntries(st.root), 'node_modules'])].filter((e) => existsSync(join(st.root, e)));
    log(`устанавливаем ${st.version} в ${L.appDir}: ${entries.join(', ')} (старые → .updates/prev), перезапуск`);
    const done = swapEntries(L.appDir, st.root, L.prev, entries, log);
    writeJsonAtomic(L.pending, { version: st.version, entries: done, at: Date.now(), attempts: 0 });
    try { await beforeExit(); } catch {}
    setTimeout(() => process.exit(0), 500);
  }

  // Скачать, подготовить и установить найденную версию (перезапуск — когда нет активных звонков).
  async function install(u) {
    state.pendingVersion = u.version;
    try {
      state.lastResult = `найдена версия ${u.version} — скачиваем и устанавливаем`;
      const st = await stage(u); state.staged = st; state.lastResult = `версия ${u.version} подготовлена; ждём момент без активных звонков — затем перезапуск`; log(state.lastResult); await swapAndRestart(st); return true;
    } catch (e) { state.lastResult = 'сбой обновления: ' + (e && e.message || e); log(state.lastResult); state.pendingVersion = null; rmForce(L.stage, log); return false; }
  }
  async function tick() {
    if (state.busy) return; state.busy = true;
    try {
      const u = await check();
      if (u && await install(u)) return;
    } catch (e) { state.lastResult = 'сбой проверки: ' + (e && e.message || e); log(state.lastResult); }
    finally { state.busy = false; }
    schedule(nextDelay());
  }
  // 21.09: принудительная проверка из приложения админа. Отвечает сразу после проверки манифестов
  // (нашли/актуально/ошибка); скачивание и установка идут дальше в фоне, ход виден в state.lastResult.
  async function checkNow() {
    if (state.busy) return { busy: true, found: state.pendingVersion, result: state.lastResult };
    state.busy = true;
    let u = null;
    try { u = await check(); } catch (e) { state.lastResult = 'сбой проверки: ' + (e && e.message || e); log(state.lastResult); }
    if (!u) { state.busy = false; schedule(nextDelay()); return { busy: false, found: null, result: state.lastResult }; }
    log(`принудительная проверка: найдена ${u.version} (${u.feed})`);
    (async () => { try { await install(u); } finally { state.busy = false; schedule(nextDelay()); } })();
    return { busy: true, found: u.version, feed: u.feed, notes: u.notes || '', result: state.lastResult };
  }
  const first = process.env.PRIZRAK_UPDATE_NOW ? 5000 : nextDelay();
  log(`включено: фиды ${feeds.length}, первая проверка через ${Math.round(first / 60000)} мин, дальше каждые 60–120 мин (случайно)`);
  schedule(first);
  return { state, checkNow, stop: () => { if (state.timer) clearTimeout(state.timer); }, getMirror: mirrorId, mirrors: () => UPDATE_MIRRORS.map((m) => ({ id: m.id, label: m.label })), feeds: activeFeeds };
}
function readdirSafe(p) { try { return readdirSync(p); } catch { return []; } }
