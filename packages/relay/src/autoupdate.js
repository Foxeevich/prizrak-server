// autoupdate.js — автообновление ноды Prizrak-UDP-relay (консольная, под systemd) по той же схеме, что у
// homeserver'а и узла-тайника (решение Fox 21.09.2026):
//   • три собственных зеркала — download.prizrak.im (основное), prizrak.im и ru.prizrak.im (запасные); опрашиваем
//     все, берём самую новую версию с верной подписью мейнтейнера, пакет качаем с того же зеркала, сверяем SHA-256;
//   • пакет — тот же prizrak-udp-relay-<ver>.zip, что раздаёт сайт (scripts/release-relay.sh → update.sh → зеркала);
//   • перед подменой новый udp-vps.mjs проверяется `node --check`; прежние packages/ и package.json — в data/.update/prev;
//     если после обновления нода трижды не поднялась — откат на prev (bootGuard), как у homeserver'а;
//   • раз в 60–120 мин (случайно), первая проверка через 60 с; URP_AUTOUPDATE=0 выключает, URP_UPDATE_NOW=1 — сразу.
// Пишет только в каталог приложения и data/ — systemd-юнит из install.sh даёт на это права
// (ReadWritePaths=<каталог ноды>, Restart=always).
import { join, resolve } from 'node:path';
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, accessSync, constants as FS } from 'node:fs';
import { execFileSync, execSync } from 'node:child_process';
import { verifyManifest, isNewer, sha256Hex, UPDATE_PUBKEYS } from './updater-core.js';

export const PRODUCT = 'udp-relay';
export const FEEDS = (process.env.URP_UPDATE_FEED ? String(process.env.URP_UPDATE_FEED).split(',') : [
  'https://download.prizrak.im/update/api/manifest-udp-relay.json',
  'https://prizrak.im/update/api/manifest-udp-relay.json',
  'https://ru.prizrak.im/update/api/manifest-udp-relay.json',
]).map((x) => x.trim()).filter(Boolean);
// …/update/api/manifest-udp-relay.json → …/update/<файл> (пакет — с того же зеркала, что отдало манифест)
export const mirrorUrl = (feed, fileUrl) => { const name = String(fileUrl || '').split('?')[0].split('/').pop(); const base = String(feed).replace(/\/api\/[^/]+$/, '/').replace(/\/[^/]*$/, '/'); return name ? base + name : fileUrl; };
export const MIN_MS = 60 * 60 * 1000, MAX_MS = 120 * 60 * 1000;
export const nextDelay = () => MIN_MS + Math.floor(Math.random() * (MAX_MS - MIN_MS));
export const RESTART_EXIT_CODE = 3; // ненулевой: systemd перезапускает и при Restart=on-failure, и при always

const pubkeys = () => (process.env.URP_UPDATE_PUBKEY ? [process.env.URP_UPDATE_PUBKEY] : UPDATE_PUBKEYS);
const has = (cmd) => { try { execSync('command -v ' + cmd, { stdio: 'ignore' }); return true; } catch { return false; } };

// Каталог приложения (бандл prizrak-udp-relay/: package.json + packages/relay) по пути до udp-vps.mjs:
// <appDir>/packages/relay/bin/udp-vps.mjs → четыре уровня вверх. В монорепо (разработка) корень — не бандл,
// там автообновление не запускается, чтобы не перетереть исходники.
export function appDirOf(binPath) {
  const dir = resolve(binPath, '..', '..', '..', '..');
  try { const pj = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')); if (pj && pj.name === 'prizrak-udp-relay-bundle') return dir; } catch {}
  return null;
}

export function appWritable(appDir) {
  try { accessSync(appDir, FS.W_OK); accessSync(join(appDir, 'packages'), FS.W_OK); const t = join(appDir, '.pur-write-test'); writeFileSync(t, '1'); rmSync(t, { force: true }); return true; } catch { return false; }
}

export async function checkUpdate(current, fetchImpl = fetch) {
  const errors = [];
  const got = await Promise.all(FEEDS.map(async (feed, i) => {
    try {
      const r = await fetchImpl(feed + '?t=' + Date.now(), { signal: AbortSignal.timeout(12000), headers: { 'cache-control': 'no-cache' } });
      if (!r.ok) { errors.push(feed + ': HTTP ' + r.status); return null; }
      let m; try { m = await r.json(); } catch { errors.push(feed + ': не JSON'); return null; }
      if (!verifyManifest(m, pubkeys())) { errors.push(feed + ': манифест НЕ подписан ключом мейнтейнера'); return null; }
      if (m.product && String(m.product) !== PRODUCT) { errors.push(feed + ': чужой продукт'); return null; }
      if (m.expires && Date.parse(m.expires) && Date.parse(m.expires) < Date.now()) { errors.push(feed + ': манифест просрочен'); return null; }
      return { m, feed, i };
    } catch (e) { errors.push(feed + ': ' + ((e && e.message) || 'сбой')); return null; }
  }));
  const ok = got.filter(Boolean).sort((a, b) => (isNewer(a.m.version, b.m.version) ? -1 : isNewer(b.m.version, a.m.version) ? 1 : a.i - b.i));
  if (!ok.length) return { status: 'unreachable', reason: errors.join('; ') };
  const { m, feed } = ok[0];
  const f = m.files && (m.files.console || m.files.linux);
  if (!f || !f.url) return { status: 'nofile', manifestVersion: m.version, feed };
  if (!isNewer(m.version, current)) return { status: 'latest', currentVersion: current, manifestVersion: m.version, feed };
  return { status: 'update', version: m.version, notes: m.notes || '', url: mirrorUrl(feed, f.url), size: f.size || 0, sha256: f.sha256 || null, feed };
}

const depsOf = (p) => { try { const j = JSON.parse(readFileSync(p, 'utf8')); return JSON.stringify(j.dependencies || {}); } catch { return ''; } };
const cpR = (src, dst) => execSync('cp -R ' + JSON.stringify(src) + ' ' + JSON.stringify(dst), { stdio: 'ignore' });

// Установить обновление: скачать → sha256 → распаковать в data/.update/stage → проверить → prev → подменить → выйти.
export async function installUpdate(current, appDir, dataDir, log, fetchImpl = fetch, { exit = true } = {}) {
  const info = await checkUpdate(current, fetchImpl);
  if (info.status !== 'update') return { ok: false, status: info.status, reason: info.reason };
  if (!appWritable(appDir)) return { ok: false, status: 'readonly', reason: 'каталог ноды ' + appDir + ' недоступен для записи — обновите systemd-юнит: sudo ./install.sh из свежего архива' };
  if (!has('unzip')) return { ok: false, status: 'tools', reason: 'нет unzip — установите: apt-get install -y unzip' };
  const tmp = join(dataDir, '.update'); mkdirSync(tmp, { recursive: true });
  const pkg = join(tmp, 'pkg.zip'), stage = join(tmp, 'stage'), prev = join(tmp, 'prev');
  try {
    log && log('[update] найдена v' + info.version + ' — скачиваю ' + info.url);
    const res = await fetchImpl(info.url, { signal: AbortSignal.timeout(300000) });
    if (!res.ok) return { ok: false, reason: 'download HTTP ' + res.status };
    const buf = Buffer.from(await res.arrayBuffer());
    if (!info.sha256 || sha256Hex(buf) !== String(info.sha256).toLowerCase()) return { ok: false, reason: 'SHA-256 не совпал с манифестом — отбой' };
    writeFileSync(pkg, buf);
    rmSync(stage, { recursive: true, force: true }); mkdirSync(stage, { recursive: true });
    try { execFileSync('unzip', ['-q', '-o', pkg, '-d', stage], { stdio: 'ignore', timeout: 120000 }); }
    catch (e) { return { ok: false, reason: 'unzip: ' + ((e && e.message) || e) }; }
    const top = existsSync(join(stage, 'prizrak-udp-relay', 'packages')) ? join(stage, 'prizrak-udp-relay') : stage;
    const newBin = join(top, 'packages', 'relay', 'bin', 'udp-vps.mjs');
    if (!existsSync(newBin) || !existsSync(join(top, 'package.json'))) return { ok: false, reason: 'в архиве нет packages/relay/bin/udp-vps.mjs или package.json — отбой' };
    try { execFileSync(process.execPath, ['--check', newBin], { stdio: 'ignore', timeout: 60000 }); }
    catch { return { ok: false, reason: 'новый udp-vps.mjs не проходит node --check — отбой' }; }
    rmSync(prev, { recursive: true, force: true }); mkdirSync(prev, { recursive: true });
    cpR(join(appDir, 'packages'), prev + '/'); if (existsSync(join(appDir, 'package.json'))) cpR(join(appDir, 'package.json'), prev + '/');
    const depsChanged = depsOf(join(appDir, 'package.json')) !== depsOf(join(top, 'package.json'));
    cpR(join(top, 'packages'), appDir + '/'); cpR(join(top, 'package.json'), appDir + '/');
    if (existsSync(join(top, 'install.sh'))) { try { cpR(join(top, 'install.sh'), appDir + '/'); } catch {} }
    if (depsChanged) {
      log && log('[update] зависимости изменились — npm install…');
      try {
        execSync('npm install --omit=dev --no-audit --no-fund', { cwd: appDir, stdio: 'ignore', timeout: 300000, env: { ...process.env, HOME: dataDir, npm_config_cache: join(dataDir, 'npm-cache'), npm_config_update_notifier: 'false' } });
      } catch (e) {
        log && log('[update] npm install не удался — откат на прежнюю версию');
        restorePrev(appDir, dataDir);
        return { ok: false, reason: 'npm install: ' + ((e && e.message) || e) + ' — откачено' };
      }
    }
    writeFileSync(join(tmp, 'pending.json'), JSON.stringify({ version: info.version, from: current, boots: 0, at: Date.now() }));
    rmSync(pkg, { force: true }); rmSync(stage, { recursive: true, force: true });
    log && log('[update] установлено v' + info.version + ' — перезапуск (systemd поднимет заново)');
    if (exit) setTimeout(() => process.exit(RESTART_EXIT_CODE), 400);
    return { ok: true, version: info.version, restarting: true };
  } catch (e) { return { ok: false, reason: (e && e.message) || String(e) }; }
}

export function restorePrev(appDir, dataDir) {
  const prev = join(dataDir, '.update', 'prev');
  if (!existsSync(join(prev, 'packages'))) return false;
  try { rmSync(join(appDir, 'packages'), { recursive: true, force: true }); cpR(join(prev, 'packages'), appDir + '/'); if (existsSync(join(prev, 'package.json'))) cpR(join(prev, 'package.json'), appDir + '/'); return true; } catch { return false; }
}

// Страж загрузки: после обновления нода должна прожить 120 с; три неудачных старта подряд → откат на prev.
export function bootGuard(appDir, dataDir, log, { okAfterMs = 120000, exit = true } = {}) {
  const p = join(dataDir, '.update', 'pending.json');
  let st = null; try { st = JSON.parse(readFileSync(p, 'utf8')); } catch { return { pending: false }; }
  st.boots = (st.boots || 0) + 1;
  if (st.boots > 3) {
    const ok = restorePrev(appDir, dataDir);
    try { rmSync(p, { force: true }); } catch {}
    log && log(`[update] v${st.version} трижды не поднялась — ${ok ? 'откат на v' + st.from + ', перезапуск' : 'откат не удался (нет prev)'}`);
    if (ok) { if (exit) setTimeout(() => process.exit(RESTART_EXIT_CODE), 300); return { pending: true, rolledBack: true }; }
    return { pending: true, rolledBack: false };
  }
  try { writeFileSync(p, JSON.stringify(st)); } catch {}
  const t = setTimeout(() => { try { rmSync(p, { force: true }); } catch {} log && log(`[update] v${st.version} работает — обновление закреплено`); }, okAfterMs);
  t.unref?.();
  return { pending: true, boots: st.boots, version: st.version };
}

// Планировщик: первая проверка через 60 с (URP_UPDATE_NOW=1 — через 5 с), затем раз в 60–120 мин.
export function startAutoUpdate({ version, appDir, dataDir, log, fetchImpl = fetch }) {
  const state = { enabled: true, lastCheck: 0, lastResult: '', nextAt: 0, writable: appWritable(appDir), timer: null };
  if (!state.writable) log && log('[update] ⚠ каталог ноды только для чтения — автообновление не сможет ставить пакеты; выполните sudo ./install.sh из свежего архива');
  const tick = async () => {
    state.lastCheck = Date.now();
    try {
      const r = await checkUpdate(version, fetchImpl);
      if (r.status === 'update') {
        state.lastResult = 'найдена v' + r.version + ' — устанавливаю'; log && log('[update] ' + state.lastResult);
        const ir = await installUpdate(version, appDir, dataDir, log, fetchImpl);
        if (!ir.ok) { state.lastResult = 'не удалось: ' + (ir.reason || ir.status); log && log('[update] ' + state.lastResult); }
        else return; // перезапуск
      } else if (r.status === 'latest') state.lastResult = 'актуальная версия v' + version;
      else state.lastResult = r.status + (r.reason ? ': ' + r.reason : '');
    } catch (e) { state.lastResult = 'ошибка проверки: ' + ((e && e.message) || e); log && log('[update] ' + state.lastResult); }
    schedule(nextDelay());
  };
  const schedule = (ms) => { if (state.timer) clearTimeout(state.timer); state.nextAt = Date.now() + ms; state.timer = setTimeout(() => tick().catch(() => {}), ms); state.timer.unref?.(); };
  schedule(process.env.URP_UPDATE_NOW ? 5000 : 60000);
  log && log(`[update] автообновление включено: зеркал ${FEEDS.length}, первая проверка через ${process.env.URP_UPDATE_NOW ? '5 с' : '60 с'}, затем раз в 60–120 мин (URP_AUTOUPDATE=0 — выключить)`);
  return { state, checkNow: tick, stop: () => { if (state.timer) clearTimeout(state.timer); state.timer = null; }, status: () => ({ enabled: true, writable: state.writable, lastCheck: state.lastCheck, lastResult: state.lastResult, nextAt: state.nextAt }) };
}
