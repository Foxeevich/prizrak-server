#!/usr/bin/env node
// node.js — точка входа узла-тайника. Запуск: `node src/node.js` или через Electron-обёртку.
// Конфиг из ENV: DD_PORT (8820), DD_HOST (0.0.0.0), DD_DATA (~/.prizrak-deaddrop),
// DD_MAX_BYTES, DD_MAILBOX_BYTES, DD_BLOB_BYTES, DD_ACK_TTL_MS, DD_SWEEP_MS.
// Реестр (Фаза 2): DD_PUBLIC — публичный URL узла для других; DD_SEEDS — список сид-узлов
// через запятую; DD_GOSSIP_MS — период госсипа (30с).
// Самоисцеление (Фазы 4–5): DD_RF — число копий (4); DD_HEAL_MS — период исцеления (20с).
import http from 'node:http';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { writeFileSync, appendFileSync } from 'node:fs';
import { loadOrCreateIdentity } from './identity.js';
import { Store } from './store.js';
import { Registry, makeRecord } from './registry.js';
import { Directory } from './directory.js';
import { makeHealer } from './healer.js';
import { createServer } from './server.js';
import { Bootstrap, dohChannel, httpsChannel } from './bootstrap.js';
import { DriveHub } from './drive.js';
import { fileURLToPath } from 'node:url';
import { appDirOf, bootGuard, startAutoUpdate } from './autoupdate.js';

// Версия узла — единый номер (GD0): выровнено с монорепо 2.x. Показывается в /status
// и /dd/health (отображаемая; протокол по ней не сверяется).
export const VERSION = '2.1.23';
// Корень доверия к авто-бутстрапу = публичный ключ мейнтейнера (тот же, что подписывает
// обновления). Подделать подписанный список сидов нельзя, откуда бы он ни пришёл.
const BOOT_PUB = (process.env.DD_BOOT_PUB || '1b50aa53633c2b4922f8a1deb3f3dea71f350fac80aae5f6061d9b7abc7a1a2e').trim();
const num = (v) => (v && Number(v) > 0 ? Number(v) : undefined);
const log = (...a) => { try { console.log(...a); } catch {} };

export function startNode(opts = {}) {
  const dataDir = opts.dataDir || process.env.DD_DATA || join(homedir(), '.prizrak-deaddrop');
  const port = Number(opts.port || process.env.DD_PORT || 8820);
  const host = opts.host || process.env.DD_HOST || '0.0.0.0';

  const identity = loadOrCreateIdentity(join(dataDir, 'identity.json'));
  // Полный Node ID (relayId) — в файл рядом с данными, чтобы оператор мог прочитать
  // его на удалённой машине без открытия /status (например, cat .../node-id.txt).
  try { writeFileSync(join(dataDir, 'node-id.txt'), identity.nodeId + '\n'); } catch {}
  const store = new Store(dataDir, {
    maxBytes: opts.maxBytes || num(process.env.DD_MAX_BYTES),
    maxPerMailboxBytes: opts.maxPerMailboxBytes || num(process.env.DD_MAILBOX_BYTES),
    maxBlobBytes: opts.maxBlobBytes || num(process.env.DD_BLOB_BYTES),
    ackTtlMs: opts.ackTtlMs || num(process.env.DD_ACK_TTL_MS),
  });
  const startedAt = Date.now();

  // Реестр узлов + собственная запись. DD_PUBLIC — публичный URL этого узла (для других).
  const registry = new Registry(join(dataDir, 'registry.json'));
  const publicUrl = (opts.publicUrl || process.env.DD_PUBLIC || `http://127.0.0.1:${port}`).replace(/\/$/, '');
  const seeds = (opts.seeds || process.env.DD_SEEDS || '').split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean);
  // Авто-бутстрап: подписанный список сид-узлов тянется из DNS-TXT(DoH) и HTTPS —
  // оператору НИЧЕГО прописывать не нужно (DD_SEEDS остаётся как ручное дополнение/оверрайд).
  // Отключить: DD_BOOT=0. Переопределить каналы: DD_BOOT_DOH / DD_BOOT_HTTPS / DD_BOOT_PUB.
  const bootOff = process.env.DD_BOOT === '0' || process.env.DD_BOOT === 'false';
  const boot = bootOff ? null : new Bootstrap({
    maintainerPubHex: BOOT_PUB,
    channels: [
      dohChannel(process.env.DD_BOOT_DOH || 'boot.prizrak.im'),
      httpsChannel(process.env.DD_BOOT_HTTPS || 'https://prizrak.im/.well-known/prizrak-boot.json'),
    ],
    cachePath: join(dataDir, 'bootstrap.json'),
    log,
  });
  // Фаза 6: метка домена отказа (оператор/ASN/страна) — для anti-Sybil diversity в размещении.
  const group = opts.group || process.env.DD_GROUP || '';
  const ownRecord = () => makeRecord(identity, [publicUrl], undefined, group);
  // Фаза 6c: приватный (bridge) узел НЕ регистрирует себя в общем реестре и не участвует в
  // госсипе — значит его нет ни в одном /registry/list, и цензор не может его выкачать.
  // Он раздаётся вне сети: оператор передаёт «билет-мост» (подписанную запись) доверенным серверам.
  const isPrivate = opts.private ?? (process.env.DD_PRIVATE === '1' || process.env.DD_PRIVATE === 'true');
  if (!isPrivate) registry.upsert(ownRecord());
  // Директория серверов (Фаза 6a): узлы несут и разносят подписанные записи homeserver'ов.
  const directory = new Directory(join(dataDir, 'directory.json'));

  const listPageMax = Number(opts.listPageMax || process.env.DD_LIST_MAX || 24);
  const powBits = Number(opts.powBits ?? process.env.DD_POW_BITS ?? 0); // 0 = PoW выключен (аддитивно)
  // Удалённый доступ к /status и /dd/claim по секретному ключу (иначе — только localhost).
  const statusKey = opts.statusKey || process.env.DD_STATUS_KEY || '';
  // getDrive отдаёт drive-хаб серверу для HTTP-эндпоинтов /drive/* (F2). Хаб создаётся ниже,
  // замыкание читает его актуальное значение на момент запроса.
  let driveHub = null;
  const handle = { autoUpdate: null };
  const server = createServer({ store, identity, registry, directory, version: VERSION, startedAt, maxBlobBytes: store.maxBlobBytes, listPageMax, listRate: opts.listRate || null, powBits, statusKey, getDrive: () => driveHub, getUpdate: () => (handle.autoUpdate ? handle.autoUpdate.status() : null) });

  // Ghost Drive порт (Фаза D2): приём воркеров Prizrak-Drive по WS /drive/v1.
  // АДДИТИВНО — включается только флагом DD_DRIVE=1 (без него узел ведёт себя как 2.0.0).
  // По умолчанию слушает на основном порту; DD_DRIVE_PORT — отдельный порт при желании.
  if (opts.drive ?? (process.env.DD_DRIVE === '1' || process.env.DD_DRIVE === 'true')) {
    const rf = Number(process.env.DD_DRIVE_RF || 3);
    const dp = Number(process.env.DD_DRIVE_PORT || 0);
    // Локальный держатель узла: бэкапы падают сюда сразу, не завися от онлайна воркеров.
    // Потолок DD_DRIVE_LOCAL_GB (по умолчанию 20 ГБ; 0 — выключить локальное хранилище).
    const localGB = process.env.DD_DRIVE_LOCAL_GB != null ? Number(process.env.DD_DRIVE_LOCAL_GB) : 20;
    const localDir = localGB > 0 ? join(dataDir, 'drive-local') : null;
    const localCapBytes = Math.max(0, Math.round(localGB * 1024 * 1024 * 1024));
    // Пиры для флота: эндпоинты других узлов из реестра (тот же список, что и у gossip'а).
    const drivePeers = () => {
      const set = new Set();
      for (const n of registry.nodes()) for (const e of (n.endpoints || [])) set.add(e.replace(/\/$/, ''));
      set.delete(publicUrl);
      return [...set];
    };
    if (dp > 0) {
      const ds = http.createServer((_q, s) => { s.writeHead(426); s.end('Prizrak-Drive: WS /drive/v1 only'); });
      ds.listen(dp, host, () => log(`[deaddrop] Ghost Drive: WS /drive/v1 на отдельном порту ${dp}`));
      driveHub = new DriveHub({ server: ds, nodeId: identity.nodeId, version: VERSION, rf, log, localDir, localCapBytes, publicUrl, peers: drivePeers, stateDir: dataDir });
    } else {
      driveHub = new DriveHub({ server, nodeId: identity.nodeId, version: VERSION, rf, log, localDir, localCapBytes, publicUrl, peers: drivePeers, stateDir: dataDir });
      log('[deaddrop] Ghost Drive порт включён: WS /drive/v1 (DD_DRIVE=1)');
    }
    // 2.1.18 (Fox 18.10): rf и окно офлайна — ЕДИНЫЙ источник правды — админка Банка (/api/drive/econ).
    // Узел периодически тянет их и применяет живьём (setRf/setOfflineSec в DriveHub): rf вырос → сразу
    // добираются копии, упал → снимаются лишние. Банк недоступен → DriveHub остаётся на последнем
    // сохранённом значении (drive-econ.json, прочитан в его конструкторе). Выключить: DD_DRIVE_ECON_URL=off.
    const econUrl = String(process.env.DD_DRIVE_ECON_URL || 'https://prizrak.paymoney.online/api/drive/econ').trim();
    if (econUrl && econUrl.toLowerCase() !== 'off') {
      const pullEcon = async () => {
        try {
          const r = await fetch(econUrl, { signal: AbortSignal.timeout(6000) });
          if (!r.ok) return;
          const j = await r.json();
          if (j && (j.rf != null || j.offlineSec != null) && driveHub) driveHub.applyEcon({ rf: j.rf, offlineSec: j.offlineSec });
        } catch {} // лёг Банк — молча остаёмся на сохранённом значении
      };
      pullEcon();
      const econMs = Math.max(60000, Number(process.env.DD_DRIVE_ECON_MS) || 120000); // 2 мин по умолчанию
      const econTimer = setInterval(pullEcon, econMs);
      econTimer.unref?.();
      handle._econTimer = econTimer;
    }
  }
  server.listen(port, host, () => {
    log(`[deaddrop] v${VERSION} слушает http://${host}:${port} · data=${dataDir}`);
    // Полный Node ID — заметным блоком, чтобы был виден в `journalctl -u prizrak-node`
    // и в `systemctl status prizrak-node` (последние строки журнала).
    log('');
    log('  ┌─ PRIZRAK NODE ──────────────────────────────────────────────────');
    log('  │ NODE ID (relayId) — для регистрации узла:');
    log(`  │   ${identity.nodeId}`);
    log(`  │ Статус (локально): http://127.0.0.1:${port}/status`);
    if (statusKey) log(`  │ Статус (удалённо): http://<ВАШ_IP>:${port}/status?key=${statusKey}`);
    log(`  │ Код привязки к аккаунту: curl "http://127.0.0.1:${port}/dd/claim?user=НИК:ДОМЕН"`);
    log(`  │ ID также записан в: ${join(dataDir, 'node-id.txt')}`);
    log('  └─────────────────────────────────────────────────────────────────');
    log('');
    if (seeds.length) log(`[deaddrop] сиды (заданы вручную): ${seeds.join(', ')}`);
    if (boot) log('[deaddrop] авто-бутстрап сидов включён (DNS-TXT + HTTPS, ключ мейнтейнера) — конфиг не требуется');
    if (isPrivate) {
      log('[deaddrop] 🔒 ПРИВАТНЫЙ (bridge) узел: в общий реестр НЕ анонсируется.');
      log('[deaddrop] билет-мост (передайте доверенным серверам в deaddropBridges):');
      log('  ' + JSON.stringify(ownRecord()));
    }
  });
  server.on('error', (e) => log(`[deaddrop] ошибка сервера: ${e.message}`));

  // Фаза 6d — опциональный стелс-фронт: наружу торчит TLS-туннель (неотличим от HTTPS),
  // HTTP узла проксируется на него. Включается PSK (DD_STEALTH_PSK). Требует packages/transport.
  const stealthPsk = opts.stealthPsk || process.env.DD_STEALTH_PSK;
  const stealthPort = Number(opts.stealthPort || process.env.DD_STEALTH_PORT || 8443);
  let stealth = null;
  if (stealthPsk) {
    import('./stealth-front.js').then(({ createStealthFront }) => {
      stealth = createStealthFront({ psk: stealthPsk, target: { host: '127.0.0.1', port } });
      stealth.listen(stealthPort, host, () => log(`[deaddrop] 🥷 стелс-фронт (TLS) слушает :${stealthPort} → узел на :${port}`));
      stealth.on('error', (e) => log(`[deaddrop] стелс-фронт ошибка: ${e.message}`));
    }).catch((e) => log(`[deaddrop] стелс-фронт не запущен: ${e.message}`));
  }

  const sweepMs = Number(opts.sweepMs || process.env.DD_SWEEP_MS || 60000);
  const sweep = setInterval(() => {
    const r = store.sweep();
    if (r.delBlobs || r.delAcks) log(`[deaddrop] уборка: −${r.delBlobs} протухших блобов, −${r.delAcks} старых ACK`);
    try { const st = store.stats(); if (st.blobs) log(`[deaddrop] в очереди: ${st.blobs} сообщ. для ${st.mailboxes} получателей · ${(st.bytes/1048576).toFixed(1)} МБ`); } catch {}
  }, sweepMs);
  sweep.unref?.();

  // Госсип реестра: анонсируем себя сидам/известным узлам и подтягиваем их списки.
  async function gossipOnce() {
    const self = ownRecord();
    registry.upsert(self); // heartbeat (свежий addedAt)
    const peers = new Set([...seeds, ...(boot ? boot.seeds() : [])]);
    for (const n of registry.nodes()) for (const e of n.endpoints) peers.add(e.replace(/\/$/, ''));
    peers.delete(publicUrl);
    for (const base of peers) {
      try {
        await fetch(base + '/registry/announce', { method: 'POST', body: JSON.stringify({ records: [self] }), signal: AbortSignal.timeout(5000) });
        const j = await (await fetch(base + '/registry/list', { signal: AbortSignal.timeout(5000) })).json();
        if (j && Array.isArray(j.records)) registry.upsertMany(j.records);
        // Разносим и директорию серверов (Фаза 6a): подтягиваем чужие подписанные записи.
        try { const d = await (await fetch(base + '/directory/list', { signal: AbortSignal.timeout(5000) })).json(); if (d && Array.isArray(d.records)) directory.upsertMany(d.records); } catch {}
      } catch {}
    }
  }
  const gossipMs = Number(opts.gossipMs || process.env.DD_GOSSIP_MS || 30000);
  let gossip = null;
  // Приватный (bridge) узел в госсипе не участвует: не анонсирует себя и не «светится» соединениями.
  if (opts.gossip !== false && !isPrivate) { gossipOnce(); gossip = setInterval(gossipOnce, gossipMs); gossip.unref?.(); }
  // Авто-бутстрап: разбираем подписанный список сидов (кэш из bootstrap.json — сразу,
  // свежий — по сети), при успехе тут же анонсируемся новым сидам. Не блокирует старт.
  let bootTimer = null;
  if (boot && opts.gossip !== false && !isPrivate) {
    const refresh = () => boot.resolve().then((s) => { if (s.length) gossipOnce(); }).catch(() => {});
    refresh();
    bootTimer = setInterval(refresh, Number(process.env.DD_BOOT_MS || 6 * 3600 * 1000));
    bootTimer.unref?.();
  }

  // Самоисцеление реплик (Фазы 4–5): backfill до RF, ACK-протухание, снятие лишних копий.
  const rf = Number(opts.rf || process.env.DD_RF || 4);
  const healOnce = makeHealer({ store, registry, identity }, { rf });
  const healMs = Number(opts.healMs || process.env.DD_HEAL_MS || 20000);
  let heal = null;
  if (opts.heal !== false) {
    heal = setInterval(() => { healOnce().then((r) => {
      if (r && (r.backfilled || r.droppedAck || r.droppedSurplus)) log(`[deaddrop] исцеление: +${r.backfilled} долив, −${r.droppedAck} доставлено, −${r.droppedSurplus} лишних`);
    }).catch(() => {}); }, healMs);
    heal.unref?.();
  }

  Object.assign(handle, {
    server, store, identity, registry, directory, rf, port, host, dataDir, startedAt, publicUrl, gossipOnce, healOnce, isPrivate, driveHub, ticket: ownRecord(),
    stop: () => { clearInterval(sweep); if (gossip) clearInterval(gossip); if (heal) clearInterval(heal); if (handle._econTimer) clearInterval(handle._econTimer); try { handle.autoUpdate && handle.autoUpdate.stop(); } catch {} try { driveHub && driveHub.close(); } catch {} try { server.close(); } catch {} try { stealth && stealth.close(); } catch {} },
  });
  return handle;
}

// Консольный запуск (systemd / вручную): + автообновление с зеркал (2.1.9). В настольном Prizrak-Node и Electron-обёртке
// startNode() вызывается из их кода — там свой updater, этот блок не выполняется.
if (import.meta.url === `file://${process.argv[1]}`) {
  // 2.1.19 (Fox 18.10): headless-узел (systemd/вручную) не должен падать от шального промис-реджекта/исключения —
  // логируем и продолжаем (в настольной Electron-обёртке свой глобальный перехватчик, этот блок там не выполняется).
  process.on('unhandledRejection', (r) => { try { log('\u26a0 unhandledRejection: ' + (r && r.message ? r.message : r)); } catch {} });
  process.on('uncaughtException', (e) => { try { log('\u26a0 uncaughtException: ' + (e && e.message ? e.message : e)); } catch {} });
  const n = startNode();
  // 2.1.22 (Fox 25.10): узел падал с node::OnFatalError → abort() (V8-фаталка; её НЕ ловит uncaughtException).
  // Чтобы знать причину точно: отчёт V8 о фаталке (куча/стек) + перехват строки фаталки из stderr + лог памяти — всё в dataDir.
  try { if (process.report) { process.report.reportOnFatalError = true; process.report.directory = n.dataDir; } } catch {}
  try { const _we = process.stderr.write.bind(process.stderr); process.stderr.write = (c, ...a) => { try { const str = typeof c === 'string' ? c : String(c); if (/FATAL|heap|out of memory|OnFatalError|Reached heap limit/i.test(str)) { try { appendFileSync(join(n.dataDir, 'crashes.log'), new Date().toISOString() + ' [v8-fatal] ' + str + (str.endsWith('\n') ? '' : '\n')); } catch {} } } catch {} return _we(c, ...a); }; } catch {}
  { const mb = (x) => Math.round((x || 0) / 1048576); const mt = setInterval(() => { try { const m = process.memoryUsage(); appendFileSync(join(n.dataDir, 'crashes.log'), new Date().toISOString() + ` [mem] rss=${mb(m.rss)}M heap=${mb(m.heapUsed)}/${mb(m.heapTotal)}M external=${mb(m.external)}M arrayBuffers=${mb(m.arrayBuffers)}M\n`); } catch {} }, 5 * 60 * 1000); if (mt.unref) mt.unref(); }
  const appDir = process.env.DD_AUTOUPDATE === '0' ? null : appDirOf(fileURLToPath(import.meta.url));
  if (appDir) {
    const g = bootGuard(appDir, n.dataDir, log);
    if (!g.rolledBack) n.autoUpdate = startAutoUpdate({ version: VERSION, appDir, dataDir: n.dataDir, log });
  } else if (process.env.DD_AUTOUPDATE === '0') log('[update] автообновление выключено (DD_AUTOUPDATE=0)');
}
