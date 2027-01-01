// server.js — Prizrak homeserver (v1.3).
// К 1.2 добавлено:
//   • Хранимая ЗАШИФРОВАННАЯ история сообщений с курсором (seq) — переживает
//     перезапуск клиента; доставка «пропущенного» при переподключении.
//   • Ретеншн: глобальный максимум (админ) + per-room срок, КЛАМПится к админскому.
//   • Хранилище медиа: несколько путей, добавление пути, общий лимит размера.
//   • Вывод версии сервера при старте.
import http from 'node:http';
import https from 'node:https';
import { readFileSync, createReadStream, statSync, existsSync } from 'node:fs';
import { createHash, createHmac, timingSafeEqual, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join, isAbsolute } from 'node:path';
import { WebSocketServer } from 'ws';
import { createRelay } from '../../relay/src/relay.js';
import { ensureOwnCert } from '../../transport/src/tls-cert.js';
import { createRendezvous } from '../../relay/src/rendezvous.js';
import { createUdpRelay } from '../../relay/src/udp-relay.js';
import { loadServerIdentity, publicKeys, DeaddropFed, makeGroupRecord, signStatsReport } from './deaddrop-fed.js';
import { Bootstrap, channelsFromConfig } from './bootstrap.js';
import { Store } from './store.js';
import { createClusterManager } from './cluster.js'; // кластер (active-active, по умолчанию выкл.)
import { startAutoUpdate, bootGuard, bootOk } from './autoupdate.js';
import { createColdTier, COLD_DAYS, GROUP_HOURS, CACHE_HOURS } from './coldtier.js';
import { createBackups } from './backup.js';
import { StorageManager } from './storage.js';
import { loadConfig } from './config.js';
import { makeFcm } from './fcm.js'; // встроенная отправка FCM (без отдельного релей-процесса)
import { parseUserId, hashPasswordAsync as hashPassword, verifyPasswordAsync as verifyPassword, newToken } from './accounts.js';
import { createOAuth } from './oauth.js';
import { pinMessage, makeRoom, canPost, addParticipant, roomFull, oldGroupMax, removeParticipant, publicView, canManage, canModerate, canEditAny, setRole, transferOwner, kick, ban, unban, setReadOnly, isBanned, isParticipant, setRoomReactions, setRoomSettings, memberCan, looksLikeRoomId, displayRoomName, mediaDriveDaysOf, setMemberTag, commentsOn, keepSet, keepMessage, unpinGone, isSecOff, setSecOff, secOffOf } from './rooms.js';
import { retentionSeconds, clampRetention, isValidRetention, RETENTION_NAMES } from './retention.js';
import { secById, secOpen, canReadSec, readersOf, secKeyRoom, sectionsOn, createSection, updateSection, deleteSection, closedReadersSnapshot, markStaleAfter, lockSupported, LOCK_REQ_MAX, isSecOwner, secPostAllowed, secCommentsOn } from './sections.js'; // 2.1.80: подпапки + замок группы
import { collectDriveHealth } from '../../client/src/drive-health.js'; // 2.1.55: «Статус Prizrak-Drive» в клиентах
import { buildPreview as buildLinkPreview, rateOk as previewRateOk } from './link-preview.js'; // 2.1.71: превью ссылок/картинок — сервером
import { ed25519 } from '@noble/curves/ed25519';
import { hexToBytes } from '@noble/hashes/utils';

function readVersion() {
  try { return readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'VERSION'), 'utf8').trim(); }
  catch { return 'dev'; }
}

export function createServer(overrides = {}) {
  const cfg = { ...loadConfig(), ...overrides };
  const fcm = makeFcm(cfg.push && cfg.push.sa); // своя отправка FCM, если у ноды задан ключ Firebase
  // `admin` в overrides (так его передают тесты и старые обёртки) — это тоже админ: раньше геттер `admin` из конфига
  // перетирался строкой, а список `admins` оставался пустым, и первый админ не получал флаг.
  if (overrides.admin && !overrides.admins) cfg.admins = [...new Set([...(Array.isArray(cfg.admins) ? cfg.admins : []), String(overrides.admin)])];
  let autoUpd = null; // самообновление (autoupdate.js), только при самостоятельном запуске по конфигу
  const { domain } = cfg;
  const VERSION = readVersion();
  const MEDIA_KINDS = ['voice', 'photo', 'video', 'file']; // 2.1.65: типы медиа для запрета приёма в личке

// ── Экономика Ghost Drive: кэш значений из админки Банка (/api/drive/econ). ──
// Фон обновляет цену/квоту/грейс/rf; при недоступности банка держим локальные дефолты.
const _econ = {
  freeQuotaGb: Number(cfg.driveFreeQuotaGb) || 3,
  pricePerGbMonth: Number(cfg.drivePricePerGbMonth) || 50,
  graceDays: Number(cfg.driveGraceDays) || 14,
  mediaHoldDays: Number(cfg.driveMediaHoldDays) || 3,
  rf: 3,
  offlineSec: 60,
  updatedAt: 0,
};
async function refreshEcon() {
  if (!cfg.bankEconUrl || String(cfg.bankEconUrl).toLowerCase() === 'off') return;
  try {
    const r = await fetch(cfg.bankEconUrl, { signal: AbortSignal.timeout(4000) });
    if (!r.ok) return;
    const j = await r.json();
    if (j && typeof j.pricePerGbMonth === 'number') {
      _econ.freeQuotaGb = Number(j.freeQuotaGb) || _econ.freeQuotaGb;
      _econ.pricePerGbMonth = Number(j.pricePerGbMonth) || _econ.pricePerGbMonth;
      _econ.graceDays = Number.isFinite(Number(j.graceDays)) ? Number(j.graceDays) : _econ.graceDays;
      _econ.mediaHoldDays = Number.isFinite(Number(j.mediaHoldDays)) ? Number(j.mediaHoldDays) : _econ.mediaHoldDays;
      _econ.rf = Number(j.rf) || _econ.rf;
      _econ.offlineSec = Number(j.offlineSec) || _econ.offlineSec;
      _econ.updatedAt = Number(j.updatedAt) || _econ.updatedAt;
    }
  } catch {}
}
// Ф2.3: база Банка (для аренды доп-места) выводится из bankEconUrl. Клиентская квота
// учитывает активный план пользователя (GET /api/drive/plan). Кэш на пользователя 30 c.
const _bankBase = () => String(cfg.bankEconUrl || '').replace(/\/api\/drive\/econ.*$/i, '') || '';
const _planCache = new Map(); // userId → { plan, at }
async function drivePlanOf(userId) {
  const c = _planCache.get(userId);
  if (c && (Date.now() - c.at) < 30000) return c.plan;
  const bb = _bankBase(); if (!bb) return null;
  try {
    const r = await fetch(bb + '/api/drive/plan?userId=' + encodeURIComponent(userId), { signal: AbortSignal.timeout(4000) });
    if (!r.ok) return null;
    const j = await r.json();
    const plan = j ? { extraGb: Number(j.extraGb) || 0, expiresAt: Number(j.expiresAt) || 0, active: !!j.active } : null;
    _planCache.set(userId, { plan, at: Date.now() });
    return plan;
  } catch { return null; }
}
refreshEcon();
const econTimer = setInterval(refreshEcon, Math.max(60000, Number(cfg.bankEconMs) || 300000));
if (econTimer && econTimer.unref) econTimer.unref();
  const store = new Store(cfg.storePath);
  // 21.09: настройки, заданные админом из приложения (срок хранения, пути/лимит медиа, зеркало обновлений),
  // живут в базе (`_meta admin:cfg`) и переживают перезапуск — раньше они держались только в памяти.
  const adminCfg = (() => { try { return JSON.parse(store._meta('admin:cfg') || '{}') || {}; } catch { return {}; } })();
  const saveAdminCfg = () => { try { store._meta('admin:cfg', JSON.stringify(adminCfg)); } catch {} };
  // 2.1.93 (Fox): UnifiedPush — приватный пуш-будильник для телефонов с убитым приложением (без Google).
  // Устройство регистрирует endpoint распространителя (ntfy и т.п.); когда приходит сообщение, а это устройство
  // НЕ онлайн по WS, сервер шлёт на endpoint пустой «wake» (без контента — приватность), телефон будит ОС, он
  // открывает E2E-сокет, забирает сообщение и показывает уведомление. Ключ: userId\0deviceId → {endpoint, at}.
  const pushEndpoints = (() => { try { return new Map(Object.entries(JSON.parse(store._meta('push:endpoints') || '{}'))); } catch { return new Map(); } })();
  const savePushEndpoints = () => { try { store._meta('push:endpoints', JSON.stringify(Object.fromEntries(pushEndpoints))); } catch {} };
  const pushKey = (u, d) => u + '\u0000' + d;
  const _pushLast = new Map();   // endpoint → ts последнего wake (анти-спам при пачках)
  if (adminCfg.historyRetention && isValidRetention(adminCfg.historyRetention)) cfg.historyRetention = adminCfg.historyRetention;
  if (Number(adminCfg.storageMaxBytes) > 0) cfg.storageMaxBytes = Number(adminCfg.storageMaxBytes);
  if (adminCfg.cluster && typeof adminCfg.cluster === 'object') cfg.cluster = { ...cfg.cluster, ...adminCfg.cluster }; // кластер: удалённая настройка админом перекрывает файл/env
  // Мультидомен: набор обслуживаемых доменов (adminCfg.domains — удалённая настройка — перекрывает файл/env; primary всегда включён).
  const domains = (() => { const base = Array.isArray(adminCfg.domains) && adminCfg.domains.length ? adminCfg.domains : (Array.isArray(cfg.domains) && cfg.domains.length ? cfg.domains : [domain]); const list = base.map((d) => String(d).trim().toLowerCase()).filter(Boolean); return list.includes(domain) ? list : [domain, ...list]; })();
  const isOurDomain = (d) => domains.includes(String(d || '').toLowerCase());
  // 2.1.25 (Fox 11.10): адрес UDP для звонков (rendezvous 8811 + udp-relay 8812). Клиенты шлют UDP НЕ на домен
  // (часто за Cloudflare — UDP туда не доходит), а на этот адрес. Режимы: off | auto (udp.<домен>, если резолвится,
  // иначе сам домен) | custom (свой адрес — напр. дешёвая VPS без Cloudflare, чтобы не светить IP основного сервера).
  if (!adminCfg.udp || typeof adminCfg.udp !== 'object') adminCfg.udp = { mode: 'auto', host: '', rzPort: 8811, relayPort: 8812 };
  // 2.1.92 (Fox 11.10): ФЛОТ UDP-нод звонков. Отдельные ноды (пакет prizrak-udp-relay на дешёвых VPS) сами
  // регистрируются раз в ~60 c: POST /_prizrak/udp/announce с общим токеном (adminCfg.udp.nodeToken, виден в
  // админке и задаётся при установке ноды). Сервер держит их список с живым статусом и отдаёт клиентам ВСЕ живые
  // адреса (клиент пробует по порядку, с запасом). В режиме auto сам сервер тоже нода (udp.<домен>/домен).
  if (!adminCfg.udp.nodeToken) { adminCfg.udp.nodeToken = randomBytes(18).toString('base64url'); try { saveAdminCfg(); } catch {} }
  const udpNodes = new Map();      // id → {host, rzPort, relayPort, version, ip, firstSeen, lastSeen}
  const UDP_NODE_TTL = 150000;     // нода жива, если announce был < 150 c назад (шлёт раз в 60 c)
  const udpNodeId = (h, rz, ur) => `${h}:${rz}:${ur}`;
  function udpAliveNodes() {
    const now = Date.now(), out = [];
    for (const [id, n] of udpNodes) { if (now - n.lastSeen > UDP_NODE_TTL) udpNodes.delete(id); else out.push(n); }
    return out.sort((a, b) => b.lastSeen - a.lastSeen);
  }
  let _udpAutoHost = null, _udpAutoAt = 0;
  async function udpAutoHost() {
    if (_udpAutoHost !== null && Date.now() - _udpAutoAt < 3600e3) return _udpAutoHost;
    _udpAutoAt = Date.now();
    try { const dns = await import('node:dns'); await dns.promises.resolve4('udp.' + domain); _udpAutoHost = 'udp.' + domain; }
    catch { _udpAutoHost = domain; }   // поддомена udp.<домен> нет — шлём на сам домен (если он не за Cloudflare)
    return _udpAutoHost;
  }
  // Полный список адресов для клиента: живые зарегистрированные ноды + (в auto) сам сервер. Без дублей.
  function udpNodeList(autoHost) {
    const u = adminCfg.udp || {}; if (u.mode === 'off') return [];
    const list = [], seen = new Set();
    const push = (h, rz, ur, country) => { h = String(h || '').trim(); if (!h) return; const id = udpNodeId(h, rz, ur); if (seen.has(id)) return; seen.add(id); list.push({ host: h, rzPort: Number(rz) || 8811, relayPort: Number(ur) || 8812, country: String(country || '') }); };
    if (u.mode === 'auto') push(autoHost || _udpAutoHost || ('udp.' + domain), u.rzPort || 8811, u.relayPort || 8812, '');  // сам сервер
    if (u.mode === 'custom' && u.host) push(u.host, u.rzPort || 8811, u.relayPort || 8812, '');                            // одиночный адрес (совместимость)
    for (const n of udpAliveNodes()) push(n.host, n.rzPort, n.relayPort, n.country);                                       // зарегистрированные ноды (в т.ч. в разных странах)
    return list;
  }
  function udpClientCfgWith(host) {
    const list = udpNodeList(host); if (!list.length) return null;
    const first = list[0];
    return { host: first.host, rzPort: first.rzPort, relayPort: first.relayPort, nodes: list };  // legacy-поля = первая нода (старые клиенты)
  }
  async function udpClientCfg() { return udpClientCfgWith(adminCfg.udp && adminCfg.udp.mode === 'custom' ? null : await udpAutoHost()); }
  function udpClientCfgSync() { return udpClientCfgWith(null); }   // для adminInfo: по кэшу udpAutoHost
  udpAutoHost().catch(() => {});   // прогреть кэш поддомена при старте
  const mediaDir = [...(cfg.storagePaths || [join(cfg.storePath ? dirname(cfg.storePath) : './data', 'media')]), ...((adminCfg.storagePaths || []).filter((p) => typeof p === 'string' && p))].filter((v, i, a) => a.indexOf(v) === i);
  const storage = new StorageManager({ paths: mediaDir, maxBytes: cfg.storageMaxBytes });
  const startedAt = Date.now();

  const domainOf = (u) => { const p = String(u == null ? '' : u).split(':'); return p.length === 2 ? p[1] : undefined; }; // строго user:domain (К2)
  const isLocal = (u) => isOurDomain(domainOf(u));
  const EDIT_WINDOW_MS = 48 * 3600 * 1000; // окно редактирования сообщений/постов (как в Telegram — 48ч)

  // ── Криптоидентичность сервера + федерация через сеть тайников (Фаза 3, опционально) ──
  // Ed25519 (mailbox/ACK) + X25519 (шифрование сервер→сервер). Публикуется в discovery.
  const dataDir = cfg.storePath ? dirname(cfg.storePath) : './data';
  // К7: своя TLS-пара реле/stealth в <data>/tls (если оператор не задал PRIZRAK_TLS_DIR сам).
  if (!process.env.PRIZRAK_TLS_DIR) { const own = ensureOwnCert(join(dataDir, 'tls')); if (own) process.env.PRIZRAK_TLS_DIR = own; }
  const serverIdentity = loadServerIdentity(join(dataDir, 'server-identity.json'));
  const cluster = createClusterManager({ cfg, serverIdentity, domain, log: console.log }); // no-op при cluster.enabled=false

  // ── Учёт доставленных сообщений (сетевая статистика) ───────────────────────────
  // Считаем КАЖДОЕ сообщение, реально доставленное ЛОКАЛЬНОМУ получателю этого сервера:
  // ЛС/группа (deliverLocal → новая запись истории), пост в канал/группу (fanoutChannelPost
  // локальным подписчикам + входящий channel-evt из федерации). Федеративно-корректно:
  // каждый сервер считает ТОЛЬКО свои локальные доставки → в сумме по сети без двойного счёта.
  // Приватность: только число. Без содержимого, без отправителя/получателя, без привязки к людям.
  let deliveredTotal = Number(store._meta('stats_delivered_total') || 0) || 0;
  let deliveredDirty = false;
  const bumpDelivered = (n = 1) => { deliveredTotal += n; deliveredDirty = true; };
  const persistDelivered = () => { if (!deliveredDirty) return; try { store._meta('stats_delivered_total', String(deliveredTotal)); deliveredDirty = false; } catch {} };

  // Админы сервера: ник ЛЮБОЙ (не обязательно root), можно несколько. Права даёт (а) флаг isAdmin
  // в аккаунте (в т.ч. выданный на лету), либо (б) совпадение с cfg.admins (localpart или полный id).
  // Ограничение подбора пароля/фразы: не больше 10 неудач за 15 минут на аккаунт (и на адрес).
  const _authFails = new Map(); // ключ → { n, until }
  const authLocked = (k) => { const r = _authFails.get(k); return !!(r && r.n >= 10 && Date.now() < r.until); };
  const authFail = (k) => { const now = Date.now(); let r = _authFails.get(k); if (!r || now > r.until) r = { n: 0, until: now + 15 * 60e3 }; r.n++; _authFails.set(k, r); if (_authFails.size > 50000) for (const [kk, v] of _authFails) if (v.until < now) _authFails.delete(kk); };
  // К3 (аудит 2026-09-19): «вход v2» — пароль не покидает устройство. Клиент выводит из пароля два ключа:
  // authKey (присылает нам вместо пароля; храним его солёный хэш) и wrapKey (шифрует копию ключей; нам не
  // присылается никогда). Старые аккаунты (v1, хэш самого пароля) переводятся при первом входе новой версией.
  const isKey64 = (x) => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x);
  const vpnLoginTokens = new Map(); // 2.1.88 🛡 Prizrak VPN: одноразовые токены входа по паролю (2 мин)
  const UPGRADE_REQUIRED = { error: 'Аккаунт переведён на новую защиту пароля — обновите приложение Призрак', code: 'upgrade-required' };
  const clientIp = (req) => String(req.headers['cf-connecting-ip'] || req.headers['x-real-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0] || req.socket?.remoteAddress || '').trim();
  // К5: ключи ЧАСТНЫХ каналов на сервере не храним — стираем оставшиеся с прежних версий (один раз при старте).
  try { let n = 0; for (const r of store.allRooms()) if (r && r.type === 'channel' && r.privacy !== 'public') n += store.clearChannelSecrets(r.id); if (n) console.log(`[homeserver] ключи частных каналов удалены с сервера: ${n}`); } catch {}
  // К2: ник из конфига дополняется СВОИМ доменом и сравнивается с полным userId (раньше хватало совпадения ника).
  const adminSet = new Set((cfg.admins || []).filter(Boolean).map((a) => String(a).includes(':') ? String(a) : `${a}:${domain}`));
  const isAdminUser = (uid) => {
    if (!uid || typeof uid !== 'string') return false;
    const a = store.getAccount(uid);
    if (a && a.isAdmin) return true;
    return adminSet.has(uid);
  };
  // Вшитые точки входа по умолчанию (как у приложения/узла) — федерация стартует САМА,
  // без правки конфига. Дальше PEX/реестр раскроют всю сеть. Оператор может переопределить
  // (deaddropNodes / DD_NODES) или выключить (DD_NODES=off или DD_BOOT=0).
  const DD_BAKED_SEEDS = 'http://81.163.253.85:8820,http://81.163.253.127:8820';
  const _ddRaw = cfg.deaddropNodes || process.env.DD_NODES;
  const _ddOff = String(_ddRaw || '').toLowerCase() === 'off' || process.env.DD_BOOT === '0';
  const ddNodes = (_ddOff ? '' : (_ddRaw || DD_BAKED_SEEDS)).split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean);
  // Локальный drive-узел для ПРОКСИ чанков (клиенты не достают 8820 снаружи — фаервол).
  // По умолчанию 127.0.0.1:8820 (узел на этом же хосте); переопределяется DD_DRIVE_LOCAL_URL.
  const _dh = { at: 0, map: null, p: null }; // кэш опроса /drive/health нод (2.1.55)
  const DRIVE_LOCAL_URL = String(process.env.DD_DRIVE_LOCAL_URL || (ddNodes.find((u) => /127\.0\.0\.1|localhost/.test(u)) || 'http://127.0.0.1:8820')).replace(/\/+$/, '');
  const _pubkeyCache = new Map(); // domain → {ed,x}
  async function resolvePubkeys(dom) {
    if (isOurDomain(dom)) return publicKeys(serverIdentity);
    if (_pubkeyCache.has(dom)) return _pubkeyCache.get(dom);
    try {
      const base = await resolveBaseUrl(dom);
      const j = await (await fetch(base + '/.well-known/prizrak/server', { signal: AbortSignal.timeout(4000) })).json();
      if (j && j.keys && j.keys.ed && j.keys.x) { _pubkeyCache.set(dom, j.keys); return j.keys; }
    } catch {}
    if (cfg.deaddropKeys && cfg.deaddropKeys[dom]) { _pubkeyCache.set(dom, cfg.deaddropKeys[dom]); return cfg.deaddropKeys[dom]; }
    return null;
  }
  // Фаза 6b — мультиканальный подписанный бутстрап сидов (корень доверия вшит, каналы — DoH/HTTPS/baked).
  let bootstrap = null;
  const bootCfg = cfg.deaddropBootstrap;
  if (bootCfg && bootCfg.maintainerPub) {
    bootstrap = new Bootstrap({
      maintainerPubHex: bootCfg.maintainerPub,
      channels: channelsFromConfig(bootCfg),
      cachePath: join(dataDir, 'deaddrop-bootstrap.json'),      // кэш последнего валидного бандла
      log: (...a) => console.log(...a),
    });
  }
  let ddfed = null;
  if (ddNodes.length || bootstrap) {
    ddfed = new DeaddropFed({
      identity: serverIdentity, domain, seeds: ddNodes,
      rf: Number(cfg.deaddropRF || process.env.DD_RF || 4),
      ownEndpoints: [cfg.resolver[domain] || `https://${domain}`], // как нас видят другие серверы
      peersCachePath: join(dataDir, 'deaddrop-peers.json'),        // ЖИВОЙ кэш узлов (не конфиг)
      bridges: cfg.deaddropBridges || [],                          // приватные bridge-узлы (Фаза 6c)
      bridgesCachePath: join(dataDir, 'deaddrop-bridges.json'),
      powBits: cfg.deaddropPowBits || 0,                           // admission-PoW (Фаза 6)
      resolvePubkeys,
      onReceive: async (path, body, from) => {
        // Переинжект принятого пакета в СВОЙ же сервер (loopback) — как обычный федеративный POST.
        try { await fetch(`http://127.0.0.1:${cfg.port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-prizrak-origin': from || '', 'x-prizrak-dd': ddSecret }, body: JSON.stringify(body) }); } catch {}
      },
      log: (...a) => console.log(...a),
    });
  }

  // Ф2.5 «личный диск»: nodeId (Storage node ID) владельца → endpoint его узла. Сначала из
  // живого набора федерации (relayId=nodeId), затем — кэш проб /status по эндпоинтам флота.
  const _pinCache = new Map(); // nodeId(lower) → { endpoint, at }
  // Ф2.5 v2: карта «ID ДИСКА → узел, к которому он сейчас подключён». Узел на POST /drive/gossip отвечает
  // своим списком дисков ({driveId,cap,used,free}); тело шлём ПУСТОЕ, чтобы ничего ему не подсовывать
  // (ingestGossip срабатывает только при endpoint+drives в запросе). Так владелец вводит ID своего диска,
  // а инфраструктура сама находит, где он воткнут — и переезд диска на другой узел ничего не ломает.
  const _driveMap = new Map(); // driveId → { endpoint, nodeId, free, at }
  let _driveMapAt = 0, _driveMapBusy = null;
  // Прямые входы Drive из конфига (driveEdges) — тоже часть флота для пинов/переноса (21.09).
  const driveEdgeUrls = () => String(cfg.driveEdges || '').split(',').map((u) => u.trim().replace(/\/+$/, '')).filter(Boolean);
  async function refreshDriveMap() {
    if (_driveMapBusy) return _driveMapBusy;
    const eps = [...new Set([DRIVE_LOCAL_URL, ...driveEdgeUrls(), ...ddNodes, ...((ddfed && ddfed.nodes) ? ddfed.nodes.map((n) => n.endpoint) : [])].map((u) => String(u).replace(/\/+$/, '')).filter(Boolean))];
    _driveMapBusy = (async () => {
      await Promise.all(eps.map(async (ep) => {
        let nodeId = null;
        try { const h = await fetch(ep + '/dd/health', { signal: AbortSignal.timeout(3000) }); if (h.ok) { const j = await h.json(); if (j && j.nodeId) { nodeId = String(j.nodeId).toLowerCase(); _pinCache.set(nodeId, { endpoint: ep, at: Date.now() }); } } } catch {}
        try {
          const r = await fetch(ep + '/drive/gossip', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(4000) });
          if (!r.ok) return; const j = await r.json();
          for (const d of ((j && j.drives) || [])) if (d && d.driveId) _driveMap.set(String(d.driveId).toLowerCase(), { endpoint: (j.endpoint || ep).replace(/\/+$/, ''), nodeId, free: d.free || 0, at: Date.now() });
        } catch {}
      }));
      _driveMapAt = Date.now(); _driveMapBusy = null;
    })();
    return _driveMapBusy;
  }
  /** pin — ID УЗЛА или ID ДИСКА. → { endpoint, nodeId, kind } | null. */
  async function resolvePin(pin) {
    if (!pin) return null;
    const ep0 = await resolvePinEndpoint(pin);
    if (ep0) { const c = _pinCache.get(pin); return { endpoint: ep0, nodeId: pin, kind: 'node', free: 0, at: (c && c.at) || Date.now() }; }
    let d = _driveMap.get(pin);
    if (!d || (Date.now() - d.at) > 60000) { await refreshDriveMap(); d = _driveMap.get(pin); }
    if (!d) return null;
    return { endpoint: d.endpoint, nodeId: d.nodeId || null, kind: 'drive', free: d.free, at: d.at };
  }
  async function resolvePinEndpoint(pin) {
    if (!pin) return null;
    const fromFed = ddfed && ddfed.nodes && ddfed.nodes.find((n) => String(n.relayId || '').toLowerCase() === pin);
    if (fromFed && fromFed.endpoint) return String(fromFed.endpoint).replace(/\/+$/, '');
    const c = _pinCache.get(pin);
    if (c && (Date.now() - c.at) < 60000) return c.endpoint;
    const eps = [...new Set([DRIVE_LOCAL_URL, ...driveEdgeUrls(), ...ddNodes, ...((ddfed && ddfed.nodes) ? ddfed.nodes.map((n) => n.endpoint) : [])].map((u) => String(u).replace(/\/+$/, '')).filter(Boolean))];
    // ⚠️ Узел отдаёт /status как HTML-страницу — r.json() на ней падал, и «личный диск» (Ф2.5) НЕ работал
    // ни для одного узла: pin никогда не резолвился и молча игнорировался (найдено 10.09). JSON с nodeId
    // отдаёт /dd/health.
    await Promise.all(eps.map(async (ep) => {
      try {
        const r = await fetch(ep + '/dd/health', { signal: AbortSignal.timeout(3000) });
        if (!r.ok) return;
        const j = await r.json();
        if (j && j.nodeId) _pinCache.set(String(j.nodeId).toLowerCase(), { endpoint: ep, at: Date.now() });
      } catch {}
    }));
    const hit = _pinCache.get(pin);
    return hit ? hit.endpoint : null;
  }

  // 21.09: Prizrak-Drive как второй уровень за homeserver'ом (claude/Prizrak-drive-tiering.md). Настройки —
  // adminCfg.tier { days, minKb, drives[] } из панели администратора; движок — coldtier.js.
  if (!adminCfg.tier || typeof adminCfg.tier !== 'object') adminCfg.tier = { days: 0, minKb: 256, drives: [] };
  const coldTier = createColdTier({
    storage, domain, edPriv: serverIdentity.edPriv, getCfg: () => adminCfg.tier,
    fleet: () => [...new Set([DRIVE_LOCAL_URL, ...driveEdgeUrls(), ...ddNodes, ...((ddfed && ddfed.nodes) ? ddfed.nodes.map((n) => n.endpoint) : [])].map((u) => String(u).replace(/\/+$/, '')).filter(Boolean))],
    resolvePin, meta: (k, v) => store._meta(k, v), log: (m) => console.log(`[homeserver ${domain}] [drive] ${m}`),
    // 2.1.57: срок «вложения группы → Drive» — текущая настройка комнаты, если она живёт у нас.
    groupDays: (e) => { if (!e || !e.room) return 0; const r = store.getRoom(e.room); return r ? mediaDriveDaysOf(r.mediaDriveDays) : 0; },
  });
  storage.cold = { fetch: (c) => coldTier.fetchCold(c) };
  storage.onColdRemove = (ids, cold, id) => { if (cold && cold.pack) coldTier.packRelease(cold.pack, id); else coldTier.enqueueDelete(ids); }; // 2.1.81: файл из пачки — мусор в пачке
  if (cfg.storePath) coldTier.start();
  storage.onPressure = () => { try { coldTier.runSoon(); } catch {} }; // 2.1.82: диск почти полон — увезти старое на Drive вне очереди
  // 2.1.82: снимок базы каждый час (на диск сервера) + раз в сутки зашифрованная копия на Prizrak-Drive.
  const backups = createBackups({ store, storage, coldTier, domain, log: (m) => console.log(`[homeserver ${domain}] [backup] ${m}`) });
  if (cfg.storePath && process.env.PRIZRAK_BACKUPS !== 'off') backups.start();
  // Перед чтением блоба: если он «остыл» (лежит на Drive), собрать на диск; отметить обращение.
  const hotMedia = async (id) => { if (!id || !storage.has(id)) return; try { await storage.ensureLocal(id); } catch (e) { const err = new Error('файл на Prizrak-Drive временно недоступен: ' + ((e && e.message) || e)); err.code = 503; throw err; } storage.touch(id); };

  // Текущий срок «на Drive» для помеченного блоба: настройка своей комнаты, иначе срок, пришедший с файлом.
  const groupDaysFor = (mt) => { if (!mt || !mt.rdd) return 0; const r = mt.room ? store.getRoom(mt.room) : null; return r ? mediaDriveDaysOf(r.mediaDriveDays) : mt.rdd; };
  // 2.1.57: вложение группы — метка для «через N дней на Drive» + проверка права «медиа» у участника.
  // Своя комната: срок из её настроек, чужая (другой сервер) — присланный клиентом срок, клампится в 1..7.
  function groupMediaTag(me, roomId, dd, peer = null) {
    // 2.1.74: файл лички — метка пары [я, собеседник]: чистим по сроку автоудаления переписки (pruneAll → pruneDmMedia).
    if ((!roomId || typeof roomId !== 'string') && typeof peer === 'string' && peer && peer !== me && peer[0] !== '!') return { dm: [me, peer] };
    if (!roomId || typeof roomId !== 'string' || roomId[0] !== '!') return {};
    const r = store.getRoom(roomId);
    if (r) {
      if (r.type === 'group' && !(r.members || []).includes(me) && !canManage(r, me)) return { error: 'Вы не участник этой группы' };
      if (r.type === 'group' && !memberCan(r, me, 'sendMedia')) return { error: 'В этой группе вам нельзя отправлять медиа' };
      return { room: roomId, rdd: mediaDriveDaysOf(r.mediaDriveDays) };
    }
    return { room: roomId, rdd: mediaDriveDaysOf(dd) };
  }
  // Эффективный ретеншн для записи истории (кламп per-room к админскому).
  // Срок строки: глобальный админский, для комнат — их срок, для ЛИЧКИ — общий срок автоудаления пары
  // (dm_retention: включил один участник — действует у обоих, на обоих серверах). Пир строки: from
  // (входящее) или sp (своя selfsync-копия). Всегда клампится к админскому.
  // 2.1.82 (Fox 03.10: «история хранится на сервере бессрочно; удаление — только явным действием»): срок хранения из админки
  // к ИСТОРИИ больше не применяется сам по себе. Строка удаляется по сроку, только если автоудаление включили явно — в комнате
  // (её админ) или в личке (собеседник/я); админский срок лишь ограничивает такой выбор сверху (кламп), как и раньше.
  const ARCHIVE_MAX_BYTES = Math.max(64 * 1024 * 1024, Number(process.env.PRIZRAK_ARCHIVE_MAX_BYTES) || 2 * 1024 * 1024 * 1024); // 2.1.82: архив переписки одного аккаунта
  const explicitTtl = (name) => (name && isFinite(retentionSeconds(name)) ? clampRetention(name, cfg.historyRetention) : null);
  function effectiveSecondsFor(entry, userId = null, ctx = null) {
    let name = 'forever';
    if (entry.roomId) { const r = store.getRoom(entry.roomId); const e = explicitTtl(r && r.retention); if (e) name = e; if (e && entry.msgId && Array.isArray(r.keep) && r.keep.some((x) => x && x.msgId === entry.msgId)) name = 'forever'; } // 2.1.100: «не удалять»
    else if (ctx && ctx.dm && ctx.dm.size && entry.envelope) {
      const env = entry.envelope; const peer = env.from && env.from !== userId ? env.from : (env.sp || null);
      const rec = peer ? ctx.dm.get(peer) : null; const e = explicitTtl(rec && rec.ttl); if (e) name = e;
    }
    return retentionSeconds(name);
  }
  // Пользователя можно не сканировать вовсе: нет личек со сроком и нет комнат со сроком.
  let _roomsWithRetention = null, _roomsWithRetentionAt = 0;
  function needScan(userId, ctx) {
    if (ctx && ctx.dm && ctx.dm.size) return true;
    if (Date.now() - _roomsWithRetentionAt > 60000) { try { _roomsWithRetention = store.allRooms().some((r) => r && explicitTtl(r.retention)); } catch { _roomsWithRetention = true; } _roomsWithRetentionAt = Date.now(); }
    return !!_roomsWithRetention;
  }
  function dmMediaTtl(pair) {
    const [a, b] = pair; const local = isLocal(a) ? a : isLocal(b) ? b : null; if (!local) return Infinity;
    const other = local === a ? b : a; const rec = store.dmRetention(local, other);
    const e = explicitTtl(rec && rec.ttl); return e ? retentionSeconds(e) : Infinity;
  }
  // 2.1.81 (G1) → 2.1.82: журнал комнаты чистится по сроку, ТОЛЬКО если админ комнаты сам включил автоудаление (срок сервера
  // к журналу не применяется — в 2.1.81 применялся, это была ошибка). Участникам — `room-pruned` с ПОИМЁННЫМ списком msgId
  // (порциями по 500), без «всё до номера»: клиент удаляет у себя только перечисленное. Каждая чистка — в журнал удалений.
  function pruneRoomJournals() {
    let n = 0;
    for (const r of store.allRooms()) {
      if (!r || !r.id || !isRoomLocal(r.id)) continue;
      const name = explicitTtl(r.retention); if (!name) continue;
      const sec = retentionSeconds(name); if (!isFinite(sec) || sec <= 0) continue;
      const cutoff = Date.now() - sec * 1000;
      try { const gc = store.commentsPruneOlder(r.id, cutoff); if (gc.length) store.logDel('retention-room', { target: r.id, n: gc.length, detail: 'комментарии, срок комнаты ' + name }); } catch {} // 2.1.83
      let gone = []; try { gone = store.pruneChannelPostsOlder(r.id, cutoff, 5000, keepSet(r)); } catch { continue; } // 2.1.100: помеченные «не удалять» остаются
      if (!gone.length) continue;
      n += gone.length;
      store.logDel('retention-room', { target: r.id, n: gone.length, detail: 'срок комнаты ' + name });
      const ids = gone.map((g) => g.msgId).filter(Boolean);
      try { if (unpinGone(r, ids)) { store.saveRoom(r); broadcastRoomSettings(r); } } catch {} // 2.1.100: закрепы стёртого — долой
      const users = new Set([r.owner, ...(r.admins || []), ...(r.moderators || []), ...(r.members || []), ...(r.subscribers || [])].filter(Boolean));
      for (let i = 0; i < ids.length; i += 500) { const ev = { type: 'room-pruned', roomId: r.id, before: cutoff, msgIds: ids.slice(i, i + 500) }; for (const u of users) notifyUser(u, ev); }
    }
    return n;
  }
  function pruneAll() {
    const removed = store.pruneHistory(effectiveSecondsFor, needScan);
    if (removed) store.logDel('retention-history', { n: removed, detail: 'автоудаление лички/комнаты, включённое явно' }); // 2.1.82
    try { store.pruneQueues(); } catch {} // очереди per-device живут 14 дней (ДОСТАВКА 2.0), не бесконечно
    try { store.prunePurged(); store.pruneFedPending(); } catch {} // журнал стёртых msgId — 30 дней; верификация федерации — 48 ч
    try { store.pruneScheduled(400 * 24 * 3600 * 1000); } catch {} // забытые отложенные — через год
    // 2.1.82: файлы живут столько же, сколько их сообщения — срок сервера к ним не применяется (раньше pruneOlderThan стирал по нему всё).
    const media = 0;
    // 2.1.57: у вложений групп — тот же срок, что у истории группы; 2.1.82 — только если автоудаление комнаты включено явно.
    let groupMedia = 0;
    try { groupMedia = storage.pruneGroupMedia((e) => { const r = store.getRoom(e.room); const nm = explicitTtl(r && r.retention); return nm ? retentionSeconds(nm) : Infinity; }); } catch {}
    // 2.1.74 (Fox 29.09): файлы личек — по сроку автоудаления пары (dm_retention у нашего участника), клампится к админскому.
    let dmMedia = 0;
    try { dmMedia = storage.pruneDmMedia(dmMediaTtl); } catch {}
    if (groupMedia + dmMedia) store.logDel('retention-media', { n: groupMedia + dmMedia, detail: 'файлы по явному сроку автоудаления' });
    // 2.1.81 (G1): журнал комнаты (группы на общем ключе, каналы) — по сроку автоудаления комнаты (клампится к админскому).
    let journal = 0;
    try { journal = pruneRoomJournals(); } catch {}
    return { history: removed, media, groupMedia, dmMedia, journal };
  }

  // Live WebSocket
  const live = new Map();
  // Presence по РЕАЛЬНОЙ активности приложения (передний план), а не по тому, что фоновый сокет висит
  // 24/7. Клиент шлёт POST /presence 'active' раз в ~40с на переднем плане и 'away' при сворачивании.
  // 2.1.58 (Fox 22.09 «как считается last seen?»): по УСТРОЙСТВАМ. userId → Map(deviceId → ts последней 'active',
  // 0 = ушёл). «В сети» — если активно ЛЮБОЕ устройство (свёрнутый телефон не гасит компьютер, за которым сидят).
  // «Был(а)» пишется ТОЛЬКО из реальной активности — закрытие фонового сокета её больше не сдвигает.
  // Кто хоть раз слал presence, помечен навсегда (meta presc:<user>) — после перезапуска сервера фоновый сокет
  // такого пользователя не считается «в сети» до первого настоящего 'active'.
  const lastActive = new Map();
  const ACTIVE_TTL = 75000;       // не пришло 'active' за 75с → offline (клиенты пингуют раз в 40с)
  const _presClient = new Map();  // userId → true/false (кеш флага presc)
  const isPresenceClient = (u) => { if (lastActive.has(u)) return true; if (_presClient.has(u)) return _presClient.get(u); let v = false; try { v = store._meta('presc:' + u) === '1'; } catch {} _presClient.set(u, v); return v; };
  const markPresenceClient = (u) => { if (_presClient.get(u) === true) return; _presClient.set(u, true); try { store._meta('presc:' + u, '1'); } catch {} };
  const devManifestOf = (u) => { try { const v = store._meta('devman:' + u); return v ? JSON.parse(v) : null; } catch { return null; } };
  // Настройка «никому не показывать, когда я в сети» (privacy.lastSeen = 'nobody') — для собеседников и федерации.
  const presenceHidden = (userId) => { try { const pv = store.getPrivacy(userId); return !!(pv && pv.lastSeen === 'nobody'); } catch { return false; } };
  const presenceView = (userId) => presenceHidden(userId) ? { online: false, lastSeen: 0, hidden: true } : presenceOf(userId);
  function presenceOf(userId) {
    if (isPresenceClient(userId)) {
      const devs = lastActive.get(userId); let newest = 0;
      if (devs) for (const t of devs.values()) if (t > newest) newest = t;
      const online = !!newest && (Date.now() - newest) < ACTIVE_TTL;
      return { online, lastSeen: online ? Date.now() : store.getLastSeen(userId) };
    }
    // Старый клиент (не шлёт presence-сигнал) → по сокету, как раньше (обратная совместимость).
    const online = live.has(userId);
    return { online, lastSeen: online ? Date.now() : store.getLastSeen(userId) };
  }
  // 2.1.75 (00o, Fox 29.09 «5 участников, 1 в сети» — врёт): «в сети» в группе считаем ТАК ЖЕ, как в личке —
  // по активности устройств (presenceView: 'active' за 75 с, скрывшие «в сети» не считаются), а не по открытому сокету.
  // Участников с других серверов спрашиваем пачкой у их сервера (federation/v1/presence-batch; старый сервер — по
  // одному GET, не больше 30), кеш 60 с на пользователя; ответ не успел за 2 с — не считаем. Итог комнаты — кеш 30 с.
  const _remotePres = new Map();   // userId → { online, at }
  const _roomOnline = new Map();   // roomId → { n, at }
  const REMOTE_PRES_TTL = 60000, ROOM_ONLINE_TTL = 30000;
  async function refreshRemotePresence(users) {
    const byDom = new Map(); const now = Date.now();
    for (const u of users) { const c = _remotePres.get(u); if (c && now - c.at < REMOTE_PRES_TTL) continue; const d = domainOf(u); if (!d) continue; if (!byDom.has(d)) byDom.set(d, []); byDom.get(d).push(u); }
    await Promise.all([...byDom].map(async ([dom, list]) => {
      try {
        const base = await resolveBaseUrl(dom); const ids = list.slice(0, 500);
        const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 2000);
        let r; try { r = await fetch(`${base}/_prizrak/federation/v1/presence-batch`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(signFed(dom, '/_prizrak/federation/v1/presence-batch', { userIds: ids })), signal: ctl.signal }); } finally { clearTimeout(t); }
        if (r && r.ok) { const j = await r.json(); const m = (j && j.presence) || {}; for (const u of ids) _remotePres.set(u, { online: !!(m[u] && m[u].online), at: Date.now() }); return; }
        // старый сервер: по одному, не больше 30
        await Promise.all(ids.slice(0, 30).map(async (u) => { try { const c2 = new AbortController(); const t2 = setTimeout(() => c2.abort(), 2000); const r2 = await fetch(`${base}/_prizrak/federation/v1/presence?userId=${encodeURIComponent(u)}`, { signal: c2.signal }).finally(() => clearTimeout(t2)); if (r2.ok) { const j2 = await r2.json(); _remotePres.set(u, { online: !!(j2 && j2.online), at: Date.now() }); } } catch {} }));
      } catch {}
    }));
  }
  function roomUsers(room) { return [...new Set([room.owner, ...(room.admins || []), ...(room.moderators || []), ...(room.members || []), ...(room.subscribers || [])].filter(Boolean))]; }
  function roomOnlineCount(room) { // синхронно: свои — по активности, чужие — из кеша
    if (!room) return 0; let n = 0;
    for (const u of roomUsers(room)) { if (isLocal(u)) { if (presenceView(u).online) n++; } else { const c = _remotePres.get(u); if (c && c.online) n++; } }
    return n;
  }
  async function roomOnlineCountFresh(room) {
    if (!room) return 0; const c = _roomOnline.get(room.id); if (c && Date.now() - c.at < ROOM_ONLINE_TTL) return c.n;
    const users = roomUsers(room); const remote = users.filter((u) => !isLocal(u));
    if (remote.length && remote.length <= 2000) { try { await Promise.race([refreshRemotePresence(remote), new Promise((r) => setTimeout(r, 2500))]); } catch {} }
    const n = roomOnlineCount(room); _roomOnline.set(room.id, { n, at: Date.now() }); return n;
  }
  // MD2: конверт с toDevice пушим ТОЛЬКО на сокет этого устройства (иначе — всем сокетам юзера).
  function notify(userId, entry) { const set = live.get(userId); if (set) for (const ws of set) { if (entry.toDevice != null && ws._deviceId !== entry.toDevice) continue; try { ws.send(JSON.stringify({ type: 'message', envelope: entry.envelope, seq: entry.seq, at: entry.at })); } catch {} } }
  function notifyEvent(userId, obj) { const set = live.get(userId); if (set) for (const ws of set) { try { ws.send(JSON.stringify(obj)); } catch {} } }
  // 2.1.93 (Fox): разбудить ОФФЛАЙН-устройства получателя пуш-будильником (UnifiedPush). Контент не шлём.
  function wakePush(userId) {
    try {
      if (!pushEndpoints.size) return;
      const online = new Set(); const set = live.get(userId); if (set) for (const ws of set) if (ws._deviceId) online.add(ws._deviceId);
      const now = Date.now(); const pref = userId + '\u0000';
      for (const [k, rec] of pushEndpoints) {
        if (!k.startsWith(pref)) continue;
        const d = k.slice(pref.length);
        if (online.has(d)) continue;                       // онлайн по WS — и так получит
        if (!rec) continue;
        const _m = rec.method || 'ntfy';                   // старые записи без method = ntfy (обратная совместимость)
        const _dst = rec.endpoint || rec.token; if (!_dst) continue;   // адресат (endpoint для ntfy, token для fcm/apns)
        if (now - (_pushLast.get(_dst) || 0) < 4000) continue;  // не чаще раза в 4 с на адресата
        _pushLast.set(_dst, now);
        if (_m === 'fcm' || _m === 'apns') {
          // Встроенная отправка: если у ноды есть свой ключ Firebase — шлём FCM САМИ, без релея.
          if (_m === 'fcm' && fcm && fcm.ready) { if (!rec.token) continue; fcm.wake(rec.token).catch(() => {}); continue; }
          // Иначе — контентлесс wake через push-gateway/релей (держит FCM/APNs-ключи). Своего контента НЕ шлём.
          const _relay = rec.gateway || ((cfg && cfg.push && cfg.push.relay) || '');
          if (!_relay || !rec.token) continue;
          const _hdr = { 'content-type': 'application/json' };
          const _rs = (cfg && cfg.push && cfg.push.relaySecret) || '';
          if (_rs) _hdr.authorization = 'Bearer ' + _rs;    // аутентификация узла на релее
          try { fetch(_relay, { method: 'POST', headers: _hdr, body: JSON.stringify({ method: _m, token: rec.token }), signal: AbortSignal.timeout(6000) }).catch(() => {}); } catch {}
          continue;
        }
        // ntfy/UnifiedPush: пустой wake прямо на endpoint распространителя (co-located с home-сервером).
        const ep = rec.endpoint; if (!ep) continue;
        try { fetch(ep, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'wake', signal: AbortSignal.timeout(6000) }).catch(() => {}); } catch {}
      }
    } catch {}
  }
  // ── ДОСТАВКА 2.0: выдача неподтверждённого устройству (на коннекте и повтором) ─────────────
  // Кадры очередей несут qid — ack-клиент подтверждает их курсором `q`; легаси — двигаем сразу.
  const PUSH_CAP = 300;
  function sendPending(ws, userId, from, initial) {
    const dev = ws._deviceId, adv = !ws._ack;
    const send = (o) => { try { ws.send(JSON.stringify(o)); } catch {} };
    const rows = store.historySince(userId, from, dev, PUSH_CAP);
    // Устаревшие служебные сигналы «пересобери сессию» (rekey старше 10 мин) не отдаём: клиент на догоне
    // получал их десятками от вернувшихся устройств и на каждый гнал рукопожатия/повторы (старт вис).
    const nowT = Date.now();
    for (const e of rows) { if (e.envelope && e.envelope.rekey && nowT - e.at > 600000) continue; send({ type: 'message', envelope: e.envelope, seq: e.seq, at: e.at }); }
    if (ws._ack && rows.length >= PUSH_CAP) send({ type: 'backlog', more: true }); // ещё есть → клиент доберёт по HTTP
    const opt = { advance: adv, limit: PUSH_CAP };
    for (const r of store.drainReceipts(userId, dev, opt)) send({ type: 'receipt', from: r.from, msgIds: r.msgIds, status: r.status, at: r.at || null, qid: r._qid, ...(r.dev ? { dev: r.dev } : {}) });
    for (const d of store.drainDeletions(userId, dev, opt)) send({ type: 'delete', msgId: d.msgId, roomId: d.roomId || null, qid: d._qid });
    for (const p of store.drainConvPurges(userId, dev, opt)) send({ type: 'conv-purge', peer: p.peer || null, msgIds: p.msgIds || [], mediaIds: p.mediaIds || [], at: p.at || 0, seq: p.seq || 0, self: !!p.self, qid: p._qid });
    for (const e of store.drainEdits(userId, dev, opt)) send({ type: 'edit', msgId: e.msgId, roomId: e.roomId || null, envelope: e.envelope, seq: e.seq, qid: e._qid });
    for (const room of store.drainInvites(userId, dev, opt)) { const qid = room._qid; const r = { ...room }; delete r._qid; send({ type: 'invited', room: r, qid }); }
    // Отложенные запросы ключа канала: владелец/админ, зайдя, раздаст ключи просителям.
    for (const kr of store.drainKeyReqs(userId, dev, opt)) send({ type: 'channel-keyreq', roomId: kr.roomId, from: kr.from, qid: kr._qid });
    for (const d of store.drainDlv(userId, dev, opt)) send({ type: 'dlv', peer: d.peer, msgIds: d.msgIds || [], state: d.state, code: d.code || null, at: d.at || null, qid: d._qid });
    for (const d of store.drainLegacyEv(userId, dev, opt)) send({ type: 'legacy', ...d, qid: d._qid, _qid: undefined });
    for (const d of store.drainLoginEv(userId, dev, opt)) if (!d.expiresAt || d.expiresAt > Date.now()) send({ ...d, qid: d._qid, _qid: undefined });
    ws._pushAt = Date.now();
    return rows.length;
  }
  // Повтор неподтверждённого для ack-сокетов: раз в REPUSH_MS отдаём всё, что старше REPUSH_MS
  // и ещё не подтверждено ack-курсором. Клиент дедуплицирует (окно повтора ратчета + seen по msgId).
  const REPUSH_MS = Math.max(500, Number(process.env.PRIZRAK_REPUSH_MS) || 20000); // env — для тестов
  function repushUnacked() {
    const now = Date.now();
    for (const set of live.values()) for (const ws of set) {
      if (!ws._ack || ws.readyState !== 1) continue;
      if (now - (ws._pushAt || 0) < REPUSH_MS) continue;
      const userId = ws._userId; if (!userId) continue;
      const ack = store.getAck(userId, ws._deviceId) ?? 0;
      // Только «старое» неподтверждённое: то, что ушло только что, клиент ещё пишет на диск.
      const rows = store.historySince(userId, ack, ws._deviceId, PUSH_CAP).filter((e) => now - e.at >= REPUSH_MS);
      const dev = ws._deviceId, opt = { advance: false, limit: PUSH_CAP };
      const old = (r) => now - (r.at || 0) >= REPUSH_MS;
      const q = {
        receipt: store.drainReceipts(userId, dev, opt).filter(old), deletion: store.drainDeletions(userId, dev, opt).filter(old),
        convpurge: store.drainConvPurges(userId, dev, opt).filter(old), edit: store.drainEdits(userId, dev, opt).filter(old),
        invite: store.drainInvites(userId, dev, opt).filter(old), keyReq: store.drainKeyReqs(userId, dev, opt).filter(old),
        dlv: store.drainDlv(userId, dev, opt).filter(old), legacy: store.drainLegacyEv(userId, dev, opt).filter(old), login: store.drainLoginEv(userId, dev, opt).filter(old),
      };
      if (!rows.length && !Object.values(q).some((a) => a.length)) { ws._pushAt = now; continue; }
      const send = (o) => { try { ws.send(JSON.stringify(o)); } catch {} };
      for (const e of rows) send({ type: 'message', envelope: e.envelope, seq: e.seq, at: e.at, repush: true });
      for (const r of q.receipt) send({ type: 'receipt', from: r.from, msgIds: r.msgIds, status: r.status, at: r.at || null, qid: r._qid });
      for (const d of q.deletion) send({ type: 'delete', msgId: d.msgId, roomId: d.roomId || null, qid: d._qid });
      for (const p of q.convpurge) send({ type: 'conv-purge', peer: p.peer || null, msgIds: p.msgIds || [], mediaIds: p.mediaIds || [], at: p.at || 0, seq: p.seq || 0, self: !!p.self, qid: p._qid });
      for (const e of q.edit) send({ type: 'edit', msgId: e.msgId, roomId: e.roomId || null, envelope: e.envelope, seq: e.seq, qid: e._qid });
      for (const room of q.invite) { const qid = room._qid; const r = { ...room }; delete r._qid; send({ type: 'invited', room: r, qid }); }
      for (const kr of q.keyReq) send({ type: 'channel-keyreq', roomId: kr.roomId, from: kr.from, qid: kr._qid });
      for (const d of q.dlv) send({ type: 'dlv', peer: d.peer, msgIds: d.msgIds || [], state: d.state, code: d.code || null, at: d.at || null, qid: d._qid });
      for (const d of q.legacy) send({ type: 'legacy', ...d, qid: d._qid, _qid: undefined });
      for (const d of q.login) if (!d.expiresAt || d.expiresAt > now) send({ ...d, qid: d._qid, _qid: undefined });
      ws._pushAt = now;
    }
  }
  const repushTimer = setInterval(() => { try { repushUnacked(); } catch {} }, Math.min(5000, Math.max(250, Math.floor(REPUSH_MS / 2))));
  if (repushTimer.unref) repushTimer.unref();
  // Возвращает true, если сообщение НОВОЕ (не дубль) — для антидубля при ретраях.
  // Заблокирован ли sender у target (чёрный список из настроек «Конфиденциальность»).
  // 2.1.65: запрет приёма медиа в личке. Типы: голосовые, фото, видео (и кружочки), файлы.
  // Отправитель спрашивает ЗАРАНЕЕ (до загрузки файла) — ответ только про него: что ЕМУ можно прислать.
  // Список исключений наружу не отдаём. Проверяет и клиент получателя (не качает запрещённое от старых клиентов).
  function mediaPolicyFor(to, from) {
    const out = {}; for (const k of MEDIA_KINDS) out[k] = true;
    const pv = store.getPrivacy(to); if (!pv || !pv.mediaDeny) return out;
    const exc = Array.isArray(pv.mediaAllow) && from && pv.mediaAllow.includes(from);
    for (const k of MEDIA_KINDS) if (pv.mediaDeny[k] && !exc) out[k] = false;
    return out;
  }
  function isBlockedBy(target, sender) {
    if (!sender || sender === target) return false;
    const pv = store.getPrivacy(target);
    return !!(pv && Array.isArray(pv.blocked) && pv.blocked.includes(sender));
  }
  // ── 2.1.66: получатель не существует / удалил аккаунт / памятный ─────────────────────────────
  // Раньше сервер клал конверт «никому» и отвечал отправителю ✓✓. Теперь — 404/410 с кодом, в очередь не ставим.
  const GONE_CODES = new Set(['no-such-user', 'user-deleted', 'user-memorial']);
  const GONE_TEXT = { 'no-such-user': 'Такого пользователя нет', 'user-deleted': 'Пользователь удалил аккаунт', 'user-memorial': 'Аккаунт в память о пользователе — писать нельзя' };
  const FED_STALE_MS = Math.max(1000, Number(process.env.PRIZRAK_FED_STALE_MS) || 24 * 3600e3); // «сервер получателя молчит больше суток»
  function recipientGone(u) {
    if (!u || typeof u !== 'string' || !isLocal(u)) return null;
    let t = null; try { t = store.getTombstone(u); } catch {}
    if (t) return t.state === 'memorial' ? 'user-memorial' : 'user-deleted';
    if (store.hasAccount(u) || store.getUser(u)) return null;
    return 'no-such-user';
  }
  const goneStatus = (code) => (code === 'no-such-user' ? 404 : 410);
  function goneBody(u, code) {
    let t = null; if (code !== 'no-such-user') { try { t = store.getTombstone(u); } catch {} }
    return { error: GONE_TEXT[code] || 'Получатель недоступен', code, ...(t && t.at ? { deletedAt: t.at } : {}), ...(t && t.diedOn ? { diedOn: t.diedOn } : {}) };
  }
  function goneInfo(u, code) { const b = goneBody(u, code); return { state: code, ...(b.deletedAt ? { deletedAt: b.deletedAt } : {}), ...(b.diedOn ? { diedOn: b.diedOn } : {}) }; }
  // Самая старая недоставленная запись очереди к домену (для «сервер молчит больше суток»).
  function fedOldestQueued(dom) { let m = 0; for (const it of store.outboxAll()) if (it.domain === dom && it.kind !== 'media' && (!m || it.at < m)) m = it.at; return m; }
  // Отправителю (на все его устройства, durable): судьба личного сообщения на чужом сервере.
  function dlvNotify(env, state, code = null) {
    if (!env || !env.from || !isLocal(env.from) || !env.msgId || env.roomId || env.from === env.to) return;
    if (env.kind === 'ek-share' || env.kind === 'ek-request' || env.rekey || env.selfsync) return;
    const rec = { peer: env.to, msgIds: [env.msgId], state, ...(code ? { code } : {}), at: Date.now() };
    let qid = null; try { qid = store.pushDlv(env.from, rec); } catch {}
    notifyEvent(env.from, { type: 'dlv', ...rec, qid });
  }
  function deliverLocal(envelope) {
    if (recipientGone(envelope.to)) return false; // 2.1.66: «никому» не кладём
    // Приватность: ЛИЧНЫЕ конверты от заблокированных — молча в никуда (отправителю
    // отвечаем как обычно, чтобы факт блокировки не палился). Группы не трогаем.
    if (!envelope.roomId && isBlockedBy(envelope.to, envelope.from)) return true;
    // «Контакты» получателя (для режима «Мои контакты»): кому Я писал — тот мой контакт.
    const svc = envelope.kind === 'ek-share' || envelope.kind === 'ek-request' || !!envelope.rekey; // служебные конверты EK/rekey — не «сообщения»
    if (!svc && !envelope.roomId && envelope.from && envelope.from !== envelope.to) store.addPeer(envelope.from, envelope.to);
    // redeliver: собеседник ЯВНО попросил повторить msgId (не смог расшифровать прежнюю копию после
    // пересборки сессии) — кладём НОВОЙ строкой (новый seq), иначе устройство её уже «прошло».
    if (!envelope.redeliver && store.hasMessage(envelope.to, envelope.msgId, envelope.toDevice || null)) return false; // уже доставляли на это устройство (ретрай) — не плодим копию
    // PURGE 2.0: msgId уже стёрт у получателя (чат удалён) → ретрай/redeliver со спящего устройства или
    // старого клиента молча выбрасываем, чтобы удалённая переписка не воскресала. Отправителю — «ок».
    if (envelope.msgId && !envelope.roomId && store.isPurged(envelope.to, envelope.msgId)) return true;
    // Учёт статистики: считаем ОДНУ доставку на (получатель, msgId) и ТОЛЬКО реальному получателю.
    // Исключаем: копии самому себе (само-синк своих же устройств, from===to = «отправленное»)
    // и повторную доставку того же msgId на ДРУГИЕ устройства того же получателя (мультидевайс).
    // Так одно сообщение между двумя людьми = +1, а не +N по устройствам/копиям.
    const countThis = !svc && envelope.from && envelope.to && envelope.from !== envelope.to
      && envelope.msgId && !store.hasMessageAnyDevice(envelope.to, envelope.msgId);
    const entry = store.appendHistory(envelope.to, { roomId: envelope.roomId || null, envelope }); notify(envelope.to, entry);
    if (countThis) bumpDelivered();
    // UnifiedPush: разбудить спящие устройства получателя (не для служебных конвертов и не для себя).
    // Контент сообщения НЕ уходит в push — только сигнал «wake» на endpoint, клиент сам идёт за историей.
    if (!svc && envelope.from && envelope.to && envelope.from !== envelope.to) { try { wakePush(envelope.to); } catch {} }
    return true;
  }

  // C3: резолв адреса другого сервера. Явная запись в resolver (или домен с портом) —
  // как есть. Иначе сканируем стабильные порты (как клиент) и кэшируем результат,
  // чтобы не опрашивать на каждой федеративной операции.
  const FED_PORTS = Array.isArray(cfg.ports) && cfg.ports.length ? [...new Set([443, ...cfg.ports])] : [443, 8801, 80, 993, 995, 587, 465, 143, 110, 25];
  const _fedCache = new Map(); // dom → { base, at }
  // Circuit breaker федерации: мёртвый/недоступный узел НЕ должен блокировать запросы клиента (в федерации тысячи
  // серверов, любой бывает то жив, то мёртв). Недоступный домен кладём в карантин и мгновенно пропускаем.
  const _fedDown = new Map(); // dom → { until, fails }
  const fedDownOpen = (dom) => { const d = _fedDown.get(dom); return !!(d && Date.now() < d.until); };
  const fedNoteFail = (dom) => { const d = _fedDown.get(dom) || { fails: 0 }; d.fails++; d.until = Date.now() + Math.min(30000 * d.fails, 300000); _fedDown.set(dom, d); _fedCache.delete(dom); }; // 30с, 60с… до 5 мин
  const fedNoteOk = (dom) => { if (_fedDown.has(dom)) _fedDown.delete(dom); };
  const _slowLast = new Map(); // `${roomId} ${userId}` → ts последней отправки (медленный режим)
  async function _probeFed(url) {
    try { const c = new AbortController(); const t = setTimeout(() => c.abort(), 3000); const r = await fetch(url + '/_prizrak/client/v1/config', { signal: c.signal }); clearTimeout(t); return r.ok; } catch { return false; }
  }
  // В9: домен из userId — чужие данные. Запросы только к публичным адресам (иначе через «alice:127.0.0.1:8820»
  // или имя, указывающее на 10.x/169.254.x, сервер ходил бы во внутреннюю сеть). Для домашних сетей —
  // federationAllowPrivate: true в конфиге.
  const _privV4 = (ip) => { const p = ip.split('.').map(Number); return p[0] === 10 || p[0] === 127 || p[0] === 0 || (p[0] === 169 && p[1] === 254) || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168) || (p[0] === 100 && p[1] >= 64 && p[1] <= 127) || p[0] >= 224; };
  const _privIp = (ip) => { ip = String(ip).toLowerCase(); if (ip.startsWith('::ffff:')) ip = ip.slice(7); if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return _privV4(ip); return ip === '::' || ip === '::1' || ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80'); };
  const _hostOkCache = new Map();
  async function fedHostOk(dom) {
    if (cfg.federationAllowPrivate) return true;
    const host = String(dom || '').replace(/:\d+$/, '').toLowerCase();
    if (!/^[a-z0-9.-]{1,253}$/.test(host) || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return false;
    const c = _hostOkCache.get(host); if (c && Date.now() - c.at < 600e3) return c.ok;
    let ok = false;
    try { const { lookup } = await import('node:dns/promises'); const addrs = await lookup(host, { all: true }); ok = addrs.length > 0 && addrs.every((a) => !_privIp(a.address)); } catch { ok = false; }
    _hostOkCache.set(host, { ok, at: Date.now() });
    return ok;
  }
  async function resolveBaseUrl(dom) {
    const fixed = cfg.resolver[dom]; if (fixed) return fixed;
    if (!(await fedHostOk(dom))) throw new Error('Недопустимый адрес сервера');
    if (fedDownOpen(dom)) throw new Error('федеративный узел в карантине (недоступен)'); // circuit open — не ждём мёртвый узел
    if (/:\d+$/.test(dom)) return `https://${dom}`;
    const c = _fedCache.get(dom); if (c && Date.now() - c.at < 300000) return c.base;
    const urls = FED_PORTS.map((p) => `${p === 443 ? 'https' : 'http'}://${dom}:${p}`);
    const oks = await Promise.all(urls.map(async (u) => (await _probeFed(u)) ? u : null));
    const base = oks.find(Boolean);
    if (!base) { fedNoteFail(dom); throw new Error('федеративный узел не отвечает'); } // проба провалилась → карантин + быстрый отказ
    fedNoteOk(dom);
    _fedCache.set(dom, { base, at: Date.now() });
    return base;
  }
  // Универсальный POST на чужой сервер. При неудаче кладём в очередь (store-and-forward)
  // и повторим позже — сообщение не теряется, если сервер получателя сейчас выключен.
  // verify:true — разрушительная операция (purge/удаление): регистрируем её у себя (fed_pending) и кладём
  // в тело _vid; принимающий сервер переспросит нас GET /federation/v1/verify?id=… и выполнит только если
  // подтвердим путь и хэш тела. Без этого любой мог бы POST'ом стереть чужую переписку (аудит 2026-09-10).
  const canon = (v) => Array.isArray(v) ? v.map(canon) : (v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
  const fedHash = (b) => createHash('sha256').update(JSON.stringify(canon(b))).digest('hex');
  // ── Подпись федерации (аудит 2026-09-19, К1) ─────────────────────────────
  // Каждый федеративный POST подписан Ed25519-ключом сервера-отправителя (тот же ключ, что в
  // /.well-known/prizrak/server). Подпись лежит в теле (_fsig) — поэтому переживает очередь и доставку
  // через тайники; для бинарных media-recv* — в заголовке x-prizrak-fed. Приёмник берёт ключ домена
  // с его well-known (кэш 1 ч, запоминается), проверяет и дальше сверяет, что операция идёт от имени
  // пользователя/комнаты ЭТОГО домена. Неподписанные запросы старых серверов принимаются только для
  // безопасных маршрутов и только до FED_STRICT_AT (или пока в конфиге не federationAuth:"strict").
  const FED_SIG_V = 'prizrak-fed-v1';
  const FED_STRICT_AT = Date.parse('2026-10-10T00:00:00Z');
  const FED_LEGACY_UNTIL = new Set(['send', 'receipt', 'edit', 'invite', 'media-purge'].map((x) => '/_prizrak/federation/v1/' + x));
  const FED_DIALBACK = new Set(['delete', 'delete-request', 'conv-purge', 'dm-retention'].map((x) => '/_prizrak/federation/v1/' + x));
  const FED_MEDIA = new Set(['media-recv', 'media-recv-init', 'media-recv-chunk', 'media-recv-fin'].map((x) => '/_prizrak/federation/v1/' + x));
  const ddSecret = randomBytes(24).toString('hex'); // метка «переинжект из тайника» (только этот процесс её знает)
  const fedMsg = (o, target, path, ts, n, h) => new TextEncoder().encode([FED_SIG_V, o, target, path, ts, n, h].join('|'));
  function signFed(target, path, body) {
    const b = { ...(body || {}) }; delete b._fsig;
    const ts = Date.now(), n = randomBytes(8).toString('hex');
    const s = Buffer.from(ed25519.sign(fedMsg(domain, target, path, ts, n, fedHash(b)), serverIdentity.edPriv)).toString('hex');
    return { ...b, _fsig: { o: domain, ts, n, s } };
  }
  function signFedHeader(target, pathWithQuery) {
    const ts = Date.now(), n = randomBytes(8).toString('hex');
    const s = Buffer.from(ed25519.sign(fedMsg(domain, target, pathWithQuery, ts, n, '-'), serverIdentity.edPriv)).toString('hex');
    return `${domain};${ts};${n};${s}`;
  }
  const _fedKeys = new Map(); // origin → { ed, at }
  async function fedKeyOf(origin, fresh = false) {
    const c = _fedKeys.get(origin);
    if (c && !fresh && Date.now() - c.at < 3600e3) return c.ed;
    if (c && fresh && Date.now() - c.at < 60e3) return c.ed; // не чаще раза в минуту на домен
    let ed = null;
    try {
      const base = await resolveBaseUrl(origin);
      const j = await (await fetch(`${base}/.well-known/prizrak/server`, { signal: AbortSignal.timeout(6000) })).json();
      if (j && String(j['m.server'] || '').toLowerCase() === origin && j.keys && /^[0-9a-f]{64}$/.test(j.keys.ed)) ed = j.keys.ed;
    } catch {}
    if (!ed) { try { ed = store._meta('fedkey:' + origin) || null; } catch {} }          // сервер недоступен напрямую — ранее проверенный ключ
    if (!ed && ddfed && ddfed.serverDir) { const r = ddfed.serverDir.get(origin); if (r && r.keys && /^[0-9a-f]{64}$/.test(r.keys.ed)) ed = r.keys.ed; }
    if (ed) { _fedKeys.set(origin, { ed, at: Date.now() }); try { if (store._meta('fedkey:' + origin) !== ed) store._meta('fedkey:' + origin, ed); } catch {} }
    return ed;
  }
  const _fedSeen = new Map(); // подпись → до какого времени помнить (защита от повтора)
  const fedSigOk = (s, msg, ed) => { try { return /^[0-9a-f]{128}$/.test(String(s)) && ed25519.verify(hexToBytes(s), msg, hexToBytes(ed)); } catch { return false; } };
  async function fedCheck(o, ts, n, s, target, path, h, dd) {
    o = String(o || '').toLowerCase(); ts = Number(ts) || 0; n = String(n || '');
    if (!o || o === domain || !/^[a-z0-9.-]+(:\d+)?$/.test(o) || !/^[0-9a-f]{8,64}$/.test(n)) return { ok: false, error: 'неверная подпись сервера' };
    const win = dd ? 30 * 86400e3 : 10 * 60e3;
    if (Math.abs(Date.now() - ts) > win) return { ok: false, error: 'подпись сервера просрочена (проверьте часы)' };
    if (_fedSeen.has(s)) return { ok: false, code: 409, error: 'повтор запроса' };
    const msg = fedMsg(o, target, path, ts, n, h);
    let ed = await fedKeyOf(o); let ok = !!ed && fedSigOk(s, msg, ed);
    if (!ok) { ed = await fedKeyOf(o, true); ok = !!ed && fedSigOk(s, msg, ed); }
    if (!ok) return { ok: false, error: 'подпись сервера не сходится' };
    const now = Date.now();
    if (_fedSeen.size > 200000) for (const [k, exp] of _fedSeen) if (exp < now) _fedSeen.delete(k);
    _fedSeen.set(s, now + win + 60e3);
    return { ok: true, origin: o };
  }
  // Ворота для всех POST /_prizrak/federation/v1/*: {ok, origin|null, body?} или {ok:false, code, error}.
  async function fedGate(req, P, url, readJson) {
    const dd = req.headers['x-prizrak-dd'] === ddSecret;
    if (FED_MEDIA.has(P)) {
      const parts = String(req.headers['x-prizrak-fed'] || '').split(';');
      if (parts.length !== 4) return { ok: false, code: 403, error: 'Нужна подпись сервера: обновите Prizrak-сервер' };
      const r = await fedCheck(parts[0], parts[1], parts[2], parts[3], domain, P + url.search, '-', false);
      return r.ok ? { ok: true, origin: r.origin } : { ok: false, code: r.code || 403, error: r.error };
    }
    let b; try { b = await readJson(); } catch (e) { return { ok: false, code: 413, error: e.message }; }
    if (!b || typeof b !== 'object' || Array.isArray(b)) return { ok: false, code: 400, error: 'нужен JSON-объект' };
    const f = b._fsig;
    if (f && typeof f === 'object') {
      const inner = { ...b }; delete inner._fsig;
      const r = await fedCheck(f.o, f.ts, f.n, f.s, domain, P, fedHash(inner), dd);
      return r.ok ? { ok: true, origin: r.origin, body: inner } : { ok: false, code: r.code || 403, error: r.error };
    }
    if (FED_DIALBACK.has(P) && b._vid) return { ok: true, origin: null, body: b };              // старый способ: переспросим отправителя
    if (FED_LEGACY_UNTIL.has(P) && cfg.federationAuth !== 'strict' && Date.now() < FED_STRICT_AT) return { ok: true, origin: null, body: b, legacy: true };
    return { ok: false, code: 403, error: 'Нужна подпись сервера: обновите Prizrak-сервер' };
  }
  // Привязка к подписанту: отправитель (from) — пользователь домена-подписанта, либо событие комнаты этого домена.
  // Неподписанный запрос старого сервера (переходный период) проходит как раньше.
  function fedFromOk(req, from, roomId) {
    const o = req._fedOrigin; if (!o) return true;
    if (from && typeof from === 'string' && domainOf(from) === o) return true;
    if (roomId && roomDomainOf(roomId) === o) return true;
    return false;
  }
  async function fedVerified(req, path, body) {
    if (req._fedOrigin) { const from = body && (body.from || body.requester); return !from || domainOf(from) === req._fedOrigin; }
    const vid = body && body._vid; if (!vid) return false;
    const origin = String((req.headers && req.headers['x-prizrak-origin']) || '').trim().toLowerCase(); if (!origin || origin === domain) return false;
    const from = body && (body.from || body.requester); if (from && domainOf(from) !== origin) return false; // от чужого имени нельзя
    try {
      const base = await resolveBaseUrl(origin);
      const r = await fetch(`${base}/_prizrak/federation/v1/verify?id=${encodeURIComponent(vid)}`, { signal: AbortSignal.timeout(8000) });
      if (!r.ok) return false; const d = await r.json();
      return !!(d && d.ok && d.path === path && d.hash === fedHash(body));
    } catch { return false; }
  }
  async function federationPost(targetDomain, path, body, { queue = true, verify = false } = {}) {
    if (verify) { const id = newToken().slice(0, 24); body = signFed(targetDomain, path, { ...body, _vid: id }); store.fedPendingPut(id, path, fedHash(body)); }
    else body = signFed(targetDomain, path, body);
    try {
      const base = await resolveBaseUrl(targetDomain);
      const res = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-prizrak-origin': domain }, body: JSON.stringify(body) });
      if (!res.ok && (res.status === 404 || res.status === 410)) {
        // 2.1.66: сервер жив и говорит «такого пользователя нет / удалён / памятный» — в очередь НЕ ставим.
        let d = null; try { d = await res.json(); } catch {}
        if (d && GONE_CODES.has(d.code)) return { ok: false, gone: d.code, ...(d.deletedAt ? { deletedAt: d.deletedAt } : {}), ...(d.diedOn ? { diedOn: d.diedOn } : {}) };
      }
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return { ok: true };
    } catch (e) {
      // Прямой путь недоступен (напр. IP забанен на ТСПУ) → пробуем через сеть тайников.
      if (ddfed) { try { const r = await ddfed.send(targetDomain, path, body); if (r.ok) return { ok: true, viaDeaddrop: true, replicas: r.replicas }; } catch {} }
      const oldest = fedOldestQueued(targetDomain);
      if (queue) store.enqueueOutbox({ id: newToken().slice(0, 16), domain: targetDomain, path, body, at: Date.now(), attempts: 1 });
      return { ok: false, queued: queue, ...(oldest && Date.now() - oldest > FED_STALE_MS ? { stale: true, since: oldest } : {}) };
    }
  }
  async function federateSend(envelope) { return federationPost(domainOf(envelope.to), '/_prizrak/federation/v1/send', envelope); }
  // Гарантия доставки: какие устройства получателя ещё НЕ имеют копий указанных msgId.
  // Локально — по своей истории; удалённо — федеративный запрос на сервер получателя.
  // «Удалить навсегда» (у всех): стереть переписку и у СОБЕСЕДНИКА — на его сервере и устройствах.
  // PURGE 2.0: стираем у ЛОКАЛЬНОГО пользователя `to` всю переписку с `from` (история, очереди, журнал
  // purged, медиа-блобы), ставим метку «чат стёрт до seq», кладём durable conv-purge на все его устройства.
  // self:true — это собственные устройства инициатора (сервер чистит БД, устройства — локальные копии).
  function purgeLocal(to, from, msgIds, mediaIds, { self = false, seqs = null } = {}) {
    let r = { removed: 0, msgIds: [] };
    try { r = store.deleteConversation(to, from, Array.isArray(msgIds) ? msgIds : [], seqs, { strict: !self }); } catch {}
    const media = purgeMedia(mediaIds);
    const head = store.historyHead(to); const at = Date.now();
    try { store.setPurgeMark(to, from, head, at); } catch {}
    const rec = { peer: from, msgIds: (msgIds || []).slice(0, 5000), mediaIds: (mediaIds || []).slice(0, 5000), at, seq: head, self: !!self };
    let qid = null; try { qid = store.pushConvPurge(to, rec); } catch {} // durable — дойдёт до офлайн-устройств
    try { notifyEvent(to, { type: 'conv-purge', ...rec, qid }); } catch {} // живым сразу
    return { ...r, media, seq: head, at };
  }
  // Медиа-блобы (mediaId — секретная capability из E2E-конверта, сервер их не знает — присылают клиенты).
  function purgeMedia(mediaIds) { let n = 0; for (const id of (Array.isArray(mediaIds) ? mediaIds : []).slice(0, 5000)) { try { if (typeof id === 'string' && id && storage.remove(id)) n++; } catch {} } return n; }
  async function routeConvPurge(to, from, msgIds, mediaIds) {
    if (isLocal(to)) { purgeLocal(to, from, msgIds, mediaIds); return; }
    try { await federationPost(domainOf(to), '/_prizrak/federation/v1/conv-purge', { to, from, msgIds: (msgIds || []).slice(0, 20000), mediaIds: (mediaIds || []).slice(0, 5000) }, { verify: true }); } catch {}
  }
  // АВТОУДАЛЕНИЕ ЛИЧКИ: срок, включённый одним участником, записываем и второму (на его сервере) —
  // чтобы его сервер чистил историю по тому же сроку. Устройствам второго факт сообщает E2E-системное
  // сообщение от инициатора (видят оба); новому устройству — GET /dm-retention.
  async function routeDmRetention(to, from, rec) {
    if (isLocal(to)) { try { store.setDmRetention(to, from, rec); } catch {} return; }
    try { await federationPost(domainOf(to), '/_prizrak/federation/v1/dm-retention', { to, from, ttl: rec.ttl || '', owner: rec.owner || null, at: rec.at || Date.now() }, { verify: true }); } catch {}
  }
  // Только медиа (дочистка: собеседник нашёл свои старые вложения) — без события устройствам, без петли.
  async function routeMediaPurge(to, from, mediaIds) {
    if (!Array.isArray(mediaIds) || !mediaIds.length) return;
    if (isLocal(to)) { purgeMedia(mediaIds); return; }
    try { await federationPost(domainOf(to), '/_prizrak/federation/v1/media-purge', { to, from, mediaIds: mediaIds.slice(0, 5000) }); } catch {}
  }
  // Пропуски доставки: «пропуск» = у устройства НЕТ копии на сервере (account-wide копия покрывает всех).
  // ⚠️ НЕ по ack: в 2.1.25 «покрыто» считалось по подтверждению записи — и отправитель (sweepDeliver в
  // мобиле) каждые 12с переотправлял всё спящим устройствам → шторм шифрований у отправителя (телефон
  // висит), ratchet-цепочки к спящим уезжали на тысячи шагов → при пробуждении «нет сессии» + rekey.
  // Копию, которая уже лежит на сервере, доставит САМ сервер (ack/repush). Подтверждение записи
  // отдаём отдельно (acked) — только для индикации, не для переотправки.
  // 2.1.62: список устройств получателя с подписями — ТОЛЬКО если получатель разрешил (privacy.showDevices), только
  // тому, кто сам отправил хотя бы одно из спрашиваемых сообщений, и не заблокированному. Подпись — модель/имя
  // устройства (то, что видно в «Мои устройства»), без идентификаторов ключей.
  function devListFor(to, ids, requester) {
    try {
      const pv = store.getPrivacy(to);
      if (!pv || pv.showDevices !== true || !requester) return null;
      if (Array.isArray(pv.blocked) && pv.blocked.includes(requester)) return null;
      if (!ids.some((id) => { const m = store.messageMeta(id); return m && m.from === requester; })) return null;
      const out = {};
      for (const d of store.getDevices(to, true)) {
        const i = d.info || {}; const phone = /^mob-/.test(d.deviceId) || i.kind === 'phone' || i.kind === 'tablet';
        out[d.deviceId] = { label: String(i.model || i.host || (phone ? 'Телефон' : 'Компьютер')).slice(0, 60), sub: String(i.model && i.host ? i.host : '').slice(0, 60), kind: phone ? 'phone' : (i.kind === 'laptop' ? 'laptop' : 'computer') };
      }
      return out;
    } catch { return null; }
  }
  function localGaps(to, ids, requester = null) {
    const devs = store.deviceIdsOf(to); const gaps = {}; const acked = {}; const purged = [];
    const ackOf = {}; for (const d of devs) ackOf[d] = store.isAckMode(to, d) ? (store.getAck(to, d) ?? 0) : null;
    for (const id of ids) {
      // PURGE 2.0: стёртое у получателя — «пропусков нет» (старый клиент снимет с наблюдения) + список purged.
      if (store.isPurged(to, id)) { gaps[id] = []; acked[id] = devs.slice(); purged.push(id); continue; }
      const cov = store.msgSeqByDevice(to, id);
      const has = (d) => cov.accountSeq != null || cov.devices[d] != null;
      gaps[id] = devs.filter((d) => !has(d));
      // 2.1.62: «забрало» = устройство ПОДТВЕРДИЛО запись (ack ≥ seq копии). Раньше сюда же попадали устройства
      // старых версий (ack не присылают) — просто потому, что копия лежит на сервере, и выключенный телефон
      // считался «получившим». Теперь такие устройства — отдельно, в legacy (неизвестно, забрали ли).
      acked[id] = devs.filter((d) => has(d) && ackOf[d] != null && ackOf[d] >= (cov.devices[d] ?? cov.accountSeq));
    }
    const legacy = devs.filter((d) => ackOf[d] == null);
    const devList = devListFor(to, ids, requester);
    const gone = recipientGone(to); // 2.1.66: адресата нет / удалён — отправитель снимает с наблюдения и рисует ⚠
    return { v: 2, devices: devs, gaps, acked, legacy, purged, ...(devList ? { devList } : {}), ...(gone ? { gone } : {}) };
  }
  async function deliveryGapsFor(to, ids, requester = null) {
    if (isLocal(to)) {
      return localGaps(to, ids, requester);
    }
    try {
      const base = await resolveBaseUrl(domainOf(to));
      const r = await fetch(`${base}/_prizrak/federation/v1/delivery-gaps?to=${encodeURIComponent(to)}&msgIds=${encodeURIComponent(ids.join(','))}${requester ? `&from=${encodeURIComponent(requester)}` : ''}`, { signal: AbortSignal.timeout(6000) });
      if (r.ok) return await r.json();
    } catch {}
    return { devices: [], gaps: {} }; // недоступно — не выдаём ложных пропусков
  }

  // ── Кросс-серверные комнаты ────────────────────────────────────────────────
  // Комната «живёт» на сервере из её id (!hex:домашний-домен). Операции над
  // чужой комнатой уходят на её домашний сервер по федерации, где выполняются
  // от имени me (доверие между серверами, как и вся федерация).
  // Ссылка на частную комнату несёт токен вступления: «!id:домен~токен» (аудит 2026-09-19 — раньше
  // в частную комнату вступал любой, кто знал/угадал id). Старые клиенты передают строку целиком — разбираем здесь.
  const splitJoin = (v) => { const m = String(v || '').match(/^([^~]+)~([0-9a-f]{16,64})$/); return m ? { roomId: m[1], joinToken: m[2] } : { roomId: String(v || ''), joinToken: null }; };
  const roomDomainOf = (roomId) => (splitJoin(roomId).roomId.split(':')[1] || domain);
  const isRoomLocal = (roomId) => isOurDomain(roomDomainOf(roomId));
  async function federateRoomOp(roomId, payload) {
    try {
      const base = await resolveBaseUrl(roomDomainOf(roomId));
      const res = await fetch(`${base}/_prizrak/federation/v1/room-op`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-prizrak-origin': domain }, body: JSON.stringify(signFed(roomDomainOf(roomId), '/_prizrak/federation/v1/room-op', payload)) });
      const data = await res.json().catch(() => ({}));
      return { status: res.status, data };
    } catch { return { status: 502, data: { error: 'Домашний сервер комнаты недоступен' } }; }
  }
  // Диагностика доставки: по каждому участнику проверяем, достаёт ли ДО НЕГО сервер
  // (бандл-ключ) и есть ли у него ключ канала. Показывает истинную причину «нет ключа».
  async function channelDiag(room, me) {
    const members = [...new Set([room.owner, ...(room.admins || []), ...(room.subscribers || []), ...(room.members || [])])].filter((u) => u && u !== me);
    // Ключ канала теперь общий, лежит на сервере: если он есть для текущей эпохи —
    // ЛЮБОЙ участник заберёт его сам (владелец онлайн не нужен).
    const secretOnServer = room.type === 'channel' ? !!store.getChannelSecrets(room.id)[String(room.keyEpoch || 1)] : null;
    const report = [];
    for (const u of members) {
      const dom = (u.split(':')[1] || '');
      const local = isOurDomain(dom);
      let bundleOk = false, reason = '';
      if (local) { bundleOk = !!store.getUser(u); if (!bundleOk) reason = 'нет опубликованного ключа на этом сервере (пусть перезайдёт)'; }
      else {
        // Никакого ручного resolver не требуется: как и реальная доставка,
        // находим призрака авто-обнаружением по стандартным портам (resolveBaseUrl).
        try {
          const base = await resolveBaseUrl(dom);
          const r = await fetch(`${base}/_prizrak/federation/v1/bundle?userId=${encodeURIComponent(u)}`, { signal: AbortSignal.timeout(6000) });
          bundleOk = r.ok;
          if (!r.ok) reason = `сервер «${dom}» отвечает (${base}), но ключ пользователя не найден (HTTP ${r.status}) — пусть перезайдёт на своём сервере`;
        } catch { reason = `не достучались до «${dom}» на стандартных портах призрака (${FED_PORTS.join('/')}) — проверьте, что там слушает призрак и порт открыт в firewall`; }
      }
      // Ключ доступен участнику, если он на сервере (общий) ИЛИ есть его личный wrapped-грант.
      const hasKey = room.type === 'channel' ? (secretOnServer || Object.keys(store.getChannelKeys(room.id, u) || {}).length > 0) : null;
      report.push({ user: u, local, reachable: bundleOk, hasKey, reason });
    }
    return report;
  }
  // Изменение реакций → всем участникам (локальным по WS, чужим по федерации).
  function notifyReaction(room, msgId) {
    const sum = store.reactionSummary(room.id, msgId);
    for (const u of new Set([room.owner, ...(room.admins || []), ...(room.subscribers || []), ...(room.members || [])].filter(Boolean))) {
      const ev = { type: 'channel-reaction', roomId: room.id, msgId, counts: sum.counts, paid: sum.paid };
      if (isLocal(u)) notifyEvent(u, ev); else federationPost(domainOf(u), '/_prizrak/federation/v1/channel-evt', { to: u, ev }).catch(() => {});
    }
  }
  // Разослать пост канала: локальным по WS, участникам с других серверов по федерации.
  function fanoutChannelPost(room, from, post) {
    const recips = new Set([room.owner, ...(room.admins || []), ...(room.subscribers || []), ...(room.members || [])].filter(Boolean));
    recips.delete(from);
    if (post && post.sec) for (const u of [...recips]) if (!canReadSec(room, post.sec, u) || isSecOff(room, post.sec, u)) recips.delete(u); // 2.1.80: закрытый раздел — только допущенным; 2.1.100: и не отписавшимся от подпапки
    for (const u of recips) {
      const ev = { type: 'channel-post', roomId: room.id, post };
      if (isLocal(u)) { notifyEvent(u, ev); bumpDelivered(); } else federationPost(domainOf(u), '/_prizrak/federation/v1/channel-evt', { to: u, ev }).catch(() => {});
    }
  }
  // 2.1.83: событие комментариев (новый / правка / удаление) — всем участникам, кто видит пост (закрытая подпапка — только допущенным).
  function fanoutComment(room, from, sec, ev) {
    const recips = new Set([room.owner, ...(room.admins || []), ...(room.moderators || []), ...(room.subscribers || []), ...(room.members || [])].filter(Boolean));
    if (ev.type === 'channel-comment') recips.delete(from);
    if (sec) for (const u of [...recips]) if (!canReadSec(room, sec, u) || isSecOff(room, sec, u)) recips.delete(u);
    for (const u of recips) { if (isLocal(u)) notifyEvent(u, ev); else federationPost(domainOf(u), '/_prizrak/federation/v1/channel-evt', { to: u, ev }).catch(() => {}); }
  }
  // Правка поста канала: обновляем хранимый пост и рассылаем всем 'channel-edit' (в статистику НЕ идёт).
  function editChannelPost(room, from, msgId, post) {
    const saved = store.editChannelPost(room.id, msgId, { ...post, msgId, from });
    if (!saved) return { ok: false };
    for (const u of new Set([room.owner, ...(room.admins || []), ...(room.subscribers || []), ...(room.members || [])].filter(Boolean))) {
      if (saved.post && saved.post.sec && !canReadSec(room, saved.post.sec, u)) continue; // 2.1.80
      const ev = { type: 'channel-edit', roomId: room.id, msgId, post: saved.post };
      if (isLocal(u)) notifyEvent(u, ev); else federationPost(domainOf(u), '/_prizrak/federation/v1/channel-evt', { to: u, ev }).catch(() => {});
    }
    return { ok: true, seq: saved.seq };
  }
  // Ядро операций над ЛОКАЛЬНОЙ комнатой → {status, data}. Используется и напрямую
  // (клиент своего сервера), и по федерации (когда комната здесь «дома»).
  // 2.1.80: операции, после которых у кого-то может пропасть доступ к закрытому разделу → ему нельзя читать новое:
  // помечаем раздел keyStale (следующий отправитель сменит эпоху ключа раздела, как у группы на общем ключе).
  const SEC_SHRINK_OPS = new Set(['role', 'transfer', 'kick', 'ban', 'leave', 'sec-update']);
  function roomOp(op, me, p) {
    if (!SEC_SHRINK_OPS.has(op)) return roomOpInner(op, me, p);
    const room0 = store.getRoom(splitJoin(p.roomId).roomId);
    const snap = room0 && Array.isArray(room0.sections) && room0.sections.length ? closedReadersSnapshot(room0) : null;
    const r = roomOpInner(op, me, p);
    if (snap && r && r.status === 200) {
      const room = store.getRoom(room0.id);
      if (room && markStaleAfter(room, snap)) { store.saveRoom(room); broadcastRoomSettings(room); if (r.data && r.data.id === room.id) r.data = publicView(room); }
    }
    return r;
  }
  function roomOpInner(op, me, p) {
    const { roomId: rid, joinToken } = splitJoin(p.roomId);
    const room = store.getRoom(rid);
    if (!room) return { status: 404, data: { error: 'Комната не найдена' } };
    const isPart = isParticipant(room, me) || room.owner === me;
    switch (op) {
      case 'get': return roomOnlineCountFresh(room).then((online) => ({ status: 200, data: { ...publicView(room), online, secOffMine: secOffOf(room, me) } })); // 2.1.75 (00o): промис — вызывающие ждут await
      case 'join':
        if (isBanned(room, me)) return { status: 403, data: { error: 'Вы забанены в этой комнате' } };
        // Частная комната с токеном ссылки: вступают приглашённые (уже в списке) или по ссылке с верным токеном.
        if (room.privacy !== 'public' && room.joinSecret && !isPart && joinToken !== room.joinSecret) return { status: 403, data: { error: 'Частная комната: вступить можно только по приглашению или по ссылке от администратора', code: 'invite-only' } };
        if (roomFull(room, me)) return { status: 403, data: { error: `Группа заполнена (${oldGroupMax()}). Владелец может перевести её на общий ключ — тогда потолка нет`, code: 'room-full' } }; // 00G этап 0
        { const was = isPart; if (!was) gkMarkJoin(room, me); addParticipant(room, me); store.saveRoom(room); if (!was && room.type === 'group') broadcastRoomSettings(room); } // 2.1.63: состав/роли у всех сразу
        return { status: 200, data: publicView(room) };
      case 'pin': { // 2.1.68: закрепить/открепить сообщение
        try { pinMessage(room, me, p.msgId, { unpin: !!p.unpin, from: p.from || null }); } catch (e) { return { status: 403, data: { error: e.message } }; }
        store.saveRoom(room); broadcastRoomSettings(room);
        return { status: 200, data: publicView(room) };
      }
      case 'keep': { // 2.1.100: «не удалять автоматически» (владелец/админы)
        try { keepMessage(room, me, p.msgId, { off: !!p.off }); } catch (e) { return { status: 403, data: { error: e.message } }; }
        store.saveRoom(room); broadcastRoomSettings(room);
        return { status: 200, data: publicView(room) };
      }
      case 'sec-off': { // 2.1.100: личная отписка от подпапки (у себя: сообщения этой подпапки не приходят)
        if (!isPart) return { status: 403, data: { error: 'Вы не участник' } };
        let list; try { list = setSecOff(room, me, String(p.secId || ''), !!p.off); } catch (e) { return { status: 400, data: { error: e.message } }; }
        store.saveRoom(room);
        return { status: 200, data: { ok: true, secOff: list } };
      }
      case 'leave': { const was = isPart; removeParticipant(room, me); store.saveRoom(room); if (was && room.type === 'group') broadcastRoomSettings(room); return { status: 200, data: { ok: true } }; }
      case 'share': {
        // Токен для ссылки-приглашения: выдаётся тем, кто вправе приглашать; создаётся при первом запросе
        // (комнаты без токена вступают по-старому — прежние ссылки не ломаются, пока админ не попросит новую).
        const mayInvite = canManage(room, me) || (room.type === 'group' ? (room.members.includes(me) && memberCan(room, me, 'addMembers')) : room.admins.includes(me));
        if (!mayInvite) return { status: 200, data: { name: room.name, joinToken: null } };
        if (!room.joinSecret) { room.joinSecret = randomBytes(12).toString('hex'); store.saveRoom(room); }
        return { status: 200, data: { name: room.name, joinToken: room.privacy === 'public' ? null : room.joinSecret } };
      }
      case 'invite': {
        const mayInvite = canManage(room, me) || (room.type === 'group'
          ? (room.members.includes(me) && memberCan(room, me, 'addMembers'))
          : room.admins.includes(me));
        if (!mayInvite) return { status: 403, data: { error: 'Нет прав приглашать участников' } };
        if (isBanned(room, p.userId)) return { status: 403, data: { error: 'Пользователь забанен в этой комнате' } };
        if (roomFull(room, p.userId)) return { status: 403, data: { error: `Группа заполнена (${oldGroupMax()}). Переведите её на общий ключ — тогда потолка нет`, code: 'room-full' } }; // 00G этап 0
        if (!isParticipant(room, p.userId)) gkMarkJoin(room, p.userId); addParticipant(room, p.userId); store.saveRoom(room); routeInvite(p.userId, publicView(room)); return { status: 200, data: publicView(room) };
      }
      case 'settings': {
        const wasPublic = room.privacy === 'public';
        try { setRoomSettings(room, me, p.settings || {}); } catch (e) { return { status: 403, data: { error: e.message } }; }
        if (room.type === 'channel' && room.privacy !== 'public') { try { store.clearChannelSecrets(room.id); } catch {} } // стал частным — ключ с сервера долой
        store.saveRoom(room);
        // G5: смена приватности → сразу публикуем/отзываем запись в реестре поиска.
        const isPublic = room.privacy === 'public';
        if (isPublic !== wasPublic) registryPublishRoom(room, !isPublic).catch(() => {});
        else if (isPublic) registryPublishRoom(room).catch(() => {}); // публичная: обновить имя/описание
        // Уведомляем участников об изменении настроек (клиент обновит вид/права).
        broadcastRoomSettings(room);
        return { status: 200, data: publicView(room) };
      }
      // 2.1.63: роли/модерация/теги — через roomOp, чтобы работало и в ЧУЖОЙ комнате (по федерации),
      // и чтобы ВСЕ участники сразу получали новый снимок (значки ролей, теги, права) — room-settings.
      case 'role': case 'transfer': case 'kick': case 'ban': case 'unban': case 'readonly': case 'tag': {
        const target = op === 'transfer' ? p.newOwner : p.userId;
        if (op !== 'readonly' && (typeof target !== 'string' || !target)) return { status: 400, data: { error: 'Не указан участник' } };
        try {
          if (op === 'role') setRole(room, me, target, p.role);
          else if (op === 'transfer') transferOwner(room, me, target);
          else if (op === 'kick') kick(room, me, target);
          else if (op === 'ban') ban(room, me, target);
          else if (op === 'unban') unban(room, me, target);
          else if (op === 'readonly') setReadOnly(room, me, p.readOnly);
          else if (op === 'tag') setMemberTag(room, me, target, p.tag);
        } catch (e) { return { status: 403, data: { error: e.message } }; }
        store.saveRoom(room);
        if (op === 'role') notifyUser(target, { type: 'role', roomId: room.id, role: p.role });
        else if (op === 'transfer') { notifyUser(target, { type: 'owner', roomId: room.id }); notifyUser(me, { type: 'role', roomId: room.id, role: room.type === 'channel' ? 'subscriber' : 'member' }); } // 2.1.64: бывший владелец — обычный
        else if (op === 'kick' || op === 'ban') notifyUser(target, { type: 'kicked', roomId: room.id, ban: op === 'ban' });
        broadcastRoomSettings(room);
        return { status: 200, data: publicView(room) };
      }
      case 'send': {
        if (!canPost(room, me)) {
          // 2.1.63: причина отказа — клиент показывает её вместо «молча пропавшей» строки ввода.
          let code = 'no-send', error = 'В этой группе вам запрещено отправлять сообщения';
          if (room.type !== 'group') { code = 'channel'; error = 'В этом канале пишут только владелец и админы'; }
          else if (isBanned(room, me)) { code = 'banned'; error = 'Вы забанены в этой группе'; }
          else if (room.readOnly) { code = 'readonly'; error = 'Группа в режиме «только чтение»: пишут владелец и админы'; }
          else if (!room.members.includes(me)) { code = 'not-member'; error = 'Вы не участник этой группы'; }
          return { status: 403, data: { error, code } };
        }
        // Медленный режим: рядовой участник группы не чаще раза в slowModeSec.
        // 2.1.60: пере-доставка потерянного сообщения ОДНОМУ участнику (redeliver, после пересборки сессии) —
        // не новое сообщение в группу: медленный режим её не ограничивает (иначе лечение упиралось бы в 429).
        const _envs = Array.isArray(p.envelopes) ? p.envelopes : [];
        const _redeliverOnly = _envs.length > 0 && _envs.length <= 10 && _envs.every((e) => e && e.redeliver && e.msgId && e.to === _envs[0].to && e.msgId === _envs[0].msgId);
        if (room.type === 'group' && room.slowModeSec > 0 && !canManage(room, me) && !_redeliverOnly) {
          const key = room.id + ' ' + me; const now = Date.now(); const last = _slowLast.get(key) || 0;
          const waitMs = room.slowModeSec * 1000 - (now - last);
          if (waitMs > 0) return { status: 429, data: { error: 'Медленный режим: подождите', retryAfterSec: Math.ceil(waitMs / 1000) } };
          _slowLast.set(key, now);
        }
        for (const env of (p.envelopes || [])) deliver({ ...env, from: me, roomId: room.id, type: env.type || 'room-message' });
        return { status: 200, data: { ok: true, fanout: (p.envelopes || []).length } };
      }
      case 'channel-history': {
        if (!isPart) return { status: 403, data: { error: 'Вы не участник' } };
        const lim = Number(p.limit) > 0 ? Math.min(1000, Number(p.limit)) : 0; // 00G: страницами (новые клиенты), старые — всё сразу
        const floor = room.gk && room.historyVisible === false && room.gkJoin && room.gkJoin[me] ? Number(room.gkJoin[me]) : 0; // 00G: история скрыта — новичку только с момента вступления
        // 2.1.81 (G2): страница НАЗАД — before (seq; 0/«latest» — от самого нового) + limit. Новичок и новое устройство
        // берут последние ~150 постов, старее — по прокрутке вверх. prev — самый старый просмотренный seq (продолжать с него).
        // 2.1.82 (Fox 03.10: «потеря сообщений недопустима»): журнал по НОМЕРАМ комнаты (rseq 1, 2, 3…). r=1 + afterR — вперёд,
        // r=1 + beforeR — назад (0 — от самого нового). Ничего не выпадает молча: удалённый пост — заглушка {del}, пост закрытой
        // подпапки — заглушка {hidden}; headR — последний номер, minR — самый старый, что есть (ниже — удалено сроком / скрыто).
        if (p.r) {
          // ids=1 — только номера и msgId (без шифртекста), до 5000 за раз: клиент сверяет, всё ли у него есть, и дотягивает дыры.
          if (p.ids) {
            const il = Math.max(1, Math.min(5000, Number(p.limit) || 2000));
            const rowsI = store.channelPageR(room.id, { afterR: Number(p.afterR) || 0, floorSeq: floor, limit: il + 1, sinceAt: Number(p.sinceAt) || 0 });
            const moreI = rowsI.length > il; if (moreI) rowsI.length = il;
            const items = rowsI.map((x) => (x.del ? { r: x.rseq, id: x.msgId, d: 1 } : (x.sec && (!canReadSec(room, x.sec, me) || isSecOff(room, x.sec, me))) ? { r: x.rseq, h: 1 } : { r: x.rseq, id: x.msgId }));
            return { status: 200, data: { r: true, ids: items, more: moreI, headR: store.channelHead(room.id), minR: store.channelMinR(room.id, floor) } };
          }
          const bl = Math.max(1, Math.min(1000, lim || 150));
          const fwd = p.afterR != null && p.afterR !== '';
          const rows = store.channelPageR(room.id, fwd ? { afterR: Number(p.afterR) || 0, floorSeq: floor, limit: bl + 1 } : { beforeR: Number(p.beforeR) || 0, floorSeq: floor, limit: bl + 1 });
          const moreR = rows.length > bl; if (moreR) rows.length = bl;
          if (!fwd) rows.reverse();
          const postsR = rows.map((x) => (x.del ? { msgId: x.msgId, del: 1, rseq: x.rseq, seq: x.seq, at: x.at } : (x.sec && (!canReadSec(room, x.sec, me) || isSecOff(room, x.sec, me))) ? { rseq: x.rseq, seq: x.seq, at: x.at, hidden: 1 } : x));
          return { status: 200, data: { r: true, posts: postsR, more: moreR, headR: store.channelHead(room.id), minR: store.channelMinR(room.id, floor) } };
        }
        if (p.before != null && p.before !== '') {
          const bl = lim || 100; const bv = Number(p.before) > 0 ? Number(p.before) : Infinity;
          const rawB = store.channelHistoryBefore(room.id, bv, floor, bl + 1);
          const moreB = rawB.length > bl; if (moreB) rawB.length = bl;
          const prev = rawB.length ? rawB[rawB.length - 1].seq : (isFinite(bv) ? bv : 0);
          const postsB = rawB.reverse().filter((x) => x && !x.del && (!x.sec || (canReadSec(room, x.sec, me) && !isSecOff(room, x.sec, me)))); // 2.1.82: заглушки удалённых — только в режиме r
          return { status: 200, data: { posts: postsB, more: moreB, prev, next: rawB.length ? rawB[rawB.length - 1].seq : 0, back: true } };
        }
        const raw = store.channelHistory(room.id, Math.max(floor, Number(p.since || 0)), lim ? lim + 1 : 0);
        const more = lim > 0 && raw.length > lim; if (more) raw.length = lim;
        // 2.1.80: посты закрытых разделов — только допущенным; посты удалённых разделов — никому.
        // next — seq последнего просмотренного поста: страница могла целиком отфильтроваться, клиенту надо идти дальше.
        const posts = raw.filter((x) => x && !x.del && (!x.sec || (canReadSec(room, x.sec, me) && !isSecOff(room, x.sec, me)))); // 2.1.82: заглушки удалённых старым клиентам не отдаём
        return { status: 200, data: { posts, more, next: raw.length ? raw[raw.length - 1].seq : Number(p.since || 0), headR: store.channelHead(room.id) } };
      }
      case 'channel-delete': { // 00G: удалить пост группы на общем ключе / канала «у всех» (автор, модератор, админ, владелец)
        const cur = store.getChannelPost(room.id, p.msgId);
        if (!cur) return { status: 404, data: { error: 'Сообщение не найдено' } };
        if (cur.post.from !== me && !canModerate(room, me) && !(cur.post.sec && isSecOwner(room, cur.post.sec, me))) return { status: 403, data: { error: 'Нет прав удалять это сообщение' } }; // 2.1.84: и владелец подпапки
        store.deleteChannelPost(room.id, p.msgId);
        if (unpinGone(room, [p.msgId])) { store.saveRoom(room); broadcastRoomSettings(room); } // 2.1.100: удалённое не висит в закрепе
        try { const nc = store.commentsDeleteThread(room.id, p.msgId); if (nc) store.logDel('comment-delete', { userId: me, target: room.id, n: nc, detail: 'вместе с постом ' + String(p.msgId || '') }); } catch {} // 2.1.83: обсуждение — вместе с постом
        store.logDel('post-delete', { userId: me, target: room.id, n: 1, detail: String(p.msgId || '') + (cur.post.from !== me ? ' (автор ' + cur.post.from + ')' : '') }); // 2.1.82
        const ns = new Set([room.owner, ...(room.admins || []), ...(room.subscribers || []), ...(room.members || [])].filter(Boolean));
        for (const u of ns) routeDeletion(u, p.msgId, room.id).catch(() => {});
        return { status: 200, data: { ok: true, msgId: p.msgId, affected: ns.size } };
      }
      case 'channel-keys':
        if (!isPart) return { status: 403, data: { error: 'Вы не участник' } };
        return { status: 200, data: { keys: store.getChannelKeys(room.id, me) } };
      case 'channel-secret': // серверный общий ключ канала — ТОЛЬКО для публичных каналов (их и так читает кто угодно)
        if (!isPart) return { status: 403, data: { error: 'Вы не участник' } };
        return { status: 200, data: { secrets: room.privacy === 'public' && room.type === 'channel' ? store.getChannelSecrets(room.id) : {} } }; // 00G: ключ группы — только обёртками
      case 'channel-set-secret': // сохранить общий ключ канала (владелец/админ)
        if (!canManage(room, me)) return { status: 403, data: { error: 'Управлять ключом канала может владелец или админ' } };
        // К5 (аудит 2026-09-19, решение Fox 20.09): ключ ЧАСТНОГО канала сервер больше не хранит — он раздаётся
        // только обёрнутым на ключ каждого подписчика (channel-grant). Публичный канал — как раньше.
        if (room.privacy !== 'public' || room.type !== 'channel') return { status: 200, data: { ok: true, stored: false, reason: 'private' } }; // 00G: группы — только обёртками
        for (const [ep, hex] of Object.entries(p.secrets || {})) if (hex) store.setChannelSecret(room.id, ep, hex);
        return { status: 200, data: { ok: true, stored: true } };
      case 'channel-grant':
        // 00G: в группе на общем ключе ключ выдаёт любой участник (он знает ключ) — но только участникам группы.
        if (!canManage(room, me) && !(room.gk && isPart)) return { status: 403, data: { error: 'Раздавать ключи канала может владелец или админ' } };
        { let stored = 0; const got = new Set();
          for (const g of (p.grants || []).slice(0, 1000)) { if (!g || typeof g.userId !== 'string' || typeof g.wrapped !== 'string' || !g.wrapped) continue; if (room.gk && !canManage(room, me) && !isParticipant(room, g.userId)) continue; store.grantChannelKeys(room.id, g.userId, [{ epoch: g.epoch, wrapped: g.wrapped }]); stored++; got.add(g.userId); }
          // 2.1.77: получателю — «ключ пришёл» (догнать журнал сразу, не ждать кнопки/перезапуска)
          if (room.gk) for (const u of got) { if (u === me) continue; const ev = { type: 'channel-keys-granted', roomId: room.id }; if (isLocal(u)) notifyEvent(u, ev); else federationPost(domainOf(u), '/_prizrak/federation/v1/channel-evt', { to: u, ev }).catch(() => {}); }
          return { status: 200, data: { ok: true, stored } }; }
      case 'channel-rotate': { // 00G: новая эпоха ключа (канал — владелец/админ; группа на общем ключе — и любой участник, если состав уменьшился)
        if (!canManage(room, me) && !(room.gk && isPart && room.keyStale)) return { status: 403, data: { error: 'Ротация ключа — владелец или админ' } };
        if (room.gk && !canManage(room, me) && p.expect != null && Number(p.expect) !== (room.keyEpoch || 1)) return { status: 200, data: { ok: true, epoch: room.keyEpoch, already: true } }; // гонка: эпоху уже сменили
        room.keyEpoch = (room.keyEpoch || 1) + 1; room.keyStale = false; store.saveRoom(room);
        return { status: 200, data: { ok: true, epoch: room.keyEpoch } };
      }
      case 'gk-convert': { // 00G: владелец переводит старую группу на общий ключ (одна запись на сообщение, до 200 000 участников)
        if (room.type !== 'group') return { status: 400, data: { error: 'Только для групп' } };
        if (room.owner !== me) return { status: 403, data: { error: 'Перевести группу может только владелец' } };
        if (room.gk) return { status: 200, data: { ok: true, epoch: room.keyEpoch || 1, already: true } };
        room.gk = true; room.keyEpoch = 1; room.keyStale = false; store.saveRoom(room);
        broadcastRoomSettings(room); // 2.1.77: все устройства участников сразу узнают, что группа на общем ключе
        return { status: 200, data: { ok: true, epoch: 1, room: publicView(room) } };
      }
      case 'gk-missing': { // 2.1.77: кому не выдан ключ текущей эпохи (самолечение: любой держатель ключа до-раздаёт)
        if (!room.gk) return { status: 400, data: { error: 'Группа не на общем ключе' } };
        if (!isPart) return { status: 403, data: { error: 'Вы не участник' } };
        const ep = room.keyEpoch || 1; const have = new Set(store.channelKeyHolders(room.id, ep));
        const parts = [...new Set([room.owner, ...(room.admins || []), ...(room.members || [])].filter(Boolean))].filter((u) => !(room.banned || []).includes(u));
        const missing = parts.filter((u) => !have.has(u));
        return { status: 200, data: { epoch: ep, total: parts.length, missing: missing.slice(0, 5000) } };
      }
      case 'channel-post': {
        // 2.1.84: владелец подпапки пишет в неё, даже если в самой группе/канале ему писать нельзя
        const _secOwner = p.sec && isSecOwner(room, String(p.sec), me) && !isBanned(room, me) && (isPart || room.owner === me);
        if (!_secOwner && !canPost(room, me)) return { status: 403, data: { error: room.type === 'group' ? 'В этой группе вам запрещено отправлять сообщения' : 'В этот канал вам нельзя писать', code: room.type === 'group' ? (room.readOnly ? 'readonly' : 'no-send') : 'channel' } };
        if (room.type === 'group' && !room.gk) return { status: 400, data: { error: 'Группа не на общем ключе' } };
        if (typeof p.ct !== 'string' || p.ct.length > 2 * 1024 * 1024) return { status: 413, data: { error: 'Слишком большое сообщение' } }; // 1 МБ шифртекста (hex)
        if (room.type === 'group' && room.slowModeSec > 0 && !canManage(room, me)) { // медленный режим — как у попарной группы
          const key = room.id + ' ' + me; const now = Date.now(); const last = _slowLast.get(key) || 0;
          const waitMs = room.slowModeSec * 1000 - (now - last);
          if (waitMs > 0) return { status: 429, data: { error: 'Медленный режим: подождите', retryAfterSec: Math.ceil(waitMs / 1000) } };
          _slowLast.set(key, now);
        }
        if (room.gk && p.msgId && store.hasChannelPostId(room.id, p.msgId)) {
          let cur = store.getChannelPost(room.id, p.msgId, { withDeleted: true });
          // 2.1.89 (Fox 05.10: «писал в «Баги» — после рестарта в Общем»): повтор той же отправки (очередь, ретрай) с меткой подпапки,
          // а первая попытка легла без метки — раньше метка молча терялась навсегда. Автор, пост не удалён и не в подпапке, подпапка
          // есть и в неё можно писать (закрытая — на её ключе текущей эпохи) → ставим метку и свежий шифр, позиция та же.
          if (cur && !cur.post.del && !cur.post.sec && cur.post.from === me && p.sec && typeof p.ct === 'string' && p.ct.length <= 2 * 1024 * 1024) {
            const s2 = secById(room, String(p.sec));
            if (s2 && sectionsOn(room) && canReadSec(room, s2.id, me) && secPostAllowed(room, s2.id, me) !== false) {
              const closed2 = !secOpen(room, s2.id);
              if (!closed2 || (p.sk && !s2.keyStale && Number(p.epoch) === (s2.keyEpoch || 1))) {
                const saved = store.editChannelPost(room.id, p.msgId, { sec: s2.id, ...(closed2 ? { sk: 1 } : {}), epoch: p.epoch, ct: p.ct, nonce: p.nonce });
                if (saved) { cur = saved; for (const u of readersOf(room, s2.id)) notifyUser(u, { type: 'channel-edit', roomId: room.id, msgId: p.msgId, post: saved.post, moved: true }); }
              }
            }
          }
          return { status: 200, data: { ok: true, seq: cur ? cur.seq : 0, ...(cur && cur.post.rseq ? { rseq: cur.post.rseq } : {}), msgId: p.msgId, dup: true, ...(cur && cur.post.sec ? { sec: cur.post.sec } : {}), ...(cur && cur.post.del ? { deleted: true } : {}) } };
        } // повтор той же отправки (офлайн-очередь)
        // 2.1.80: пост в раздел — раздел должен быть, писать может только тот, кто его читает; закрытый — на ключе раздела текущей эпохи.
        let sec = null, sk = 0;
        if (p.sec) {
          const s = secById(room, String(p.sec));
          if (!s || !sectionsOn(room)) return { status: 404, data: { error: 'Подпапка не найдена', code: 'sec-gone' } };
          if (!canReadSec(room, s.id, me)) return { status: 403, data: { error: 'Нет доступа к подпапке', code: 'sec-denied' } };
          if (secPostAllowed(room, s.id, me) === false) return { status: 403, data: { error: 'В этой подпапке пишут только её владельцы', code: 'sec-owners' } }; // 2.1.84
          sec = s.id;
          if (!secOpen(room, s.id)) {
            if (s.keyStale) return { status: 409, data: { error: 'Нужен новый ключ подпапки', code: 'sec-stale', epoch: s.keyEpoch || 1 } };
            if (!p.sk || Number(p.epoch) !== (s.keyEpoch || 1)) return { status: 409, data: { error: 'Подпапка закрыта: нужен её ключ текущей эпохи', code: 'sec-epoch', epoch: s.keyEpoch || 1 } };
            sk = 1;
          }
        }
        const _post = { msgId: p.msgId, from: me, epoch: p.epoch, ct: p.ct, nonce: p.nonce, ...(sec ? { sec } : {}), ...(sk ? { sk: 1 } : {}) };
        const entry = store.appendChannelPost(room.id, _post);
        fanoutChannelPost(room, me, { seq: entry.seq, rseq: entry.rseq, at: entry.at, ..._post });
        return { status: 200, data: { ok: true, seq: entry.seq, rseq: entry.rseq, at: entry.at, msgId: p.msgId, ...(sec ? { sec } : {}) } };
      }
      // ── 2.1.83 (Fox 03.10: «комментарии к постам, как в телеге»): обсуждение поста канала / группы на общем ключе ──
      // Писать может любой участник (и подписчик канала, которому сам канал закрыт), если владелец/админ включил
      // «Комментарии». Содержимое — шифр ключом комнаты (как пост), с подписью автора; сервер видит только, к какому посту.
      case 'comment-post': {
        if (!isPart) return { status: 403, data: { error: 'Комментировать могут участники', code: 'not-member' } };
        if (isBanned(room, me)) return { status: 403, data: { error: 'Вы забанены в этой комнате', code: 'banned' } };
        if (room.type === 'group' && !canManage(room, me) && !memberCan(room, me, 'sendMessages')) return { status: 403, data: { error: 'Вам запрещено писать в этой группе', code: 'no-send' } };
        if (typeof p.thread !== 'string' || !p.thread || typeof p.msgId !== 'string' || !p.msgId || p.msgId.length > 128) return { status: 400, data: { error: 'Не указан пост или id комментария' } };
        if (typeof p.ct !== 'string' || p.ct.length > 2 * 1024 * 1024) return { status: 413, data: { error: 'Слишком большой комментарий' } };
        const par = store.getChannelPost(room.id, p.thread);
        if (!par) return { status: 404, data: { error: 'Пост не найден (удалён?)', code: 'post-gone' } };
        // 2.1.84: комментарии — для всей комнаты или только для подпапки поста
        if (!commentsOn(room) && !(par.post.sec && room.gk !== false && secCommentsOn(room, par.post.sec))) return { status: 403, data: { error: 'Комментарии в этой комнате выключены', code: 'comments-off' } };
        if (par.post.sec && !canReadSec(room, par.post.sec, me)) return { status: 403, data: { error: 'Нет доступа к подпапке', code: 'sec-denied' } };
        // закрытая подпапка — комментарий шифруется её ключом текущей эпохи (как пост), иначе прочли бы все участники группы
        let _csk = 0;
        if (par.post.sec) { const sx = secById(room, par.post.sec); if (sx && !secOpen(room, sx.id)) { if (sx.keyStale || !p.sk || Number(p.epoch) !== (sx.keyEpoch || 1)) return { status: 409, data: { error: 'Подпапка закрыта: нужен её ключ текущей эпохи', code: 'sec-epoch', sec: sx.id, epoch: sx.keyEpoch || 1 } }; _csk = 1; } }
        { const dup = store.commentGet(room.id, p.msgId); if (dup) return dup.from === me ? { status: 200, data: { ok: true, id: dup.id, at: dup.at, msgId: p.msgId, count: store.commentCount(room.id, p.thread), dup: true } } : { status: 409, data: { error: 'Такой id комментария уже занят' } }; }
        if (room.slowModeSec > 0 && !canManage(room, me)) {
          const key = room.id + ' c ' + me; const now = Date.now(); const last = _slowLast.get(key) || 0; const waitMs = room.slowModeSec * 1000 - (now - last);
          if (waitMs > 0) return { status: 429, data: { error: 'Медленный режим: подождите', retryAfterSec: Math.ceil(waitMs / 1000) } };
          _slowLast.set(key, now);
        }
        const post = { msgId: p.msgId, from: me, epoch: p.epoch, ct: p.ct, nonce: p.nonce, ...(_csk ? { sec: par.post.sec, sk: 1 } : {}) };
        const r = store.commentAdd(room.id, p.thread, post); const count = store.commentCount(room.id, p.thread);
        fanoutComment(room, me, par.post.sec || null, { type: 'channel-comment', roomId: room.id, thread: p.thread, count, post: { ...post, id: r.id, at: r.at } });
        return { status: 200, data: { ok: true, id: r.id, at: r.at, msgId: p.msgId, count } };
      }
      case 'comment-list': case 'comment-counts': {
        if (!isPart && !(room.type === 'channel' && room.privacy === 'public')) return { status: 403, data: { error: 'Вы не участник' } };
        if (op === 'comment-counts') {
          const threads = (Array.isArray(p.threads) ? p.threads : []).filter((t) => typeof t === 'string' && t).slice(0, 500);
          return { status: 200, data: { counts: store.commentCounts(room.id, threads), comments: commentsOn(room) } };
        }
        const par = typeof p.thread === 'string' && p.thread ? store.getChannelPost(room.id, p.thread) : null;
        if (par && par.post.sec && !canReadSec(room, par.post.sec, me)) return { status: 403, data: { error: 'Нет доступа к подпапке', code: 'sec-denied' } };
        const pg = store.commentsPage(room.id, String(p.thread || ''), { after: p.after != null && p.after !== '' ? Number(p.after) || 0 : null, before: Number(p.before) || 0, limit: Number(p.limit) || 100 });
        const items = pg.list.map((c) => (c.del ? { id: c.id, msgId: c.msgId, at: c.at, del: 1 } : { id: c.id, msgId: c.msgId, from: c.from, at: c.at, ...(c.editedAt ? { editedAt: c.editedAt } : {}), epoch: c.post && c.post.epoch, ct: c.post && c.post.ct, nonce: c.post && c.post.nonce, ...(c.post && c.post.sk ? { sec: c.post.sec, sk: 1 } : {}) }));
        return { status: 200, data: { items, more: pg.more, count: store.commentCount(room.id, String(p.thread || '')), comments: commentsOn(room), postGone: !par } };
      }
      case 'comment-edit': {
        const cur = store.commentGet(room.id, p.msgId);
        if (!cur || cur.del) return { status: 404, data: { error: 'Комментарий не найден' } };
        if (cur.from !== me) return { status: 403, data: { error: 'Править комментарий может только автор' } };
        if (Date.now() - cur.at > EDIT_WINDOW_MS) return { status: 403, data: { error: 'Окно редактирования (48ч) истекло' } };
        if (typeof p.ct !== 'string' || p.ct.length > 2 * 1024 * 1024) return { status: 413, data: { error: 'Слишком большой комментарий' } };
        const editedAt = Date.now();
        if (cur.post && cur.post.sk) { const sx = secById(room, cur.post.sec); if (!sx || sx.keyStale || !p.sk || Number(p.epoch) !== (sx.keyEpoch || 1)) return { status: 409, data: { error: 'Подпапка закрыта: нужен её ключ текущей эпохи', code: 'sec-epoch', sec: cur.post.sec, epoch: sx ? sx.keyEpoch || 1 : 1 } }; }
        const saved = store.commentEdit(room.id, p.msgId, { epoch: p.epoch, ct: p.ct, nonce: p.nonce, editedAt });
        const par = store.getChannelPost(room.id, cur.thread);
        fanoutComment(room, me, par && par.post.sec || null, { type: 'channel-comment-edit', roomId: room.id, thread: cur.thread, post: { ...(saved && saved.post || {}), id: cur.id, msgId: p.msgId, from: me, at: cur.at, editedAt } });
        return { status: 200, data: { ok: true, msgId: p.msgId, editedAt } };
      }
      case 'comment-delete': {
        const cur = store.commentGet(room.id, p.msgId);
        if (!cur || cur.del) return { status: 404, data: { error: 'Комментарий не найден' } };
        { const _par = store.getChannelPost(room.id, cur.thread); const _so = _par && _par.post.sec && isSecOwner(room, _par.post.sec, me); // 2.1.84: и владелец подпапки
          if (cur.from !== me && !canModerate(room, me) && !_so) return { status: 403, data: { error: 'Удалить комментарий может автор, модератор или админ' } }; }
        store.commentDelete(room.id, p.msgId);
        store.logDel('comment-delete', { userId: me, target: room.id, n: 1, detail: String(p.msgId) + (cur.from !== me ? ' (автор ' + cur.from + ')' : '') });
        const count = store.commentCount(room.id, cur.thread); const par = store.getChannelPost(room.id, cur.thread);
        fanoutComment(room, me, par && par.post.sec || null, { type: 'channel-comment-del', roomId: room.id, thread: cur.thread, msgId: p.msgId, count });
        return { status: 200, data: { ok: true, count } };
      }
      case 'channel-edit': {
        const cur = store.getChannelPost(room.id, p.msgId);
        if (!cur) return { status: 404, data: { error: 'Пост не найден' } };
        if (cur.post.from !== me && !canEditAny(room, me)) return { status: 403, data: { error: 'Править пост может автор, админ или назначенный редактор' } };
        if (cur.post.sec && !canReadSec(room, cur.post.sec, me)) return { status: 403, data: { error: 'Нет доступа к подпапке', code: 'sec-denied' } };
        if (cur.post.from === me && cur.at && (Date.now() - cur.at) > EDIT_WINDOW_MS) return { status: 403, data: { error: 'Окно редактирования (48ч) истекло' } };   // 2.1.226: окно — только автору; админ/редактор правит заявку в любой момент
        // 2.1.80: правка в закрытой подпапке — ключом подпапки текущей эпохи; подпись правки — по новой эпохе (sigEp сбрасываем)
        if (cur.post.sec && cur.post.sk) { const sx = secById(room, cur.post.sec); if (!p.sk || !sx || Number(p.epoch) !== (sx.keyEpoch || 1)) return { status: 409, data: { error: 'Подпапка закрыта: нужен её ключ текущей эпохи', code: 'sec-epoch' } }; }
        const r = editChannelPost(room, me, p.msgId, { epoch: p.epoch, ct: p.ct, nonce: p.nonce, editedAt: p.editedAt || Date.now(), sigEp: undefined });
        if (!r.ok) return { status: 404, data: { error: 'Пост не найден' } };
        return { status: 200, data: { ok: true, seq: r.seq, msgId: p.msgId } };
      }
      case 'channel-reactions':
        if (!isPart) return { status: 403, data: { error: 'Вы не участник' } };
        return { status: 200, data: { reactions: store.reactionsForRoom(room.id, me) } };
      case 'request-keys': {
        if (!isPart) return { status: 403, data: { error: 'Вы не участник' } };
        // Просим владельца/админов выдать ключ этому участнику. Локальным — и live,
        // и durable (обработают при следующем входе, если сейчас офлайн). Чужим — по федерации.
        // 00G: в группе на общем ключе выдать ключ может любой участник — вдобавок к админам зовём до 10 участников,
        // которые сейчас в сети на этом сервере (админы могут быть офлайн сутками).
        const _askers = new Set([room.owner, ...(room.admins || [])].filter(Boolean));
        if (room.gk) { let k = 0; for (const u of (room.members || [])) { if (k >= 10) break; if (u !== me && !_askers.has(u) && isLocal(u) && live.has(u)) { _askers.add(u); k++; } } }
        _askers.delete(me);
        for (const u of _askers) {
          const ev = { type: 'channel-keyreq', roomId: room.id, from: me };
          if (isLocal(u)) { const qid = store.pushKeyReq(u, { roomId: room.id, from: me }); notifyEvent(u, { ...ev, qid }); }
          else federationPost(domainOf(u), '/_prizrak/federation/v1/channel-evt', { to: u, ev, durable: true }).catch(() => {});
        }
        return { status: 200, data: { ok: true } };
      }
      case 'channel-react': {
        if (room.reactionsEnabled === false) return { status: 403, data: { error: 'Реакции в этом канале отключены' } };
        if (!isPart) return { status: 403, data: { error: 'Вы не участник' } };
        if (!p.emoji || typeof p.emoji !== 'string') return { status: 400, data: { error: 'Нужен emoji' } };
        const cur = store.reactionSummary(room.id, p.msgId, me), maxR = room.maxReactions || 11;
        const isNew = !(p.emoji in (cur.counts || {})), removing = (cur.mine || []).includes(p.emoji);
        if (isNew && !removing && Object.keys(cur.counts || {}).length >= maxR) return { status: 403, data: { error: `Достигнут лимит реакций на публикацию (${maxR})` } };
        const sum = store.toggleReaction(room.id, p.msgId, p.emoji, me); notifyReaction(room, p.msgId);
        return { status: 200, data: sum };
      }
      case 'channel-react-paid': {
        if (!room.paidReactionsEnabled) return { status: 403, data: { error: 'Платные реакции в этом канале отключены' } };
        if (!isPart) return { status: 403, data: { error: 'Вы не участник' } };
        const amt = Math.floor(Number(p.amount)); if (!(amt > 0)) return { status: 400, data: { error: 'Некорректная сумма' } };
        const sum = store.addPaidReaction(room.id, p.msgId, me, amt); notifyReaction(room, p.msgId);
        return { status: 200, data: sum };
      }
      case 'reactions-settings':
        try { setRoomReactions(room, me, p); } catch (e) { return { status: 403, data: { error: e.message } }; }
        store.saveRoom(room); return { status: 200, data: publicView(room) };
      case 'retention': {
        if (!canManage(room, me)) return { status: 403, data: { error: 'Менять срок хранения может владелец или админ' } };
        if (!isValidRetention(p.retention)) return { status: 400, data: { error: 'Недопустимый срок' } };
        const effective = clampRetention(p.retention, cfg.historyRetention);
        room.retention = effective; store.saveRoom(room);
        broadcastRoomSettings(room); // срок автоудаления — часть снимка комнаты: все устройства участников узнают сразу
        return { status: 200, data: { ok: true, requested: p.retention, effective, adminMax: cfg.historyRetention, clamped: effective !== p.retention } };
      }
      // ── 2.1.80: подпапки (разделы) ─────────────────────────────────────────────────────────────────────────
      case 'sec-create': case 'sec-update': case 'sec-delete': case 'sec-delete-all': {
        // 2.1.84: владелец подпапки сам переименовывает её и включает в ней комментарии (доступ, владельцев, место — админы)
        const _secOwnEdit = op === 'sec-update' && isSecOwner(room, String(p.id || ''), me) && p.rule === undefined && p.owners === undefined && p.parentId === undefined;
        if (!canManage(room, me) && !_secOwnEdit) return { status: 403, data: { error: 'Подпапками управляют владелец и админы' } };
        let out = {};
        try {
          if (op === 'sec-create') { const sx = createSection(room, { parentId: p.parentId || null, meta: p.meta, rule: p.rule, owners: p.owners, comments: !!p.comments, write: p.write }); out = { id: sx.id }; }
          else if (op === 'sec-update') updateSection(room, String(p.id || ''), { meta: p.meta, rule: p.rule, parentId: p.parentId, order: p.order, owners: p.owners, comments: p.comments === undefined ? undefined : !!p.comments, write: p.write });
          else {
            const gone = op === 'sec-delete' ? deleteSection(room, String(p.id || '')) : (Array.isArray(room.sections) ? room.sections.map((x) => x.id) : []);
            if (op === 'sec-delete-all') { room.sections = []; room.sectionsOn = false; }
            const n = store.deleteChannelPostsBySec(room.id, gone); // журнал ветки (тексты; вложения уходят по сроку хранения)
            if (n) store.logDel('section-delete', { userId: me, target: room.id, n, detail: gone.join(',') }); // 2.1.82
            for (const id of gone) store.deleteChannelKeysRoom(secKeyRoom(room.id, id));
            out = { deleted: gone, posts: n };
          }
        } catch (e) { return { status: 400, data: { error: e.message } }; }
        store.saveRoom(room); broadcastRoomSettings(room);
        return { status: 200, data: { ok: true, ...out, room: publicView(room) } };
      }
      case 'sec-keys': { // мои обёрнутые ключи закрытого раздела (все эпохи)
        const sx = secById(room, String(p.id || '')); if (!sx) return { status: 404, data: { error: 'Подпапка не найдена', code: 'sec-gone' } };
        if (!canReadSec(room, sx.id, me)) return { status: 403, data: { error: 'Нет доступа к подпапке', code: 'sec-denied' } };
        return { status: 200, data: { epoch: sx.keyEpoch || 1, keys: store.getChannelKeys(secKeyRoom(room.id, sx.id), me) } };
      }
      case 'sec-grant': { // выдать ключ раздела: выдаёт тот, кто его читает; получают только допущенные
        const sx = secById(room, String(p.id || '')); if (!sx) return { status: 404, data: { error: 'Подпапка не найдена', code: 'sec-gone' } };
        if (!canReadSec(room, sx.id, me)) return { status: 403, data: { error: 'Нет доступа к подпапке', code: 'sec-denied' } };
        let stored = 0; const got = new Set(); const kr = secKeyRoom(room.id, sx.id);
        for (const g of (p.grants || []).slice(0, 2000)) {
          if (!g || typeof g.userId !== 'string' || typeof g.wrapped !== 'string' || !g.wrapped) continue;
          if (!canReadSec(room, sx.id, g.userId)) continue;
          store.grantChannelKeys(kr, g.userId, [{ epoch: g.epoch, wrapped: g.wrapped }]); stored++; got.add(g.userId);
        }
        for (const u of got) if (u !== me) notifyUser(u, { type: 'channel-keys-granted', roomId: room.id, sec: sx.id });
        return { status: 200, data: { ok: true, stored } };
      }
      case 'sec-rotate': { // новая эпоха ключа раздела (админ — всегда; допущенный — если раздел помечен keyStale)
        const sx = secById(room, String(p.id || '')); if (!sx) return { status: 404, data: { error: 'Подпапка не найдена', code: 'sec-gone' } };
        if (!canReadSec(room, sx.id, me)) return { status: 403, data: { error: 'Нет доступа к подпапке', code: 'sec-denied' } };
        if (!canManage(room, me) && !sx.keyStale) return { status: 403, data: { error: 'Сменить ключ подпапки может владелец или админ' } };
        if (p.expect != null && Number(p.expect) !== (sx.keyEpoch || 1)) return { status: 200, data: { ok: true, epoch: sx.keyEpoch || 1, already: true } }; // гонка
        sx.keyEpoch = (sx.keyEpoch || 1) + 1; sx.keyStale = false; store.saveRoom(room); broadcastRoomSettings(room);
        return { status: 200, data: { ok: true, epoch: sx.keyEpoch } };
      }
      case 'sec-missing': { // кому из допущенных не выдан ключ текущей эпохи раздела (самолечение)
        const sx = secById(room, String(p.id || '')); if (!sx) return { status: 404, data: { error: 'Подпапка не найдена', code: 'sec-gone' } };
        if (!canReadSec(room, sx.id, me)) return { status: 403, data: { error: 'Нет доступа к подпапке', code: 'sec-denied' } };
        const ep = sx.keyEpoch || 1; const have = new Set(store.channelKeyHolders(secKeyRoom(room.id, sx.id), ep));
        const rd = readersOf(room, sx.id); const missing = rd.filter((u) => !have.has(u));
        return { status: 200, data: { epoch: ep, total: rd.length, missing: missing.slice(0, 5000), holders: have.size } };
      }
      case 'channel-move': { // перенести сообщение в другой раздел (админ): клиент перешифровал под ключ цели, позиция (seq) сохраняется
        if (!canManage(room, me)) return { status: 403, data: { error: 'Переносить сообщения между подпапками могут владелец и админы' } };
        const cur = store.getChannelPost(room.id, p.msgId); if (!cur) return { status: 404, data: { error: 'Сообщение не найдено' } };
        const from = cur.post.sec || null; const to = p.sec ? String(p.sec) : null;
        if (to && !secById(room, to)) return { status: 404, data: { error: 'Подпапка не найдена', code: 'sec-gone' } };
        if ((from && !canReadSec(room, from, me)) || (to && !canReadSec(room, to, me))) return { status: 403, data: { error: 'Нет доступа к подпапке', code: 'sec-denied' } };
        if (typeof p.ct !== 'string' || p.ct.length > 2 * 1024 * 1024) return { status: 413, data: { error: 'Слишком большое сообщение' } };
        const closed = to && !secOpen(room, to);
        if (closed && (!p.sk || Number(p.epoch) !== (secById(room, to).keyEpoch || 1))) return { status: 409, data: { error: 'Подпапка закрыта: нужен её ключ текущей эпохи', code: 'sec-epoch' } };
        const prevReaders = new Set(readersOf(room, from));
        const next = { ...cur.post, epoch: p.epoch, ct: p.ct, nonce: p.nonce }; delete next.sec; delete next.sk; delete next.sigEp;
        if (p.sigEp != null && Number.isFinite(Number(p.sigEp))) next.sigEp = Number(p.sigEp); // подпись автора — по эпохе, в которой он писал
        if (to) next.sec = to; if (closed) next.sk = 1;
        const saved = store.replaceChannelPost(room.id, p.msgId, next); if (!saved) return { status: 404, data: { error: 'Сообщение не найдено' } };
        const nowReaders = new Set(readersOf(room, to));
        for (const u of nowReaders) notifyUser(u, { type: 'channel-edit', roomId: room.id, msgId: p.msgId, post: saved.post, moved: true });
        for (const u of prevReaders) if (!nowReaders.has(u)) routeDeletion(u, p.msgId, room.id).catch(() => {});
        return { status: 200, data: { ok: true, seq: saved.seq, msgId: p.msgId, sec: to } };
      }
      // ── 2.1.80: «Закрыть группу паролем» — запрос на сброс и сброс (пароль сервер не знает) ────────────────────
      case 'lock-req': {
        if (!lockSupported(room) || !room.pwLock) return { status: 400, data: { error: 'Пароль на группу не включён' } };
        if (!isPart) return { status: 403, data: { error: 'Вы не участник' } };
        const list = (Array.isArray(room.lockReqs) ? room.lockReqs : []).filter((x) => x && x.userId !== me);
        list.push({ userId: me, at: Date.now(), appPw: !!p.appPw }); while (list.length > LOCK_REQ_MAX) list.shift();
        room.lockReqs = list; store.saveRoom(room);
        for (const u of new Set([room.owner, ...(room.admins || [])].filter(Boolean))) if (u !== me) notifyUser(u, { type: 'group-lock-req', roomId: room.id, from: me, appPw: !!p.appPw });
        broadcastRoomSettings(room);
        return { status: 200, data: { ok: true } };
      }
      case 'lock-reset': {
        if (!canManage(room, me)) return { status: 403, data: { error: 'Сбросить пароль группы может владелец или админ' } };
        if (!lockSupported(room) || !room.pwLock) return { status: 400, data: { error: 'Пароль на группу не включён' } };
        const target = String(p.userId || ''); if (!isParticipant(room, target) && room.owner !== target) return { status: 400, data: { error: 'Пользователь не состоит в группе' } };
        const all = { ...(room.lockReset || {}) }; all[target] = (Number(all[target]) || 0) + 1; room.lockReset = all;
        room.lockReqs = (Array.isArray(room.lockReqs) ? room.lockReqs : []).filter((x) => x && x.userId !== target);
        store.saveRoom(room);
        notifyUser(target, { type: 'group-lock-reset', roomId: room.id, seq: all[target], by: me });
        broadcastRoomSettings(room);
        return { status: 200, data: { ok: true, seq: all[target] } };
      }
      case 'lock-req-dismiss': { // админ отклонил запрос (без сброса)
        if (!canManage(room, me)) return { status: 403, data: { error: 'Только владелец или админ' } };
        room.lockReqs = (Array.isArray(room.lockReqs) ? room.lockReqs : []).filter((x) => x && x.userId !== String(p.userId || ''));
        store.saveRoom(room); broadcastRoomSettings(room);
        return { status: 200, data: { ok: true } };
      }
      default: return { status: 400, data: { error: 'Неизвестная операция' } };
    }
  }
  // Событие одному пользователю по поводу комнаты: локальному — по WS, чужому — по федерации (channel-evt).
  function notifyUser(u, ev) {
    if (!u) return;
    if (isLocal(u)) notifyEvent(u, ev); else federationPost(domainOf(u), '/_prizrak/federation/v1/channel-evt', { to: u, ev }).catch(() => {});
  }
  // Снимок комнаты (publicView) всем участникам: локальным — событием, чужим — по федерации.
  function broadcastRoomSettings(room) {
    for (const u of new Set([room.owner, ...(room.admins || []), ...(room.members || []), ...(room.subscribers || [])].filter(Boolean))) {
      if (isLocal(u)) notifyEvent(u, { type: 'room-settings', roomId: room.id, room: publicView(room) });
      else federationPost(domainOf(u), '/_prizrak/federation/v1/channel-evt', { to: u, ev: { type: 'room-settings', roomId: room.id, room: publicView(room) } }).catch(() => {});
    }
  }
  // ── 2.1.67: САМОУДАЛЕНИЕ АККАУНТА (и удаление админом) ─────────────────────────────────────
  // Отсрочка (по умолчанию 7 дней) с отменой; по истечении: комнаты передаются (выбор владельца → старший админ →
  // модератор → участник) или удаляются, если в них больше никого; всё о пользователе стирается; остаётся только
  // служебная запись tombstones (410, ник занят навсегда). У собеседников — аватарка DELETED и «Удалённый аккаунт».
  const DELETE_GRACE_MS = Math.max(1000, Number(process.env.PRIZRAK_DELETE_GRACE_MS) || (Number(cfg.accountDeleteGraceDays) > 0 ? Number(cfg.accountDeleteGraceDays) * 86400e3 : 7 * 86400e3));
  const others = (room, u) => [...(room.admins || []), ...(room.moderators || []), ...(room.members || []), ...(room.subscribers || [])].filter((x, i, a) => x && x !== u && a.indexOf(x) === i && !(room.banned || []).includes(x));
  // Кому отдать комнату: явный выбор (если он в комнате и не забанен) → старший админ → модератор → участник/подписчик.
  function heirOfRoom(room, u, want) {
    const pool = others(room, u);
    if (want && pool.includes(want)) return want;
    for (const list of [room.admins, room.moderators, room.members, room.subscribers]) { const x = (list || []).find((y) => pool.includes(y)); if (x) return x; }
    return null;
  }
  async function leaveRoomsOnDelete(u, plan) {
    const choice = new Map(); for (const it of (plan && Array.isArray(plan.rooms) ? plan.rooms : [])) if (it && it.roomId) choice.set(String(it.roomId), it);
    const log = [];
    // Свои (локальные) комнаты
    const local = new Map(); for (const r of store.roomsForUser(u)) local.set(r.id, r); for (const r of store.allRooms()) if (r && r.owner === u) local.set(r.id, r);
    for (const room of local.values()) {
      try {
        const ch = choice.get(room.id) || {};
        if (room.owner === u) {
          const to = ch.action === 'delete' && !others(room, u).length ? null : heirOfRoom(room, u, ch.action === 'transfer' ? ch.to : null);
          if (!to) { store.deleteRoom(room.id); log.push({ roomId: room.id, deleted: true }); continue; }
          transferOwner(room, u, to);
          notifyUser(to, { type: 'owner', roomId: room.id });
          log.push({ roomId: room.id, owner: to });
        }
        removeParticipant(room, u); store.saveRoom(room); broadcastRoomSettings(room);
      } catch (e) { log.push({ roomId: room.id, error: e.message }); }
    }
    // Чужие комнаты (список прислал клиент при запросе) — по федерации: передать, если владелец, и выйти.
    for (const rid of (plan && Array.isArray(plan.remoteRooms) ? plan.remoteRooms : []).slice(0, 500)) {
      if (typeof rid !== 'string' || isRoomLocal(rid)) continue;
      try {
        const g = await federateRoomOp(rid, { op: 'get', me: u, roomId: rid });
        const room = g && g.data;
        if (room && room.owner === u) { const to = heirOfRoom(room, u, (choice.get(rid) || {}).to); if (to) await federateRoomOp(rid, { op: 'transfer', me: u, roomId: rid, newOwner: to }); }
        await federateRoomOp(rid, { op: 'leave', me: u, roomId: rid });
        log.push({ roomId: rid, left: true });
      } catch (e) { log.push({ roomId: rid, error: e.message }); }
    }
    return log;
  }
  async function performAccountDeletion(u, reason = 'self', plan = null) {
    if (!u || !isLocal(u)) throw new Error('Не наш пользователь');
    if (store.getTombstone(u)) return { ok: true, already: true };
    const acc = store.getAccount(u);
    if (!acc && !store.getUser(u)) throw new Error('Пользователь не найден');
    const pl = plan || (acc && acc.deletion) || null;
    const rooms = await leaveRoomsOnDelete(u, pl);
    // Живые сокеты — закрыть (устройства увидят отзыв сессии), затем стереть всё.
    try { for (const ws of (live.get(u) || [])) { try { ws.send(JSON.stringify({ type: 'account', event: 'session-revoked', at: Date.now(), reason: 'account-deleted' })); ws.close(); } catch {} } live.delete(u); } catch {}
    try { const p = store.getProfile(u); if (p && p.avatar && p.avatar.mediaId) storage.remove(p.avatar.mediaId); } catch {}
    const peers = store.peersOf(u);
    const wiped = store.wipeUser(u);
    store.logDel('account-delete', { userId: u, n: 1, detail: String(reason || '') }); // 2.1.82
    const at = Date.now();
    store.putTombstone(u, { reason, state: 'deleted', at });
    for (const x of peers) if (isLocal(x) && x !== u) notifyEvent(x, { type: 'peer-gone', userId: u, state: 'user-deleted', at });
    console.log(`[homeserver ${domain}] аккаунт ${u} удалён (${reason}); комнат: ${rooms.length}`);
    return { ok: true, userId: u, at, rooms, wiped };
  }
  async function runAccountDeletions(now = Date.now()) {
    const out = [];
    for (const d of store.dueDeletions(now)) { try { out.push(await performAccountDeletion(d.userId, 'self', d.a.deletion)); } catch (e) { out.push({ userId: d.userId, error: e.message }); } }
    return out;
  }
  // Последнего администратора удалить нельзя — иначе сервер останется без хозяина.
  function lastAdminBlock(u) {
    if (!isAdminUser(u)) return null;
    const admins = new Set([...store.listAdmins(), ...adminSet].filter((x) => x !== u && store.hasAccount(x) && !store.getTombstone(x)));
    return admins.size ? null : 'Вы единственный администратор сервера. Сначала назначьте другого администратора (Админка → Администраторы), потом удаляйте аккаунт.';
  }
  // ── 2.1.68: «ЦИФРОВОЕ НАСЛЕДСТВО» (как Legacy Contact у Apple; решения Fox 25.09) ─────────────────────
  // Владелец назначает 2–3 доверенных лица (с любых серверов), одно — наследник. Молчание 3/6/12 мес. → вопрос
  // всем назначенным → 2 подтверждения → 30 дней ожидания (любая активность владельца или «жив» — отмена) →
  // наследник указывает дату смерти → комнаты, 👻, админство сервера, запечатанное письмо → памятный аккаунт
  // (R.I.P + дата) или удаление (аватарка DELETED). Сервер владельца — единственный источник правды.
  const LEGACY_MONTH_MS = Math.max(50, Number(process.env.PRIZRAK_LEGACY_MONTH_MS) || 30 * 86400e3);
  const LEGACY_WAIT_MS = Math.max(50, Number(process.env.PRIZRAK_LEGACY_WAIT_MS) || 30 * 86400e3);
  const LEGACY_DAY_MS = LEGACY_MONTH_MS / 30;
  const LEGACY_FIX_MS = 30 * 86400e3; // дату смерти наследник может поправить 30 дней
  const LEGACY_WARN_DAYS = [30, 14, 7, 1];
  const uidRe = /^[^:\s]+:[^\s]+$/;
  const legacyOf = (u) => { const a = store.getAccount(u); return a && a.legacy && Array.isArray(a.legacy.trustees) ? a.legacy : null; };
  const saveLegacy = (u, lg) => store._updateAccount(u, { legacy: lg ? { ...lg, updatedAt: Date.now() } : null });
  const heirOfLg = (lg) => (lg.trustees.find((t) => t.role === 'heir') || {}).userId || null;
  const accepted = (lg) => lg.trustees.filter((t) => t.status === 'accepted');
  const legacyArmed = (lg) => !!lg && accepted(lg).length >= 2 && accepted(lg).some((t) => t.role === 'heir');
  function legacyLastActive(u, lg) { return Math.max(store.getLastSeen(u) || 0, (lg && lg.setAt) || 0, (lg && lg.proc && lg.proc.restartAt) || 0); }
  // Что видит доверенное лицо (без чужих подробностей: только его роль, стадия и сроки).
  function dutySnap(owner, lg, t) {
    const p = lg.proc || {}; const confirms = Object.keys(p.confirms || {}).length;
    let name = owner.split(':')[0]; try { const pr = store.getProfile(owner); if (pr && pr.displayName) name = pr.displayName; } catch {}
    return { owner, name, role: t.role, status: t.status, stage: p.stage || 'idle', askedAt: p.askedAt || null, waitUntil: p.waitUntil || null, confirms, needed: 2, myAnswer: (p.answers || {})[t.userId] || null, silenceMonths: lg.silenceMonths, mode: lg.mode, diedOn: p.diedOn || null, doneAt: p.doneAt || null, give: t.role === 'heir' ? lg.give : undefined, sealed: t.role === 'heir' ? !!lg.sealed : undefined, adminVetoed: !!p.adminVetoed };
  }
  // Событие пользователю этого сервера: durable (офлайн-устройства получат) + живым сразу.
  function legacyEvLocal(u, ev) { let qid = null; try { qid = store.pushLegacyEv(u, ev); } catch {} notifyEvent(u, { type: 'legacy', ...ev, qid }); }
  function pushDuty(owner, lg, t, evType, extra = {}) {
    const duty = dutySnap(owner, lg, t);
    if (isLocal(t.userId)) { if (evType === 'removed') store.delDuty(t.userId, owner); else store.putDuty(t.userId, owner, duty); legacyEvLocal(t.userId, { ev: evType, owner, duty, ...extra }); }
    else federationPost(domainOf(t.userId), '/_prizrak/federation/v1/legacy-evt', { to: t.userId, owner, ev: evType, duty, ...extra }).catch(() => {});
  }
  const pushAllDuties = (owner, lg, evType, extra, pred = null) => { for (const t of lg.trustees) if (!pred || pred(t)) pushDuty(owner, lg, t, evType, extra); };
  const legacyLog = (owner, what) => { try { const l = p0(store._meta('legacy-log'), []); l.push({ owner, what, at: Date.now() }); store._meta('legacy-log', JSON.stringify(l.slice(-500))); } catch {} console.log(`[homeserver ${domain}] наследство ${owner}: ${what}`); };
  const p0 = (s, d) => { try { return s == null ? d : JSON.parse(s); } catch { return d; } };
  function otherAdmins(u) { return [...new Set([...store.listAdmins(), ...adminSet])].filter((x) => x !== u && store.hasAccount(x) && !store.getTombstone(x)); }
  function legacyCancel(owner, lg, why) {
    lg.proc = { stage: 'idle', restartAt: Date.now(), warned: {} };
    saveLegacy(owner, lg);
    pushAllDuties(owner, lg, 'returned', { why }, (t) => t.status === 'accepted');
    legacyEvLocal(owner, { ev: 'cancelled', why });
    legacyLog(owner, 'процедура отменена: ' + why);
  }
  // Проверка сроков (таймер): предупреждения, вопрос доверенным, конец ожидания.
  async function runLegacy(now = Date.now()) {
    for (const { userId: u, a } of store.allAccounts()) {
      const lg = a && a.legacy; if (!lg || !Array.isArray(lg.trustees) || !legacyArmed(lg)) continue;
      if (store.getTombstone(u)) continue;
      const pr = lg.proc || (lg.proc = { stage: 'idle', warned: {} });
      if (pr.stage === 'done') continue;
      const last = legacyLastActive(u, lg);
      if (pr.stage !== 'idle' && last > (pr.askedAt || 0)) { legacyCancel(u, lg, 'owner-active'); continue; }
      if (lg.awayUntil && lg.awayUntil > now) continue; // «я в отъезде» — пауза
      const thr = (lg.silenceMonths || 3) * LEGACY_MONTH_MS; const silence = now - Math.max(last, lg.awayUntil || 0);
      if (pr.stage === 'idle') {
        const daysLeft = Math.ceil((thr - silence) / LEGACY_DAY_MS);
        pr.warned = pr.warned || {};
        if (daysLeft > 30) { if (Object.keys(pr.warned).length) { pr.warned = {}; saveLegacy(u, lg); } continue; }
        let ch = false;
        for (const d of LEGACY_WARN_DAYS) if (daysLeft <= d && daysLeft > 0 && !pr.warned[d]) { pr.warned[d] = now; ch = true; legacyEvLocal(u, { ev: 'warn', daysLeft }); }
        if (silence >= thr) { pr.stage = 'asked'; pr.askedAt = now; pr.confirms = {}; pr.answers = {}; ch = true; saveLegacy(u, lg); pushAllDuties(u, lg, 'ask', {}, (t) => t.status === 'accepted'); legacyLog(u, 'молчание вышло — вопрос доверенным'); continue; }
        if (ch) saveLegacy(u, lg);
      } else if (pr.stage === 'waiting' && now >= (pr.waitUntil || 0)) {
        pr.stage = 'ready'; pr.readyAt = now; saveLegacy(u, lg);
        pushAllDuties(u, lg, 'ready', {}, (t) => t.status === 'accepted');
        legacyLog(u, '30 дней прошли — наследник может исполнить');
      }
    }
  }
  function validDiedOn(v, owner, lg) {
    const m = String(v || '').match(/^(\d{4})-(\d{2})-(\d{2})$/); if (!m) return 'Укажите дату в формате ГГГГ-ММ-ДД';
    const d = Date.UTC(+m[1], +m[2] - 1, +m[3]); if (!isFinite(d) || new Date(d).getUTCDate() !== +m[3]) return 'Нет такой даты';
    if (d > Date.now()) return 'Дата не может быть в будущем';
    const last = store.getLastSeen(owner) || 0; if (last && d + 86400e3 <= last) return 'Дата раньше последней активности владельца';
    return null;
  }
  // Исполнение: наследник подтвердил дату смерти.
  async function legacyExecute(owner, lg, diedOn) {
    const heir = heirOfLg(lg); const pr = lg.proc; const give = lg.give || {};
    const log = [];
    // 👑 комнаты: владение — наследнику (если выбрано и он в комнате/можно добавить), иначе как при удалении (старший админ…)
    const local = new Map(); for (const r of store.roomsForUser(owner)) local.set(r.id, r); for (const r of store.allRooms()) if (r && r.owner === owner) local.set(r.id, r);
    for (const room of local.values()) {
      try {
        if (room.owner === owner) {
          let to = null;
          if (give.rooms && heir && !(room.banned || []).includes(heir)) { if (!isParticipant(room, heir)) addParticipant(room, heir); to = heir; }
          else to = heirOfRoom(room, owner, null);
          if (to) { transferOwner(room, owner, to); notifyUser(to, { type: 'owner', roomId: room.id }); log.push({ roomId: room.id, owner: to }); }
          else if (lg.mode === 'delete') { store.deleteRoom(room.id); log.push({ roomId: room.id, deleted: true }); continue; }
        }
        if (lg.mode === 'delete') removeParticipant(room, owner);
        store.saveRoom(room); broadcastRoomSettings(room);
      } catch (e) { log.push({ roomId: room.id, error: e.message }); }
    }
    for (const rid of (Array.isArray(lg.remoteRooms) ? lg.remoteRooms : []).slice(0, 500)) {
      try {
        const g = await federateRoomOp(rid, { op: 'get', me: owner, roomId: rid }); const room = g && g.data;
        if (room && room.owner === owner) {
          const to = give.rooms && heir && [room.owner, ...(room.admins || []), ...(room.moderators || []), ...(room.members || []), ...(room.subscribers || [])].includes(heir) ? heir : heirOfRoom(room, owner, null);
          if (to) await federateRoomOp(rid, { op: 'transfer', me: owner, roomId: rid, newOwner: to });
        }
        if (lg.mode === 'delete') await federateRoomOp(rid, { op: 'leave', me: owner, roomId: rid });
      } catch {}
    }
    // 👻 кошелёк этого сервера — наследнику с этого же сервера
    if (give.wallet && heir && isLocal(heir)) { try { const w = store.wallet(owner); if (w && w.balance > 0) { store.debit(owner, w.balance, { kind: 'legacy-out', to: heir }); store.credit(heir, w.balance, { kind: 'legacy-in', from: owner }); log.push({ wallet: w.balance }); } } catch (e) { log.push({ walletError: e.message }); } }
    // 🛠 админство сервера — отдельному наследнику админства (пользователь этого сервера), если другие админы не отменили
    let adminNote = null;
    if (give.admin && isAdminUser(owner) && lg.adminHeir && isLocal(lg.adminHeir) && store.hasAccount(lg.adminHeir)) {
      if (pr.adminVetoed) adminNote = 'vetoed';
      else { store.setAdmin(lg.adminHeir, true); adminNote = 'granted'; notifyEvent(lg.adminHeir, { type: 'account', event: 'admin-granted', at: Date.now() }); }
    }
    try { store.setAdmin(owner, false); } catch {}
    if (adminSet.has(owner)) adminNote = (adminNote || '') + '+cfg';
    const witnesses = Object.keys(pr.confirms || {});
    pr.stage = 'done'; pr.doneAt = Date.now(); pr.diedOn = diedOn; lg.proc = pr;
    // Живые сокеты владельца — закрыть; дальше входа нет ни у кого.
    try { for (const ws of (live.get(owner) || [])) { try { ws.send(JSON.stringify({ type: 'account', event: 'session-revoked', at: Date.now(), reason: 'account-legacy' })); ws.close(); } catch {} } live.delete(owner); } catch {}
    const peers = store.peersOf(owner);
    if (lg.mode === 'delete') {
      const sealedKeep = lg.sealed ? { sealed: lg.sealed, heir, driveManifest: (store.getAccount(owner) || {}).driveManifest || null } : null;
      await performAccountDeletion(owner, 'legacy', { rooms: [], remoteRooms: [] });
      store.putTombstone(owner, { reason: 'legacy', state: 'deleted', at: Date.now(), heir, witnesses, diedOn, legacySealed: sealedKeep });
    } else {
      saveLegacy(owner, lg);
      store.wipeTables(owner, ['tokens', 'devices', 'history', 'queues', 'cursors', 'scheduled', 'drive_mirror', 'self_settings']);
      store.putTombstone(owner, { reason: 'legacy', state: 'memorial', at: Date.now(), heir, witnesses, diedOn });
      for (const x of peers) if (isLocal(x) && x !== owner) notifyEvent(x, { type: 'peer-gone', userId: owner, state: 'user-memorial', diedOn, at: Date.now() });
    }
    pushAllDuties(owner, lg, 'done', { adminNote }, (t) => t.status === 'accepted');
    for (const x of otherAdmins(owner)) if (isLocal(x) && give.admin) legacyEvLocal(x, { ev: 'admin-done', owner, adminHeir: lg.adminHeir || null, adminNote });
    legacyLog(owner, `исполнено наследником ${heir}, дата смерти ${diedOn}, режим ${lg.mode}, админство: ${adminNote || '—'}`);
    return { ok: true, rooms: log, adminNote, mode: lg.mode };
  }
  // Ответ доверенного лица (с этого сервера или пришедший по федерации).
  async function legacyRespond(owner, from, action, extra = {}) {
    if (!isLocal(owner)) return { status: 400, data: { error: 'Владелец не на этом сервере' } };
    const tb = store.getTombstone(owner);
    const lg = legacyOf(owner); if (!lg && !tb) return { status: 404, data: { error: 'Наследство не настроено' } };
    const t = lg && lg.trustees.find((x) => x.userId === from);
    if (action === 'fix-died-on') { // наследник правит дату смерти в течение 30 дней
      if (!tb || tb.reason !== 'legacy' || tb.heir !== from) return { status: 403, data: { error: 'Только наследник' } };
      if (Date.now() - tb.at > LEGACY_FIX_MS) return { status: 409, data: { error: 'Прошло больше 30 дней — дату теперь меняет только администратор сервера' } };
      const bad = validDiedOn(extra.diedOn, owner, lg); if (bad) return { status: 400, data: { error: bad } };
      const { userId: _u, ...rest } = tb; store.putTombstone(owner, { ...rest, diedOn: extra.diedOn });
      if (lg) { lg.proc.diedOn = extra.diedOn; saveLegacy(owner, lg); }
      return { status: 200, data: { ok: true, diedOn: extra.diedOn } };
    }
    if (!t) return { status: 403, data: { error: 'Вы не доверенное лицо этого человека' } };
    const pr = lg.proc || (lg.proc = { stage: 'idle', warned: {} });
    if (action === 'accept' || action === 'decline') {
      t.status = action === 'accept' ? 'accepted' : 'declined'; t.answeredAt = Date.now(); saveLegacy(owner, lg);
      pushDuty(owner, lg, t, action === 'accept' ? 'accepted' : 'removed');
      legacyEvLocal(owner, { ev: action === 'accept' ? 'trustee-accepted' : 'trustee-declined', trustee: from });
      return { status: 200, data: { ok: true, status: t.status } };
    }
    if (t.status !== 'accepted') return { status: 409, data: { error: 'Сначала примите роль доверенного лица' } };
    if (action === 'alive') {
      if (pr.stage === 'idle' || pr.stage === 'done') return { status: 200, data: { ok: true, noop: true } };
      legacyCancel(owner, lg, 'alive:' + from); legacyEvLocal(owner, { ev: 'alive-by', trustee: from });
      return { status: 200, data: { ok: true, cancelled: true } };
    }
    if (action === 'unknown') { if (pr.stage !== 'asked') return { status: 409, data: { error: 'Сейчас вопроса нет' } }; (pr.answers = pr.answers || {})[from] = 'unknown'; saveLegacy(owner, lg); pushDuty(owner, lg, t, 'update'); return { status: 200, data: { ok: true } }; }
    if (action === 'confirm') {
      if (pr.stage !== 'asked') return { status: 409, data: { error: pr.stage === 'idle' ? 'Владелец на связи — подтверждать нечего' : 'Подтверждение уже получено' } };
      (pr.confirms = pr.confirms || {})[from] = Date.now(); (pr.answers = pr.answers || {})[from] = 'confirm';
      if (Object.keys(pr.confirms).length >= 2) {
        pr.stage = 'waiting'; pr.waitUntil = Date.now() + LEGACY_WAIT_MS; saveLegacy(owner, lg);
        legacyEvLocal(owner, { ev: 'waiting', waitUntil: pr.waitUntil });
        pushAllDuties(owner, lg, 'waiting', {}, (x) => x.status === 'accepted');
        if (lg.give && lg.give.admin && isAdminUser(owner)) for (const x of otherAdmins(owner)) if (isLocal(x)) legacyEvLocal(x, { ev: 'admin-veto-open', owner, adminHeir: lg.adminHeir || null, waitUntil: pr.waitUntil });
        legacyLog(owner, 'два подтверждения — 30 дней ожидания');
      } else { saveLegacy(owner, lg); pushAllDuties(owner, lg, 'update', {}, (x) => x.status === 'accepted'); }
      return { status: 200, data: { ok: true, stage: pr.stage, waitUntil: pr.waitUntil || null } };
    }
    if (action === 'execute') {
      if (t.role !== 'heir') return { status: 403, data: { error: 'Исполняет только наследник' } };
      if (pr.stage !== 'ready') return { status: 409, data: { error: pr.stage === 'waiting' ? 'Идут 30 дней ожидания — исполнить можно после ' + new Date(pr.waitUntil).toISOString().slice(0, 10) : 'Процедура не дошла до исполнения' } };
      const bad = validDiedOn(extra.diedOn, owner, lg); if (bad) return { status: 400, data: { error: bad } };
      try { return { status: 200, data: await legacyExecute(owner, lg, extra.diedOn) }; } catch (e) { return { status: 500, data: { error: e.message } }; }
    }
    if (action === 'sealed') { // наследник забирает запечатанное письмо (шифр на его ключ — сервер не читает)
      if (t.role !== 'heir') return { status: 403, data: { error: 'Только наследник' } };
      const done = (pr.stage === 'done') || (tb && tb.reason === 'legacy');
      if (!done) return { status: 409, data: { error: 'Письмо откроется после исполнения' } };
      const acc = store.getAccount(owner) || {};
      return { status: 200, data: { sealed: lg.sealed || null, driveManifest: lg.give && lg.give.archive ? (acc.driveManifest || null) : null } };
    }
    return { status: 400, data: { error: 'Неизвестное действие' } };
  }
  // Для удалённого (reason legacy, mode delete) аккаунта письмо живёт в служебной записи.
  function legacySealedFromTomb(owner, from) {
    const tb = store.getTombstone(owner); if (!tb || tb.reason !== 'legacy' || tb.heir !== from || !tb.legacySealed) return null;
    return { sealed: tb.legacySealed.sealed || null, driveManifest: tb.legacySealed.driveManifest || null };
  }
  // Локальная комната — выполняем прямо; чужая — по федерации на её домашний сервер.
  // 00G: группа на общем ключе со скрытой историей — запоминаем голову журнала на момент вступления (только для таких групп).
  function gkMarkJoin(room, userId) { if (room && room.gk && room.historyVisible === false && userId) { room.gkJoin ||= {}; room.gkJoin[userId] = store.seq || 0; } }
  async function clientRoomOp(op, me, params) {
    if (isRoomLocal(params.roomId)) return roomOp(op, me, params);
    return federateRoomOp(params.roomId, { op, me, ...params });
  }
  async function deliver(envelope) {
    if (isLocal(envelope.to)) { const g = recipientGone(envelope.to); if (g) return { delivered: false, gone: g, ...goneBody(envelope.to, g) }; deliverLocal(envelope); return { delivered: true }; }
    const r = await federateSend(envelope);
    return { delivered: r.ok, queued: !!r.queued, ...(r.gone ? { gone: r.gone, deletedAt: r.deletedAt, diedOn: r.diedOn } : {}), ...(r.stale ? { stale: true, since: r.since } : {}) };
  }
  // Периодический дренаж очереди федерации + отбрасывание протухших (по federationRetention).
  function fedRetentionMs() { const s = retentionSeconds(cfg.federationRetention); return isFinite(s) ? s * 1000 : Infinity; }
  async function drainOutbox() {
    for (const item of store.outboxAll().slice()) {
      let ok = false;
      try {
        if (item.kind === 'media') { const r = await pushMediaChunked(item.domain, item.mediaId); ok = r.ok || r.gone; }
        else {
          // Подпись свежая на каждую попытку (у старой истекло окно); для «переспроси меня» — обновляем хэш.
          const sb = signFed(item.domain, item.path, item.body); if (sb._vid) store.fedPendingPut(sb._vid, item.path, fedHash(sb));
          const base = await resolveBaseUrl(item.domain); const res = await fetch(`${base}${item.path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-prizrak-origin': domain }, body: JSON.stringify(sb) }); ok = res.ok;
          // 2.1.66: сервер ожил и ответил «такого нет / удалён / памятный» — снимаем из очереди, отправителю — ⚠.
          if (!ok && (res.status === 404 || res.status === 410)) { let d = null; try { d = await res.json(); } catch {} if (d && GONE_CODES.has(d.code)) { ok = true; if (item.path === '/_prizrak/federation/v1/send') dlvNotify(item.body, 'gone', d.code); } }
        }
      } catch {}
      if (ok) store.removeOutbox(item.id);
      else {
        item.attempts = (item.attempts || 1) + 1;
        // 2.1.66: сутки не можем достучаться — отправителю «сервер получателя не отвечает» (один раз на запись).
        if (item.path === '/_prizrak/federation/v1/send' && !item.staleSent && Date.now() - (item.at || 0) > FED_STALE_MS) { item.staleSent = true; dlvNotify(item.body, 'stale'); }
      }
    }
    store.saveOutbox();
    const ms = fedRetentionMs();
    if (isFinite(ms)) { const dropped = store.pruneOutbox(Date.now() - ms, (x) => { if (x.path === '/_prizrak/federation/v1/send') dlvNotify(x.body, 'expired'); }); if (dropped) console.log(`[federation ${domain}] отброшено недоставленных (сервер получателя не появился за ${cfg.federationRetention}): ${dropped}`); }
  }
  // PUSH медиа на сервер получателя (потоком, без буфера в памяти). Так файл лежит
  // на сервере получателя ДО того, как он откроет чат → скачивание мгновенное/локальное.
  // Прогресс переносов (для прогресс-баров с процентами на обеих сторонах).
  const pushProgress = new Map(); // mediaId → { sent, total, done, ok } (у отправителя)
  const recvProgress = new Map(); // mediaId → { received, total }         (у получателя)
  const PUSH_CHUNK = 1024 * 1024; // 1 МБ
  // Чанковый перенос блоба на сервер получателя, с колбэком прогресса. Тело каждого
  // чанка — обычный буфер (без стрим+duplex, что ломалось на части версий Node).
  async function pushMediaChunked(targetDomain, mediaId, onProgress) {
    try { await hotMedia(mediaId); } catch (e) { return { ok: false, error: e.message }; }
    const meta = storage.metaOf(mediaId); const rs = storage.readStream(mediaId);
    if (!meta || !rs) return { ok: true, gone: true };
    const total = meta.bytes; let sent = 0;
    try {
      const base = await resolveBaseUrl(targetDomain);
      const hdr = (pq) => ({ 'x-prizrak-origin': domain, 'x-prizrak-fed': signFedHeader(targetDomain, pq) });
      const pInit = `/_prizrak/federation/v1/media-recv-init?id=${encodeURIComponent(mediaId)}&total=${total}`;
      let r = await fetch(`${base}${pInit}`, { method: 'POST', headers: hdr(pInit) });
      if (!r.ok) throw new Error('init ' + r.status);
      const pChunk = `/_prizrak/federation/v1/media-recv-chunk?id=${encodeURIComponent(mediaId)}`;
      for await (const chunk of rs) {
        r = await fetch(`${base}${pChunk}`, { method: 'POST', headers: { ...hdr(pChunk), 'content-type': 'application/octet-stream', 'x-total': String(total) }, body: chunk });
        if (!r.ok) throw new Error('chunk ' + r.status);
        sent += chunk.length; if (onProgress) onProgress(sent, total);
      }
      const pFin = `/_prizrak/federation/v1/media-recv-fin?id=${encodeURIComponent(mediaId)}&nonce=${encodeURIComponent(meta.nonce || '')}${meta.rdd ? `&rdd=${groupDaysFor(meta)}${meta.room ? '&room=' + encodeURIComponent(meta.room) : ''}` : ''}`;
      r = await fetch(`${base}${pFin}`, { method: 'POST', headers: hdr(pFin) });
      return { ok: r.ok };
    } catch (e) { try { rs.destroy(); } catch {} return { ok: false, error: e.message }; }
  }
  // Запустить перенос в ФОНЕ с учётом прогресса (у отправителя).
  function startPush(targetDomain, mediaId) {
    if (isOurDomain(targetDomain)) return;
    const cur = pushProgress.get(mediaId); if (cur && !cur.done) return; // уже идёт
    const total = storage.metaOf(mediaId)?.bytes || 0;
    pushProgress.set(mediaId, { sent: 0, total, done: false });
    pushMediaChunked(targetDomain, mediaId, (sent, tot) => pushProgress.set(mediaId, { sent, total: tot, done: false }))
      .then((res) => {
        pushProgress.set(mediaId, { sent: total, total, done: true, ok: !!res.ok });
        if (!res.ok && !res.gone) store.enqueueOutbox({ id: newToken().slice(0, 16), kind: 'media', mediaId, domain: targetDomain, at: Date.now(), attempts: 1 });
        const t = setTimeout(() => pushProgress.delete(mediaId), 60000); if (t.unref) t.unref(); // чистим статус через минуту
      });
  }
  // Фоновая подкачка блоба (без длинных висящих запросов): media/head запускает
  // её и сразу отвечает, а клиент опрашивает present, пока не появится.
  const pendingPulls = new Set();
  function ensureFederatedMediaAsync(id, origin) {
    if (storage.has(id) || !origin || origin === domain || pendingPulls.has(id)) return;
    pendingPulls.add(id);
    pullFederatedMedia(id, origin).catch(() => {}).finally(() => pendingPulls.delete(id));
  }
  // Подтянуть медиа-блоб с сервера-владельца (origin) и закэшировать у себя.
  async function pullFederatedMedia(id, origin) {
    try {
      const base = await resolveBaseUrl(origin);
      const r = await fetch(`${base}/_prizrak/federation/v1/media?id=${encodeURIComponent(id)}`);
      if (!r.ok) return null;
      const buf = Buffer.from(await r.arrayBuffer());
      const nonce = r.headers.get('x-nonce') || '';
      try { const xdm = String(r.headers.get('x-dm') || '').split(' ').filter(Boolean); storage.putRaw(id, buf, { nonce, mime: '', rdd: r.headers.get('x-drive-days') || 0, room: r.headers.get('x-room') || null, ...(xdm.length === 2 ? { dm: xdm } : {}) }); } catch {} // кэш локально (+ метка группы: и у нас уедет на Drive в срок)
      return { buffer: buf, nonce };
    } catch { return null; }
  }

  // ── Квитанции доставки/прочтения (received/read) ──────────────────────────
  function deliverReceipt(r) { // r.to — исходный отправитель (локальный)
    const at = Number(r.at) || Date.now();
    const dev = typeof r.dev === 'string' && r.dev.length <= 64 ? r.dev : undefined;
    const qid = store.pushReceipt(r.to, { from: r.from, msgIds: r.msgIds, status: r.status, at, ...(dev ? { dev } : {}) });
    notifyEvent(r.to, { type: 'receipt', from: r.from, msgIds: r.msgIds, status: r.status, at, qid, ...(dev ? { dev } : {}) });
  }
  async function routeReceipt(r) {
    if (isLocal(r.to)) { deliverReceipt(r); return; }
    await federationPost(domainOf(r.to), '/_prizrak/federation/v1/receipt', r); // очередь при недоступности
  }

  // ── Приглашения в комнаты/каналы (durable + федеративные) ──────────────────
  // Раньше invite только добавлял участника на сервере, но НЕ уведомлял его —
  // и комната не появлялась в приложении приглашённого. Теперь шлём событие
  // 'invited' с публичным видом комнаты; офлайн — в очередь, чужой сервер — по федерации.
  function deliverInvite(userId, room) { // userId — локальный
    const qid = store.pushInvite(userId, room);
    notifyEvent(userId, { type: 'invited', room, qid });
  }
  async function routeInvite(userId, room) {
    if (isLocal(userId)) { deliverInvite(userId, room); return; }
    await federationPost(domainOf(userId), '/_prizrak/federation/v1/invite', { userId, room }); // очередь при недоступности
  }
  // Выполнить удаление сообщения (с проверкой прав) на ЭТОМ сервере + разослать tombstone.
  // requester — тот, кто инициировал (может быть с чужого сервера при форварде).
  function performDelete(msgId, requester) {
    const entry = store.findMessage(msgId); if (!entry) return { ok: true, gone: true };
    const author = entry.envelope.from;
    if (entry.roomId) { const room = store.getRoom(entry.roomId); if (!(requester === author || (room && canModerate(room, requester)))) return { ok: false, code: 403 }; }
    else { const recips = [entry.envelope.to, entry.envelope.from].filter(Boolean); if (!(requester === author || recips.includes(requester))) return { ok: false, code: 403 }; }
    const affected = store.deleteMessage(msgId);
    if (entry.roomId) { try { const rm = store.getRoom(entry.roomId); if (rm && isRoomLocal(rm.id) && unpinGone(rm, [msgId])) { store.saveRoom(rm); broadcastRoomSettings(rm); } } catch {} } // 2.1.100
    const notifySet = new Set([...affected, author]);
    if (!entry.roomId) { if (entry.envelope.to) notifySet.add(entry.envelope.to); if (entry.envelope.from) notifySet.add(entry.envelope.from); }
    for (const u of notifySet) routeDeletion(u, msgId, entry.roomId || null); // локально ИЛИ по федерации
    return { ok: true, affected: notifySet.size };
  }
  // Удаление «у всех»: тумбстон должен дойти и до участников на ДРУГИХ серверах.
  function deliverDeletion(u, msgId, roomId) { const qid = store.pushDeletion(u, { msgId, roomId: roomId || null }); notifyEvent(u, { type: 'delete', msgId, roomId: roomId || null, qid }); }
  async function routeDeletion(u, msgId, roomId) {
    if (isLocal(u)) { deliverDeletion(u, msgId, roomId); return; }
    await federationPost(domainOf(u), '/_prizrak/federation/v1/delete', { to: u, msgId, roomId: roomId || null }, { verify: true });
  }

  // ── Редактирование сообщений «у всех» (ЛС/группы) — сестра удаления ──────────
  // Правка = новый E2E-конверт с ТЕМ ЖЕ msgId (по копии на устройство). Сервер тела не читает:
  // обновляет запись истории по msgId, живым шлёт событие 'edit', офлайн — durable-очередь.
  function notifyEdit(userId, envelope, seq, qid = null) {
    const set = live.get(userId);
    if (set) for (const ws of set) { if (envelope.toDevice != null && ws._deviceId !== envelope.toDevice) continue; try { ws.send(JSON.stringify({ type: 'edit', msgId: envelope.msgId, roomId: envelope.roomId || null, envelope, seq, qid: qid ?? null })); } catch {} }
  }
  function editLocal(envelope) {
    // Право на правку + окно 48ч проверяем по исходному сообщению у получателя (бэкстоп к клиенту).
    const meta = store.messageMeta(envelope.msgId);
    if (meta) {
      if (meta.from && envelope.from && meta.from !== envelope.from) return false;         // правит не автор
      if (meta.at && (Date.now() - meta.at) > EDIT_WINDOW_MS && envelope.to !== envelope.from) return false; // окно истекло (2.1.86: «Избранное» — без окна)
    }
    const entry = store.editMessage(envelope.to, { roomId: envelope.roomId || null, envelope });
    const qid = store.pushEdit(envelope.to, { msgId: envelope.msgId, roomId: envelope.roomId || null, envelope, seq: entry.seq });
    notifyEdit(envelope.to, envelope, entry.seq, qid);
    return true;
  }
  async function deliverEdit(envelope) {
    if (isLocal(envelope.to)) { editLocal(envelope); return { ok: true }; }
    return federationPost(domainOf(envelope.to), '/_prizrak/federation/v1/edit', envelope);
  }

  const MAX_AVATAR = 700000; // ~512КБ в base64
  function publicProfile(userId) {
    { let t = null; try { t = store.getTombstone(userId); } catch {} // 2.1.67: удалённый — без имени/аватара; памятный — как был + R.I.P
      if (t && t.state !== 'memorial') return { userId, deleted: true, deletedAt: t.at || null, displayName: '', bio: '', birthday: '', personalChannel: '', avatar: null };
      if (t && t.state === 'memorial') { const p0 = store.getProfile(userId) || {}; return { userId, memorial: true, diedOn: t.diedOn || null, displayName: p0.displayName || userId.split(':')[0], bio: p0.bio || '', birthday: p0.birthday || '', personalChannel: '', avatar: p0.avatar || null }; } }
    const p = store.getProfile(userId) || {};
    const out = { userId, displayName: p.displayName || userId.split(':')[0], bio: p.bio || '', birthday: p.birthday || '', personalChannel: p.personalChannel || '', avatar: p.avatar || null };
    if (p.showPhone && p.phone) out.phone = p.phone; // телефон только если явно открыт
    return out;
  }

  // ── 2.1.68: «Войти через Призрак» (OAuth/OIDC). provider — только с cfg.oauthProvider (prizrak.im); домашние маршруты — у всех.
  const loginEv = (u, ev) => { let qid = null; try { qid = store.pushLoginEv(u, ev); } catch {} notifyEvent(u, { ...ev, qid }); };
  const oauth = createOAuth({ cfg, domain, store, keyFile: join(dirname(cfg.storePath || './data/store.json'), 'oauth-keys.json'), signFed, fedFromOk, resolveBaseUrl, isLocal, domainOf, recipientGone, profileOf: (u) => store.getProfile(u), privacyOf: (u) => store.getPrivacy(u), notifyLogin: loginEv, isAdminUser, log: (m) => console.log(`[homeserver ${domain}] oauth: ${m}`) });
  const handler = async (req, res) => {
    const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    let body = async () => { const ch = []; let n = 0; for await (const c of req) { n += c.length; if (n > 25 * 1024 * 1024) throw new Error('Слишком большой запрос'); ch.push(c); } return ch.length ? JSON.parse(Buffer.concat(ch).toString()) : {}; };
    const rawBody = async (limit = 16 * 1024 * 1024) => { const ch = []; let n = 0; for await (const c of req) { n += c.length; if (n > limit) throw new Error('Слишком большой фрагмент'); ch.push(c); } return Buffer.concat(ch); };
    const auth = () => { const h = req.headers['authorization'] || ''; const t = h.startsWith('Bearer ') ? h.slice(7) : null; const r = t && store.getToken(t); return r ? r.userId : null; };
    const url = new URL(req.url, `http://${domain}`); const P = url.pathname;
    const reqDomain = (() => { const h = String((req.headers && req.headers.host) || '').split(':')[0].toLowerCase(); return isOurDomain(h) ? h : domain; })(); // мультидомен: какой наш домен спросили (по Host)
    // К1: федеративные POST — только с подписью сервера-отправителя (или старым способом, где он ещё разрешён).
    if (req.method === 'POST' && P.startsWith('/_prizrak/federation/v1/')) {
      const g = await fedGate(req, P, url, body);
      if (!g.ok) return json(g.code || 403, { error: g.error });
      req._fedOrigin = g.origin || null;
      if (g.body !== undefined) { const b0 = g.body; body = async () => b0; }
    }
    const sinceParam = () => Number(url.searchParams.get('since') || 0);

    try {
      if (P === '/.well-known/prizrak/server') return json(200, { 'm.server': reqDomain, base_url: cfg.resolver[reqDomain] || `https://${reqDomain}`, keys: publicKeys(serverIdentity), domains, deaddrop: ddNodes.length > 0 });
      // 2.1.92: саморегистрация внешней UDP-ноды звонков (пакет prizrak-udp-relay). Токен — adminCfg.udp.nodeToken.
      if (req.method === 'POST' && P === '/_prizrak/udp/announce') {
        const b = await body().catch(() => ({})); const tok = String((b && b.token) || '');
        const want = String((adminCfg.udp && adminCfg.udp.nodeToken) || '');
        const okTok = want && tok.length === want.length && (() => { try { return timingSafeEqual(Buffer.from(tok), Buffer.from(want)); } catch { return false; } })();
        if (!okTok) return json(401, { error: 'bad token' });
        const ip = clientIp(req);
        const host = (String((b && b.host) || '').trim().slice(0, 120).replace(/[^A-Za-z0-9.\-:]/g, '')) || ip;
        if (!host) return json(400, { error: 'no host' });
        const rzPort = Math.min(65535, Math.max(1, Number(b && b.rzPort) || 8811));
        const relayPort = Math.min(65535, Math.max(1, Number(b && b.relayPort) || 8812));
        const country = String((b && b.country) || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 2);
        const id = udpNodeId(host, rzPort, relayPort), now = Date.now(), ex = udpNodes.get(id);
        udpNodes.set(id, { host, rzPort, relayPort, country, version: String((b && b.version) || '').slice(0, 20), ip, firstSeen: ex ? ex.firstSeen : now, lastSeen: now });
        return json(200, { ok: true, ttlSec: Math.floor(UDP_NODE_TTL / 1000) });
      }
      { const oh = await oauth.handle({ req, res, P, url, json, body, rawBody, auth, ip: clientIp(req) }); if (oh) return; } // 2.1.68: OAuth/OIDC
      if (P === '/health') return json(200, { ok: true, domain, version: VERSION, autoupdate: !!cfg.autoupdate, update: autoUpd ? { lastCheck: autoUpd.state.lastCheck || 0, lastResult: autoUpd.state.lastResult || null } : null });
      if (P === '/_prizrak/client/v1/config') return json(200, { domain: reqDomain, domains, version: VERSION, authV2: true, registrationEnabled: cfg.registrationEnabled, requiresInvite: !!cfg.registrationInviteCode, relayUrl: cfg.relayUrl, relayUrls: cfg.relayUrls || null, clusterNodes: (() => { try { return cluster.clientNodes(); } catch { return []; } })(), udp: await udpClientCfg(), historyRetention: cfg.historyRetention, driveNodes: (() => {
        // Децентрализованный вход к флоту: (1) прямые TLS-входы на узлы (если оператор их выставил) —
        // клиент минует любой homeserver; (2) homeserver-прокси ЭТОГО и всех известных из resolver
        // серверов — резерв, если прямых входов нет/недоступны. Клиент перебирает список с failover,
        // поэтому падение/блок одного домена не роняет драйв.
        const edges = String(cfg.driveEdges || '').split(',').map((u) => u.trim().replace(/\/+$/, '')).filter(Boolean);
        const proxies = new Set([cfg.resolver[domain] || ('https://' + domain)]);
        for (const k of Object.keys(cfg.resolver || {})) { const v = cfg.resolver[k]; if (v) proxies.add(v); }
        const proxyUrls = [...proxies].map((u) => String(u).replace(/\/+$/, '') + '/_prizrak/client/v1');
        return [...new Set([...edges, ...proxyUrls])];
      })(), driveFreeQuotaGb: _econ.freeQuotaGb, drivePricePerGbMonth: _econ.pricePerGbMonth, driveGraceDays: _econ.graceDays });

      // Регистрация / логин
      if (req.method === 'POST' && P === '/_prizrak/client/v1/register') {
        if (!cfg.registrationEnabled) return json(403, { error: 'Регистрация на этом сервере отключена администратором' });
        const { userId, password, authKey, inviteCode, publicBundle, keyBackup } = await body();
        { const _p = parseUserId(userId); if (!isOurDomain(_p.domain)) return json(403, { error: 'Домен ' + _p.domain + ' не обслуживается этим сервером' }); }
        if (cfg.registrationInviteCode && inviteCode !== cfg.registrationInviteCode) return json(403, { error: 'Требуется корректный инвайт-код' });
        if (store.hasAccount(userId)) return json(409, { error: 'Имя уже занято' });
        if (store.getTombstone(userId)) return json(409, { error: 'Это имя занять нельзя: такой аккаунт был удалён', code: 'name-retired' }); // 2.1.67: ник удалённого — навсегда
        const isAdmin = adminSet.has(userId);
        const v2reg = isKey64(authKey);
        store.createAccount(userId, { ...await hashPassword(v2reg ? authKey : password), isAdmin: !!isAdmin, authV: v2reg ? 2 : 1 });
        if (cfg.welcomeGhosts > 0) store.credit(userId, cfg.welcomeGhosts, { kind: 'welcome' });
        if (publicBundle) store.putUser(userId, publicBundle);
        if (keyBackup) store.putKeyBackup(userId, keyBackup); // зашифрованная резервная копия личности
        const token = newToken(); store.putToken(token, userId);
        return json(200, { ok: true, userId, token, isAdmin: !!isAdmin, authV: v2reg ? 2 : 1 });
      }
      // ── Конфиденциальность: чёрный список + политики «Группы и каналы» / «Звонки» ──
      // {blocked:[id…], groups:'all'|'contacts'|'none', groupsAllow:[id…], calls:…, callsAllow:[…]}
      if (req.method === 'GET' && P === '/_prizrak/client/v1/privacy') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        return json(200, { privacy: store.getPrivacy(me) || { blocked: [], groups: 'all', groupsAllow: [], calls: 'all', callsAllow: [] } });
      }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/privacy') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const { privacy } = await body();
        const mode = (v) => (['all', 'contacts', 'none'].includes(v) ? v : 'all');
        const ids = (v) => (Array.isArray(v) ? [...new Set(v.map((s) => String(s).trim()).filter((s) => /^[^:\s]+:[^:\s]+$/.test(s)))].slice(0, 500) : []);
        const clean = {
          blocked: ids(privacy?.blocked), groups: mode(privacy?.groups), groupsAllow: ids(privacy?.groupsAllow),
          calls: mode(privacy?.calls), callsAllow: ids(privacy?.callsAllow),
          lastSeen: privacy?.lastSeen === 'nobody' ? 'nobody' : 'all', // «в сети / был(а)» — показывать всем или никому
          showDevices: privacy?.showDevices === true, // 2.1.62: разрешить отправителю видеть МОИ устройства в «доставлено на» (по умолчанию нет)
          // 2.1.65 (Fox 25.09): запрет приёма медиа в ЛИЧНЫХ сообщениях по типам + исключения (кому можно всегда).
          mediaDeny: MEDIA_KINDS.reduce((o, k) => { o[k] = !!(privacy?.mediaDeny && privacy.mediaDeny[k] === true); return o; }, {}),
          mediaAllow: ids(privacy?.mediaAllow),
          oauthLogin: privacy?.oauthLogin !== false, // 2.1.68: «Разрешить вход на сайты через Призрак» (по умолчанию да)
          vpnPassword: privacy?.vpnPassword === true, // 2.1.88 (Fox 05.10): «Вход в Prizrak VPN по логину и паролю» (по умолчанию НЕТ — только QR из приложения)
        };
        store.putPrivacy(me, clean);
        return json(200, { ok: true, privacy: clean });
      }
      // UnifiedPush: устройство регистрирует свой wake-endpoint (без Google/FCM). Контент в push НЕ уходит —
      // только сигнал «wake», по которому спящий клиент сам идёт за историей. endpoint даёт сам UnifiedPush-дистрибьютор.
      // Центральный приёмник пустого пинга: ноды БЕЗ своего ключа Firebase шлют сюда {method, token},
      // а нода-с-ключом (наш кластер) отправляет FCM. Контента нет — только wake. Общий rate-limit (_pushLast).
      // Так владельцам чужих нод не нужны никакие ключи/настройки — всё на автомате.
      if (req.method === 'POST' && P === '/_prizrak/federation/v1/push-wake') {
        if (!fcm || !fcm.ready) return json(503, { error: 'на этой ноде нет ключа пушей' });
        const b = await body();
        const _m = b && b.method; const _t = b && typeof b.token === 'string' ? b.token.trim().slice(0, 512) : '';
        if (_m !== 'fcm' || !_t) return json(400, { error: 'нужен method=fcm и token' });
        const nowW = Date.now();
        if (nowW - (_pushLast.get(_t) || 0) < 4000) return json(200, { ok: true, throttled: true });
        _pushLast.set(_t, nowW);
        fcm.wake(_t).catch(() => {});
        return json(200, { ok: true });
      }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/push/register') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const b = await body();
        const deviceId = String(b?.deviceId || '').trim().slice(0, 128);
        if (!deviceId) return json(400, { error: 'Нужен deviceId' });
        const method = ['ntfy', 'fcm', 'apns'].includes(b?.method) ? b.method : 'ntfy';
        const endpoint = typeof b?.endpoint === 'string' ? b.endpoint.trim() : '';
        const token = typeof b?.token === 'string' ? b.token.trim().slice(0, 512) : '';
        const gateway = typeof b?.gateway === 'string' ? b.gateway.trim().slice(0, 2048) : '';
        const k = pushKey(me, deviceId);
        if (!endpoint && !token) { // пусто (ни endpoint, ни token) = отписка (дистрибьютор/пуш отключён)
          if (pushEndpoints.delete(k)) savePushEndpoints();
          return json(200, { ok: true, registered: false });
        }
        if (method === 'ntfy') {
          let u; try { u = new URL(endpoint); } catch { return json(400, { error: 'Некорректный endpoint' }); }
          if (u.protocol !== 'https:') return json(400, { error: 'endpoint должен быть https' });
          if (endpoint.length > 2048) return json(400, { error: 'endpoint слишком длинный' });
          pushEndpoints.set(k, { method, endpoint, ts: Date.now() });
        } else {
          if (!token) return json(400, { error: 'Нужен token для ' + method });
          if (gateway) { let g; try { g = new URL(gateway); } catch { return json(400, { error: 'Некорректный gateway' }); } if (g.protocol !== 'https:') return json(400, { error: 'gateway должен быть https' }); }
          pushEndpoints.set(k, { method, token, gateway: gateway || '', ts: Date.now() });
        }
        savePushEndpoints();
        return json(200, { ok: true, registered: true, method });
      }
      // B3: включить/обновить восстановление по фразе (копия личности + аутентификатор фразы).
      if (req.method === 'POST' && P === '/_prizrak/client/v1/seed-backup') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const { seedBackup, seedAuth, password } = await body();
        if (!seedBackup || !seedAuth) return json(400, { error: 'Нужны seedBackup и seedAuth' });
        // В6: одного токена мало, чтобы поставить свою фразу и через неё сбросить пароль (захват аккаунта).
        // С паролем — всегда можно. Без пароля (старые приложения) — только первый раз и с входа старше суток.
        if (typeof password === 'string' && password) {
          if (authLocked('u:' + me)) return json(429, { error: 'Слишком много попыток. Подождите 15 минут' });
          if (!await verifyPassword(password, store.getAccount(me))) { authFail('u:' + me); return json(401, { error: 'Неверный пароль' }); }
        } else {
          const h = req.headers['authorization'] || ''; const tk = store.getToken(h.startsWith('Bearer ') ? h.slice(7) : '');
          if (store.getSeedCred(me)) return json(403, { error: 'Фраза уже включена. Чтобы заменить её, подтвердите паролем (обновите приложение)', code: 'password-required' });
          if (!tk || Date.now() - tk.createdAt < 24 * 3600e3) return json(403, { error: 'Включить фразу можно с устройства, вошедшего больше суток назад, или подтвердив паролем', code: 'password-required' });
        }
        store.putSeedBackup(me, seedBackup);
        store.setSeedCred(me, await hashPassword(seedAuth)); // солёный хэш аутентификатора фразы
        return json(200, { ok: true });
      }
      // B3: восстановление по фразе — сброс пароля и выдача копии личности.
      if (req.method === 'POST' && P === '/_prizrak/client/v1/recover-seed') {
        const { userId, seedAuth, newPassword, newAuthKey } = await body();
        { const _p = parseUserId(userId); if (!isOurDomain(_p.domain)) return json(403, { error: 'Домен не обслуживается этим сервером' }); }
        if (!isKey64(newAuthKey) && (typeof newPassword !== 'string' || newPassword.length < 8)) return json(400, { error: 'Новый пароль должен быть не короче 8 символов' });
        if (authLocked('s:' + userId)) return json(429, { error: 'Слишком много попыток. Подождите 15 минут' });
        const acc = store.getAccount(userId);
        const cred = store.getSeedCred(userId);
        if (store.getTombstone(userId)) return json(410, { error: 'Этот аккаунт удалён или памятный — восстановить нельзя', code: 'user-deleted' }); // 2.1.68
        if (!acc || !cred || typeof seedAuth !== 'string' || !await verifyPassword(seedAuth, cred)) { authFail('s:' + userId); return json(401, { error: 'Неверная фраза восстановления' }); }
        const blob = store.getSeedBackup(userId);
        if (!blob) return json(404, { error: 'Для этого аккаунта нет копии по фразе' });
        store.setPassword(userId, isKey64(newAuthKey) ? { ...await hashPassword(newAuthKey), authV: 2 } : { ...await hashPassword(newPassword), authV: 1 }); // сброс пароля
        store.revokeTokens(userId); // В6: все старые входы — недействительны
        const token = newToken(); store.putToken(token, userId);
        return json(200, { ok: true, userId, token, isAdmin: !!acc.isAdmin, seedBackup: blob, authV: isKey64(newAuthKey) ? 2 : 1 });
      }
      // ── 2.1.88 🛡 Prizrak VPN: вход по логину и паролю (только если пользователь разрешил это в Конфиденциальности).
      // Компьютер с Prizrak VPN шлёт userId + ключ входа (authKey; старые аккаунты — пароль) + свой ключ VPN (vpnPub).
      // Сервер НЕ отдаёт ни токен сессии, ни копию ключей: только одноразовый токен на 2 минуты, привязанный к vpnPub.
      // Банк сверяет его здесь же (federation/v1/vpn-login/verify) и разрешает этому ключу только VPN.
      if (req.method === 'POST' && P === '/_prizrak/client/v1/vpn-login') {
        const { userId, password, authKey, vpnPub, name } = await body();
        if (typeof userId !== 'string' || !/^[0-9a-f]{64}$/.test(String(vpnPub || '')) || (typeof password !== 'string' && !isKey64(authKey))) return json(400, { error: 'Нужны userId, пароль и ключ устройства' });
        const ipk = 'ip:' + clientIp(req);
        if (authLocked('u:' + userId) || authLocked(ipk)) return json(429, { error: 'Слишком много попыток. Подождите 15 минут' });
        const acc = store.getAccount(userId);
        const v2 = !!(acc && acc.authV === 2);
        if (acc && v2 && !isKey64(authKey)) return json(426, UPGRADE_REQUIRED);
        if (acc && !v2 && typeof password !== 'string') return json(409, { error: 'Нужен пароль (аккаунт ещё на старой защите)', code: 'auth-v1' }); // клиент повторит с паролем
        { const tb0 = store.getTombstone(userId); if (tb0) return json(410, { error: 'Этот аккаунт удалён', code: 'user-deleted' }); }
        if (!acc || !await verifyPassword(v2 ? authKey : password, acc)) { authFail('u:' + userId); authFail(ipk); return json(401, { error: 'Неверные логин или пароль' }); }
        const pv = store.getPrivacy(userId) || {};
        if (pv.vpnPassword !== true) return json(403, { error: 'Вход в Prizrak VPN по паролю выключен. Включите его в Призраке: Настройки → Конфиденциальность → «Вход в Prizrak VPN по паролю» — или войдите по QR-коду', code: 'vpn-password-off' });
        const token = randomBytes(24).toString('hex');
        vpnLoginTokens.set(token, { userId, vpnPub: String(vpnPub), exp: Date.now() + 120000 });
        for (const [k, v] of vpnLoginTokens) if (v.exp < Date.now()) vpnLoginTokens.delete(k);
        const nm = String(name || '').replace(/[\u0000-\u001f<>]/g, ' ').slice(0, 60) || 'Prizrak VPN';
        notifyEvent(userId, { type: 'account', event: 'vpn-device', name: nm, at: Date.now() }); // «если это не вы — отзовите»
        return json(200, { ok: true, userId, token });
      }
      if (req.method === 'GET' && P === '/_prizrak/federation/v1/vpn-login/verify') {
        const token = url.searchParams.get('token') || '', vpnPub = url.searchParams.get('vpnPub') || '';
        const t = vpnLoginTokens.get(token);
        if (!t || t.exp < Date.now() || t.vpnPub !== vpnPub) return json(404, { ok: false, error: 'нет такого входа' });
        vpnLoginTokens.delete(token); // одноразовый
        return json(200, { ok: true, userId: t.userId });
      }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/login') {
        const { userId, password, authKey, publicBundle, keyBackup } = await body();
        if (typeof userId !== 'string' || (typeof password !== 'string' && !isKey64(authKey))) return json(400, { error: 'Нужны userId и пароль' });
        const ipk = 'ip:' + clientIp(req);
        if (authLocked('u:' + userId) || authLocked(ipk)) return json(429, { error: 'Слишком много попыток. Подождите 15 минут' });
        const acc = store.getAccount(userId);
        const v2 = !!(acc && acc.authV === 2);
        if (acc && v2 && !isKey64(authKey)) return json(426, UPGRADE_REQUIRED);                  // старое приложение шлёт пароль
        if (acc && !v2 && typeof password !== 'string') return json(409, { error: 'Нужен вход паролем для перехода на новую защиту', code: 'auth-v1' });
        { const tb0 = store.getTombstone(userId); if (tb0) return json(410, tb0.state === 'memorial' ? { error: 'Это памятный аккаунт — войти в него нельзя', code: 'user-memorial' } : { error: 'Этот аккаунт удалён', code: 'user-deleted' }); } // 2.1.67/2.1.68
        if (!acc || !await verifyPassword(v2 ? authKey : password, acc)) { authFail('u:' + userId); authFail(ipk); return json(401, { error: 'Неверные логин или пароль' }); }
        const token = newToken(); store.putToken(token, userId);
        const existing = store.getKeyBackup(userId);
        const authV = v2 ? 2 : 1;
        if (existing) {
          // Есть резервная копия — вернём её клиенту, он восстановит исходную личность.
          return json(200, { ok: true, userId, token, isAdmin: !!acc.isAdmin, keyBackup: existing, authV, ...(acc.deletion ? { deleteAt: acc.deletion.at } : {}) });
        }
        // Легаси-аккаунт без бэкапа: принять присланные ключи как авторитетные
        // (re-key), чтобы опубликованный bundle совпадал с приватными ключами клиента.
        if (publicBundle) store.putUser(userId, publicBundle);
        if (keyBackup) store.putKeyBackup(userId, keyBackup);
        return json(200, { ok: true, userId, token, isAdmin: !!acc.isAdmin, keyBackup: null, authV, ...(acc.deletion ? { deleteAt: acc.deletion.at } : {}) });
      }
      // К9 (аудит 2026-09-19): публичный ключ кошелька 👻 пользователя, заверенный его домашним сервером.
      // Банк при первой привязке userId сверяется с ним — чужой ключ больше не займёт ваш userId.
      if (req.method === 'POST' && P === '/_prizrak/client/v1/ghost-key') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const b2 = await body(); const ghostPub = b2 && b2.ghostPub; if (!/^[0-9a-f]{64}$/.test(String(ghostPub || ''))) return json(400, { error: 'нужен ghostPub (32 байта hex)' }); const acc = store.getAccount(me); if (acc && acc.ghostPub && acc.ghostPub !== ghostPub) { const cred = acc.authV === 2 ? String(b2.authKey || '') : String(b2.password || ''); if (!cred || !await verifyPassword(cred, acc)) return json(409, { error: 'Ключ кошелька уже заверен; замена — только с паролем', code: 'ghost-key-set' }); } store._updateAccount(me, { ghostPub }); return json(200, { ok: true }); }
      if (req.method === 'GET' && P === '/_prizrak/federation/v1/ghost-key') { const u = url.searchParams.get('userId') || ''; const acc = isLocal(u) ? store.getAccount(u) : null; return acc && acc.ghostPub ? json(200, { userId: u, ghostPub: acc.ghostPub }) : json(404, { error: 'нет ключа' }); }
      if (req.method === 'GET' && P === '/_prizrak/client/v1/auth-status') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const acc = store.getAccount(me); return json(200, { authV: acc && acc.authV === 2 ? 2 : 1 }); }
      // К3: перевод аккаунта v1 → v2 сразу после входа паролем (последний раз, когда пароль уходит на сервер).
      // Уже выданные токены старых устройств продолжают работать; новый вход старой версией — «обновите приложение».
      if (req.method === 'POST' && P === '/_prizrak/client/v1/auth-upgrade') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const { password, authKey, keyBackup } = await body();
        const acc = store.getAccount(me);
        if (!acc) return json(404, { error: 'Нет аккаунта' });
        if (acc.authV === 2) return json(200, { ok: true, authV: 2, already: true });
        if (!isKey64(authKey) || typeof keyBackup !== 'string' || !keyBackup) return json(400, { error: 'Нужны authKey и keyBackup' });
        if (authLocked('u:' + me)) return json(429, { error: 'Слишком много попыток. Подождите 15 минут' });
        if (typeof password !== 'string' || !await verifyPassword(password, acc)) { authFail('u:' + me); return json(401, { error: 'Неверный пароль' }); }
        store.setPassword(me, { ...await hashPassword(authKey), authV: 2 });
        store.putKeyBackup(me, keyBackup);
        return json(200, { ok: true, authV: 2 });
      }
      // К3: заменить копию ключей (после восстановления по фразе и т.п.) — с подтверждением ключом входа.
      if (req.method === 'POST' && P === '/_prizrak/client/v1/key-backup') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const { authKey, password, keyBackup } = await body();
        const acc = store.getAccount(me);
        if (!acc || typeof keyBackup !== 'string' || !keyBackup) return json(400, { error: 'Нужен keyBackup' });
        if (authLocked('u:' + me)) return json(429, { error: 'Слишком много попыток. Подождите 15 минут' });
        if (!await verifyPassword(acc.authV === 2 ? String(authKey || '') : String(password || ''), acc)) { authFail('u:' + me); return json(401, { error: 'Неверный пароль' }); }
        store.putKeyBackup(me, keyBackup);
        return json(200, { ok: true });
      }

      // Смена пароля. Доступна только с устройства, которое подключено к аккаунту ≥ 24 ч
      // (свежедобавленное устройство — возможный злоумышленник; пусть сначала «поживёт»).
      // Клиент присылает keyBackup, перешифрованный НОВЫМ паролем (личность хранится под паролем).
      // ── 2.1.68: цифровое наследство ──
      if (req.method === 'GET' && P === '/_prizrak/client/v1/legacy') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const lg = legacyOf(me); const last = legacyLastActive(me, lg);
        if (!lg) return json(200, { legacy: null, monthMs: LEGACY_MONTH_MS, isAdmin: isAdminUser(me) });
        const { sealed, ...pub } = lg;
        return json(200, { legacy: { ...pub, sealed: sealed ? { at: sealed.at, forUser: sealed.forUser, bytes: String(sealed.blob || '').length } : null, armed: legacyArmed(lg) }, lastActive: last, thresholdAt: last + (lg.silenceMonths || 3) * LEGACY_MONTH_MS, monthMs: LEGACY_MONTH_MS, isAdmin: isAdminUser(me) });
      }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/legacy') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const b = await body(); const old = legacyOf(me);
        if (b.off) { if (old) { pushAllDuties(me, old, 'removed'); saveLegacy(me, null); legacyLog(me, 'наследство выключено'); } return json(200, { ok: true, legacy: null }); }
        const list = (Array.isArray(b.trustees) ? b.trustees : []).filter((x) => x && typeof x.userId === 'string' && uidRe.test(x.userId.trim())).map((x) => ({ userId: x.userId.trim(), role: x.role === 'heir' ? 'heir' : 'witness' }));
        const ids = [...new Set(list.map((x) => x.userId))];
        if (ids.length !== list.length) return json(400, { error: 'Одно и то же лицо указано дважды' });
        if (ids.includes(me)) return json(400, { error: 'Себя назначить нельзя' });
        if (list.length < 2 || list.length > 3) return json(400, { error: 'Нужно 2 или 3 доверенных лица' });
        if (list.filter((x) => x.role === 'heir').length !== 1) return json(400, { error: 'Отметьте ровно одного наследника' });
        for (const x of list) { const g = isLocal(x.userId) ? recipientGone(x.userId) : null; if (g) return json(400, { error: `${x.userId}: ${GONE_TEXT[g]}` }); }
        const months = [3, 6, 12].includes(Number(b.silenceMonths)) ? Number(b.silenceMonths) : 3;
        const give = { rooms: b.give ? b.give.rooms !== false : true, wallet: !!(b.give && b.give.wallet), admin: !!(b.give && b.give.admin) && isAdminUser(me), archive: !!(b.give && b.give.archive) };
        let adminHeir = null;
        if (give.admin) { adminHeir = typeof b.adminHeir === 'string' && b.adminHeir.trim() ? b.adminHeir.trim() : (list.find((x) => x.role === 'heir' && isLocal(x.userId)) || {}).userId || null; if (!adminHeir || !isLocal(adminHeir) || !store.hasAccount(adminHeir) || adminHeir === me) return json(400, { error: 'Наследником админства может быть только пользователь этого сервера' }); }
        const prev = new Map((old ? old.trustees : []).map((t) => [t.userId, t]));
        const trustees = list.map((x) => { const p = prev.get(x.userId); return { userId: x.userId, role: x.role, status: p ? p.status : 'pending', invitedAt: p ? p.invitedAt : Date.now(), answeredAt: p ? p.answeredAt || null : null }; });
        const lg = { trustees, silenceMonths: months, mode: b.mode === 'delete' ? 'delete' : 'memorial', give, adminHeir, remoteRooms: (Array.isArray(b.remoteRooms) ? b.remoteRooms : []).filter((x) => typeof x === 'string' && x[0] === '!').slice(0, 500), awayUntil: old ? old.awayUntil || null : null, sealed: old ? old.sealed || null : null, setAt: Date.now(), proc: (old && old.proc && old.proc.stage !== 'done') ? { stage: 'idle', restartAt: Date.now(), warned: {} } : { stage: 'idle', warned: {} } };
        if (lg.sealed && lg.sealed.forUser !== heirOfLg(lg)) lg.sealed = null; // письмо зашифровано на прежнего наследника — недействительно
        saveLegacy(me, lg);
        for (const t of trustees) pushDuty(me, lg, t, prev.has(t.userId) ? 'update' : 'invite');
        for (const [u, t] of prev) if (!ids.includes(u)) pushDuty(me, { ...lg, trustees: [t] }, t, 'removed');
        legacyLog(me, 'наследство настроено: ' + trustees.map((t) => t.userId + '/' + t.role).join(', '));
        return json(200, { ok: true, legacy: { ...lg, sealed: lg.sealed ? { at: lg.sealed.at, forUser: lg.sealed.forUser } : null, armed: legacyArmed(lg) } });
      }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/legacy/away') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const lg = legacyOf(me); if (!lg) return json(404, { error: 'Наследство не настроено' });
        const { until } = await body(); const u = Number(until) || 0;
        if (u && (u < Date.now() || u > Date.now() + 2 * 365 * 86400e3)) return json(400, { error: 'Срок отъезда — от завтра до двух лет' });
        lg.awayUntil = u || null; saveLegacy(me, lg); return json(200, { ok: true, awayUntil: lg.awayUntil });
      }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/legacy/sealed') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const lg = legacyOf(me); if (!lg) return json(404, { error: 'Наследство не настроено' });
        const { blob, forUser, clear } = await body();
        if (clear) { lg.sealed = null; saveLegacy(me, lg); return json(200, { ok: true }); }
        if (typeof blob !== 'string' || !blob || blob.length > 400 * 1024) return json(400, { error: 'Письмо пустое или больше ~300 КБ' });
        if (forUser !== heirOfLg(lg)) return json(400, { error: 'Письмо должно быть зашифровано на наследника' });
        lg.sealed = { blob, forUser, at: Date.now() }; saveLegacy(me, lg); return json(200, { ok: true, at: lg.sealed.at });
      }
      if (req.method === 'GET' && P === '/_prizrak/client/v1/legacy/duties') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        return json(200, { duties: store.listDuties(me) });
      }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/legacy/respond') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const { owner, action, diedOn } = await body();
        if (typeof owner !== 'string' || !uidRe.test(owner)) return json(400, { error: 'Неверный владелец' });
        if (isLocal(owner)) { if (action === 'sealed') { const t0 = legacySealedFromTomb(owner, me); if (t0) return json(200, t0); } const r = await legacyRespond(owner, me, String(action || ''), { diedOn }); return json(r.status, r.data); }
        try {
          const fp = '/_prizrak/federation/v1/legacy-respond'; const base = await resolveBaseUrl(domainOf(owner));
          const res = await fetch(`${base}${fp}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-prizrak-origin': domain }, body: JSON.stringify(signFed(domainOf(owner), fp, { owner, from: me, action: String(action || ''), diedOn: diedOn || null })), signal: AbortSignal.timeout(20000) });
          return json(res.status, await res.json().catch(() => ({})));
        } catch { return json(502, { error: 'Сервер владельца недоступен — попробуйте позже' }); }
      }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/admin/legacy-veto') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); if (!isAdminUser(me)) return json(403, { error: 'Только для администратора' });
        const { owner } = await body(); const lg = owner && isLocal(owner) ? legacyOf(owner) : null;
        if (!lg || owner === me) return json(404, { error: 'Нет такой процедуры' });
        if (!lg.proc || lg.proc.stage !== 'waiting') return json(409, { error: 'Отменить можно только в 30 дней ожидания' });
        lg.proc.adminVetoed = { by: me, at: Date.now() }; saveLegacy(owner, lg);
        pushAllDuties(owner, lg, 'update', {}, (t) => t.status === 'accepted');
        legacyLog(owner, 'админ ' + me + ' отменил передачу прав администратора');
        return json(200, { ok: true });
      }
      // ── 2.1.67: самоудаление аккаунта ──
      if (req.method === 'GET' && P === '/_prizrak/client/v1/account/delete-status') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const a = store.getAccount(me) || {}; const d = a.deletion || null;
        return json(200, { deleteAt: d ? d.at : null, requestedAt: d ? d.requestedAt : null, graceMs: DELETE_GRACE_MS });
      }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/account/delete') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const b = await body();
        if (authLocked('u:' + me)) return json(429, { error: 'Слишком много попыток. Подождите 15 минут' });
        const acc = store.getAccount(me); const v2 = !!(acc && acc.authV === 2);
        if (acc && v2 && !isKey64(b.authKey)) return json(426, UPGRADE_REQUIRED);
        if (acc && !v2 && typeof b.password !== 'string') return json(409, { error: 'Нужен пароль', code: 'auth-v1' });
        if (!acc || !await verifyPassword(v2 ? b.authKey : String(b.password || ''), acc)) { authFail('u:' + me); return json(401, { error: 'Неверный пароль' }); }
        const block = lastAdminBlock(me); if (block) return json(409, { error: block, code: 'last-admin' });
        const rooms = (Array.isArray(b.rooms) ? b.rooms : []).slice(0, 500).filter((x) => x && typeof x.roomId === 'string').map((x) => ({ roomId: x.roomId.slice(0, 200), action: ['transfer', 'auto', 'delete'].includes(x.action) ? x.action : 'auto', ...(typeof x.to === 'string' ? { to: x.to.slice(0, 200) } : {}) }));
        const remoteRooms = (Array.isArray(b.remoteRooms) ? b.remoteRooms : []).filter((x) => typeof x === 'string' && x[0] === '!').slice(0, 500);
        const now = Date.now(); const deletion = { requestedAt: now, at: now + DELETE_GRACE_MS, rooms, remoteRooms };
        store._updateAccount(me, { deletion });
        const warnings = [];
        try { const w = store.wallet(me); if (w && w.balance > 0) warnings.push({ code: 'wallet', balance: w.balance }); } catch {}
        if (adminSet.has(me)) warnings.push({ code: 'cfg-admin' });
        for (const ws of (live.get(me) || [])) { try { ws.send(JSON.stringify({ type: 'account', event: 'deleting', deleteAt: deletion.at, at: now })); } catch {} }
        return json(200, { ok: true, deleteAt: deletion.at, graceMs: DELETE_GRACE_MS, warnings });
      }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/account/delete-cancel') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const a = store.getAccount(me); if (!a) return json(404, { error: 'Нет аккаунта' });
        const had = !!a.deletion; store._updateAccount(me, { deletion: null });
        if (had) for (const ws of (live.get(me) || [])) { try { ws.send(JSON.stringify({ type: 'account', event: 'delete-cancelled', deleteAt: null, at: Date.now() })); } catch {} }
        return json(200, { ok: true, cancelled: had });
      }
      // Админ: удалить пользователя сразу (тот же конвейер, reason:'admin'; у других — та же аватарка DELETED).
      if (req.method === 'POST' && P === '/_prizrak/client/v1/admin/delete-user') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); if (!isAdminUser(me)) return json(403, { error: 'Только для администратора' });
        const { userId } = await body();
        if (!userId || typeof userId !== 'string' || !isLocal(userId)) return json(400, { error: 'Нужен адрес пользователя этого сервера' });
        if (userId === me) return json(400, { error: 'Свой аккаунт удаляется в Настройки → Аккаунт → «Удалить аккаунт»' });
        if (store.getTombstone(userId)) return json(200, { ok: true, already: true });
        if (!store.hasAccount(userId) && !store.getUser(userId)) return json(404, { error: 'Пользователь не найден' });
        const block = lastAdminBlock(userId); if (block) return json(409, { error: 'Это последний администратор сервера — его удалить нельзя', code: 'last-admin' });
        try { const r = await performAccountDeletion(userId, 'admin', null); return json(200, { ...r, cfgAdmin: adminSet.has(userId) || undefined, wiped: undefined }); }
        catch (e) { return json(400, { error: e.message }); }
      }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/change-password') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const { oldPassword, newPassword, oldAuthKey, newAuthKey, deviceId, keyBackup, revokeOthers } = await body();
        if (authLocked('u:' + me)) return json(429, { error: 'Слишком много попыток. Подождите 15 минут' });
        const acc = store.getAccount(me);
        const v2 = !!(acc && acc.authV === 2);
        if (acc && v2 && !isKey64(oldAuthKey)) return json(426, UPGRADE_REQUIRED);
        if (acc && !v2 && typeof oldPassword !== 'string') return json(409, { error: 'Нужен текущий пароль для перехода на новую защиту', code: 'auth-v1' });
        if (!acc || !await verifyPassword(v2 ? oldAuthKey : String(oldPassword || ''), acc)) { authFail('u:' + me); return json(401, { error: 'Неверный текущий пароль' }); }
        const toV2 = isKey64(newAuthKey);
        if (!toV2 && v2) return json(426, UPGRADE_REQUIRED);
        if (!toV2 && (typeof newPassword !== 'string' || newPassword.length < 8)) return json(400, { error: 'Новый пароль должен быть не короче 8 символов' });
        const PW_DEVICE_AGE_MS = 24 * 60 * 60 * 1000;
        const devs = store.getDevices(me);
        if (devs.length) { // одно-девайсные легаси-аккаунты без реестра устройств не блокируем
          const d = devs.find((x) => x.deviceId === deviceId);
          if (!d) return json(403, { error: 'Это устройство не зарегистрировано в аккаунте', code: 'device-unknown' });
          const age = Date.now() - (Number(d.addedAt) || 0);
          if (age < PW_DEVICE_AGE_MS) return json(403, { error: 'Смена пароля доступна с устройства, подключённого к аккаунту больше суток назад', code: 'device-too-new', availableAt: (Number(d.addedAt) || 0) + PW_DEVICE_AGE_MS });
        }
        store.setPassword(me, toV2 ? { ...await hashPassword(newAuthKey), authV: 2 } : { ...await hashPassword(newPassword), authV: 1 });
        if (keyBackup) store.putKeyBackup(me, keyBackup);
        // В6: по желанию — завершить все остальные сеансы (клиенты с поддержкой повторного входа передают revokeOthers).
        if (revokeOthers === true) { const h = req.headers['authorization'] || ''; store.revokeTokens(me, h.startsWith('Bearer ') ? h.slice(7) : null); }
        // Другим устройствам — системное событие: «пароль изменён с устройства X».
        try { for (const ws of (live.get(me) || [])) { try { ws.send(JSON.stringify({ type: 'account', event: 'password-changed', deviceId: deviceId || null, at: Date.now() })); } catch {} } } catch {}
        return json(200, { ok: true });
      }

      if (req.method === 'GET' && P === '/_prizrak/client/v1/bundle') {
        const userId = url.searchParams.get('userId');
        if (isLocal(userId)) { const g = recipientGone(userId); if (g) return json(goneStatus(g), goneBody(userId, g)); const u = store.getUser(userId); return u ? json(200, u.publicBundle) : json(404, { error: 'Пользователь не найден', code: 'no-keys' }); }
        // 2.1.66: сервер собеседника лежит — честно «недоступен» (502), а не падение запроса.
        let r = null; try { const base = await resolveBaseUrl(domainOf(userId)); r = await fetch(`${base}/_prizrak/federation/v1/bundle?userId=${encodeURIComponent(userId)}`, { signal: AbortSignal.timeout(10000) }); }
        catch { return json(502, { error: 'Сервер получателя недоступен', code: 'server-unreachable' }); }
        let d = null; try { d = await r.json(); } catch {}
        if (!d) return json(502, { error: 'Сервер получателя недоступен', code: 'server-unreachable' });
        if (r.status === 404 && !d.code) d.code = 'no-such-user'; // старые серверы: 404 bundle = нет такого пользователя
        return json(r.status, d);
      }
      // 2.1.67: состояния пачкой (список чатов, участники, авторы старых сообщений) — для аватарки DELETED без открытия чата.
      if (req.method === 'POST' && P === '/_prizrak/client/v1/peer-states') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const { userIds } = await body();
        const ids = [...new Set((Array.isArray(userIds) ? userIds : []).filter((x) => typeof x === 'string' && /^[^:\s]+:[^\s]+$/.test(x)))].slice(0, 300);
        const out = {}; const byDom = new Map();
        for (const u of ids) { if (isLocal(u)) { const g = recipientGone(u); out[u] = g ? goneInfo(u, g) : { state: 'ok' }; } else { const d = domainOf(u); if (!byDom.has(d)) byDom.set(d, []); byDom.get(d).push(u); } }
        await Promise.all([...byDom].slice(0, 30).map(async ([dom, list]) => {
          try {
            const base = await resolveBaseUrl(dom);
            const fp = '/_prizrak/federation/v1/peer-states';
            const r = await fetch(`${base}${fp}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-prizrak-origin': domain }, body: JSON.stringify(signFed(dom, fp, { userIds: list })), signal: AbortSignal.timeout(8000) });
            if (r.ok) { const d = await r.json(); for (const u of list) { const st = d && d.states && d.states[u]; if (st && typeof st.state === 'string') out[u] = { state: st.state, ...(st.deletedAt ? { deletedAt: st.deletedAt } : {}), ...(st.diedOn ? { diedOn: st.diedOn } : {}) }; } }
            // старый сервер без peer-states — не знаем (клиент спросит по одному при открытии чата)
          } catch { for (const u of list) out[u] = { state: 'unreachable' }; }
        }));
        return json(200, { states: out });
      }
      // 2.1.66: состояние собеседника для плашки над строкой ввода: ok / no-such-user / user-deleted / user-memorial / unreachable.
      if (req.method === 'GET' && P === '/_prizrak/client/v1/peer-state') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const userId = url.searchParams.get('userId') || '';
        if (!/^[^:\s]+:[^\s]+$/.test(userId)) return json(400, { error: 'Неверный адрес' });
        if (isLocal(userId)) { const g = recipientGone(userId); return json(200, g ? { state: g, ...goneBody(userId, g), error: undefined } : { state: 'ok' }); }
        const oldest = fedOldestQueued(domainOf(userId)); const staleQ = oldest && Date.now() - oldest > FED_STALE_MS ? { stale: true, since: oldest } : {};
        try {
          const base = await resolveBaseUrl(domainOf(userId));
          const r = await fetch(`${base}/_prizrak/federation/v1/peer-state?userId=${encodeURIComponent(userId)}`, { signal: AbortSignal.timeout(8000) });
          if (r.ok) { const d = await r.json(); if (d && typeof d.state === 'string') return json(200, { state: d.state, ...(d.deletedAt ? { deletedAt: d.deletedAt } : {}), ...(d.diedOn ? { diedOn: d.diedOn } : {}) }); }
          // старый сервер без peer-state — по bundle
          const b = await fetch(`${base}/_prizrak/federation/v1/bundle?userId=${encodeURIComponent(userId)}`, { signal: AbortSignal.timeout(8000) });
          if (b.ok) return json(200, { state: 'ok' });
          let d = null; try { d = await b.json(); } catch {}
          if (d && GONE_CODES.has(d.code)) return json(200, { state: d.code, ...(d.deletedAt ? { deletedAt: d.deletedAt } : {}), ...(d.diedOn ? { diedOn: d.diedOn } : {}) });
          if (b.status === 404 && d && !d.code) return json(200, { state: 'no-such-user' });
          return json(200, { state: 'ok' });
        } catch { return json(200, { state: 'unreachable', ...staleQ }); }
      }
      // MD1: публикация bundle текущего устройства в реестр.
      if (req.method === 'POST' && P === '/_prizrak/client/v1/devices/publish') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const { deviceId, bundle, name, info } = await body();
        if (!deviceId || !bundle) return json(400, { error: 'Нужны deviceId и bundle' });
        const isNew = !store.deviceIdsOf(me).includes(deviceId);
        // 2.1.55: info — чем устройство является (модель телефона, имя/модель компьютера, ОС, приложение).
        const cleanInfo = (() => { if (!info || typeof info !== 'object') return null; const o = {}; for (const k of ['kind', 'os', 'model', 'host', 'app', 'ver']) if (info[k] != null) o[k] = String(info[k]).slice(0, 80); return Object.keys(o).length ? o : null; })();
        store.putDevice(me, deviceId, bundle, { name, info: cleanInfo });
        // 2.1.54: токен этого входа привязывается к устройству — отзыв устройства убьёт и его токен.
        try { const h = req.headers['authorization'] || ''; store.bindTokenDevice(h.startsWith('Bearer ') ? h.slice(7) : '', deviceId); } catch {}
        // Новое устройство в аккаунте → всем УЖЕ подключённым устройствам системное событие
        // (клиент показывает уведомление «К аккаунту подключено новое устройство»).
        if (isNew) { try { for (const ws of (live.get(me) || [])) { if (ws._deviceId === deviceId) continue; try { ws.send(JSON.stringify({ type: 'account', event: 'device-added', deviceId, name: String(name || ''), ...(cleanInfo ? { info: cleanInfo } : {}), at: Date.now() })); } catch {} } } catch {} }
        const man = devManifestOf(me);
        return json(200, { ok: true, isNew, manifest: !!man, ...(man && Array.isArray(man.ids) ? { manifestIds: man.ids } : {}), deviceIds: store.deviceIdsOf(me) }); // 2.1.73: клиент видит, есть ли он в подписанном списке
      }
      // К4 строго (волна 5): подписанный PGP-корнем список устройств. Сервер хранит и отдаёт вместе с bundle'ами;
      // проверяют подпись собеседники (у сервера корня нет — подделать список он не может, откатить на старый — тоже: ts).
      if (req.method === 'POST' && P === '/_prizrak/client/v1/devices/manifest') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const b = await body(); const ts = Number(b && b.ts); const ids = Array.isArray(b && b.ids) ? b.ids.map(String).slice(0, 64) : null; const sig = b && b.sig;
        if (!Number.isFinite(ts) || !ids || typeof sig !== 'string' || sig.length > 8192 || ids.some((x) => x.length > 128)) return json(400, { error: 'Нужны ts, ids[], sig' });
        const prev = devManifestOf(me); if (prev && ts < prev.ts) return json(409, { error: 'манифест старее сохранённого' });
        try { store._meta('devman:' + me, JSON.stringify({ ts, ids, sig })); } catch (e) { return json(500, { error: e.message }); }
        return json(200, { ok: true });
      }
      // MD1: список устройств пользователя (для fan-out на все устройства). Локально или по федерации.
      if (req.method === 'GET' && P === '/_prizrak/client/v1/devices') {
        const meDev = auth(); if (!meDev) return json(401, { error: 'Нужен токен' }); // список устройств — только вошедшим (аудит 2026-09-19)
        const userId = url.searchParams.get('userId');
        if (isLocal(userId)) return json(200, { devices: store.getDevices(userId, userId === meDev), manifest: devManifestOf(userId) }); // info (модель/имя машины) — только себе
        const base = await resolveBaseUrl(domainOf(userId));
        try { const r = await fetch(`${base}/_prizrak/federation/v1/devices?userId=${encodeURIComponent(userId)}`); return json(r.status, await r.json()); }
        catch { return json(200, { devices: [] }); }
      }
      // MD1: отзыв своего устройства из реестра.
      if (req.method === 'POST' && P === '/_prizrak/client/v1/devices/revoke') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const { deviceId } = await body(); if (!deviceId) return json(400, { error: 'Нужен deviceId' });
        const okR = store.revokeDevice(me, deviceId);
        // 2.1.54: отозванному устройству — «сеанс завершён» и закрыть сокет; его токены уже удалены (store.revokeDevice),
        // так что переподключиться без пароля оно не сможет (Fox 21.09: раньше отзыв был только пометкой в списке).
        try { for (const ws of [...(live.get(me) || [])]) { if (ws._deviceId !== deviceId) continue; try { ws.send(JSON.stringify({ type: 'account', event: 'session-revoked', deviceId, at: Date.now() })); } catch {} try { setTimeout(() => { try { ws.close(4003, 'устройство отозвано'); } catch {} }, 300); } catch {} } } catch {}
        return json(200, { ok: okR });
      }

      // ── Профили (хранятся на домашнем сервере пользователя) ────────────────
      if (req.method === 'GET' && P === '/_prizrak/client/v1/profile') {
        const userId = url.searchParams.get('userId');
        if (isLocal(userId)) return json(200, publicProfile(userId));
        const base = await resolveBaseUrl(domainOf(userId));
        const r = await fetch(`${base}/_prizrak/federation/v1/profile?userId=${encodeURIComponent(userId)}`);
        return json(r.status, await r.json());
      }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/profile') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const f = await body();
        if (f.avatar?.data && f.avatar.data.length > MAX_AVATAR) return json(413, { error: 'Аватар слишком большой (макс ~512КБ)' });
        const allowed = {};
        for (const k of ['displayName', 'bio', 'birthday', 'phone', 'showPhone', 'personalChannel', 'avatar']) if (k in f) allowed[k] = f[k];
        store.setProfile(me, allowed);
        return json(200, publicProfile(me));
      }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/rooms/profile') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const { roomId, name, description, avatar, bg } = await body();
        const room = store.getRoom(roomId); if (!room) return json(404, { error: 'Комната не найдена' });
        // 2.1.63: в группе право «Изменение профиля группы» (perms.changeInfo) даёт это и рядовому участнику.
        const mayInfo = canManage(room, me) || (room.type === 'group' && room.members.includes(me) && memberCan(room, me, 'changeInfo'));
        if (!mayInfo) return json(403, { error: room.type === 'group' ? 'В этой группе вам нельзя менять название, описание и аватар' : 'Менять профиль канала может владелец или админ' });
        if (avatar?.data && avatar.data.length > MAX_AVATAR) return json(413, { error: 'Аватар слишком большой (макс ~512КБ)' });
        if (name != null) { const n = String(name).trim().slice(0, 120); if (!n || looksLikeRoomId(n)) return json(400, { error: 'Название группы не может быть пустым или идентификатором' }); room.name = n; }
        if (description != null) room.description = String(description).slice(0, 2000); if (avatar !== undefined) room.avatar = avatar;
        if (bg !== undefined) { // 2.1.86 (Fox 04.10): общий фон чата группы — градиент или картинка (медиа; ключ запечатан ключом группы, серверу не виден)
          const b = bg && typeof bg === 'object' ? bg : null; const m = b && b.media;
          if (!b || !b.type) delete room.bg;
          else if (b.type === 'preset' && typeof b.id === 'string' && b.id.length < 40) room.bg = { type: 'preset', id: b.id, at: Date.now(), by: me };
          else if (b.type === 'img' && m && typeof m.mediaId === 'string' && typeof m.nonce === 'string' && (typeof m.key === 'string' || (m.ek && typeof m.ek.ct === 'string'))) room.bg = { type: 'img', dim: Math.max(0, Math.min(0.8, Number(b.dim) || 0)), media: { mediaId: m.mediaId.slice(0, 200), nonce: m.nonce.slice(0, 200), mime: String(m.mime || 'image/jpeg').slice(0, 60), size: Number(m.size) || 0, ...(m.enc ? { enc: m.enc } : {}), ...(m.origin ? { origin: String(m.origin).slice(0, 200) } : {}), ...(typeof m.key === 'string' ? { key: m.key.slice(0, 200) } : {}), ...(m.ek ? { ek: { epoch: Number(m.ek.epoch) || 1, ct: String(m.ek.ct).slice(0, 400), nonce: String(m.ek.nonce).slice(0, 200) } } : {}) }, at: Date.now(), by: me };
          else return json(400, { error: 'Неверный фон' });
        }
        store.saveRoom(room); broadcastRoomSettings(room); return json(200, publicView(room));
      }
      if (req.method === 'GET' && P === '/_prizrak/client/v1/rooms/share') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const roomId = url.searchParams.get('roomId');
        // Комната может жить на ЧУЖОМ сервере (федеративная группа) — тогда спрашиваем
        // её у домашнего сервера комнаты, иначе ссылка-приглашение не собиралась (был 404).
        let room = store.getRoom(roomId);
        if (!room) { try { const r = await clientRoomOp('get', me, { roomId }); if (r.status === 200) room = r.data.room || r.data; } catch {} }
        if (!room) return json(404, { error: 'Комната не найдена' });
        let tok = null; try { const r = await clientRoomOp('share', me, { roomId }); if (r.status === 200 && r.data && r.data.joinToken) tok = r.data.joinToken; } catch {}
        const jid = tok ? `${roomId}~${tok}` : roomId; // частная комната: ссылка с токеном вступления
        // 21.09 (скрин Fox): в ссылке — НАЗВАНИЕ комнаты (`n=`), чтобы сайт и приложение показывали «Вас приглашают
        // в „Обсуждение“», а не голый идентификатор. Идентификатор остаётся адресом комнаты.
        const nm = displayRoomName(room), qn = `n=${encodeURIComponent(nm.slice(0, 80))}`;
        return json(200, { roomId, name: nm, type: room.type, link: `${cfg.inviteBase}/?join=${encodeURIComponent(jid)}&${qn}`, deepLink: `prizrak://join/${jid}?${qn}` });
      }
      // Поделиться контактом (ссылка на личный чат с пользователем)
      if (req.method === 'GET' && P === '/_prizrak/client/v1/contact/share') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const userId = url.searchParams.get('userId') || me;
        return json(200, { userId, link: `${cfg.inviteBase}/?dm=${encodeURIComponent(userId)}`, deepLink: `prizrak://dm/${userId}` });
      }

      // Отправка / история (курсор)
      if (req.method === 'POST' && P === '/_prizrak/client/v1/send') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const e = await body(); if (!e || typeof e !== 'object' || typeof e.to !== 'string' || !domainOf(e.to)) return json(400, { error: 'Неверный получатель' }); e.from = me; if (e.roomId && isRoomLocal(e.roomId)) { const room = store.getRoom(e.roomId); if (!room || !isParticipant(room, me) || isBanned(room, me)) return json(403, { error: 'Вы не участник этой комнаты' }); } let out = { delivered: false }; try { out = await deliver(e); } catch {} if (out.gone && !e.roomId) return json(goneStatus(out.gone), { error: GONE_TEXT[out.gone], code: out.gone, msgId: e.msgId || null, ...(out.deletedAt ? { deletedAt: out.deletedAt } : {}), ...(out.diedOn ? { diedOn: out.diedOn } : {}) }); return json(200, { ok: true, msgId: e.msgId || null, delivered: out.delivered, queued: !!out.queued, ...(out.stale ? { stale: true, since: out.since } : {}), ...(out.gone ? { gone: out.gone } : {}) }); }
      // Гарантия доставки на все устройства: сверка, каким устройствам получателя ещё не хватает копий.
      if (req.method === 'GET' && P === '/_prizrak/client/v1/media-policy') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const to = url.searchParams.get('userId') || '';
        if (!/^[^:\s]+:[^:\s]+$/.test(to)) return json(400, { error: 'нужен userId' });
        if (to === me) { const all = {}; for (const k of MEDIA_KINDS) all[k] = true; return json(200, { allow: all }); }
        if (isLocal(to)) return json(200, { allow: mediaPolicyFor(to, me) });
        try {
          const base = await resolveBaseUrl(domainOf(to));
          const r = await fetch(`${base}/_prizrak/federation/v1/media-policy?to=${encodeURIComponent(to)}&from=${encodeURIComponent(me)}`, { signal: AbortSignal.timeout(5000) });
          if (r.ok) { const d = await r.json(); if (d && d.allow) return json(200, { allow: d.allow }); }
        } catch {}
        return json(200, { unknown: true }); // чужой сервер не ответил / старый — не мешаем отправке
      }
      if (req.method === 'GET' && P === '/_prizrak/client/v1/delivery-gaps') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const to = url.searchParams.get('to') || '';
        const ids = (url.searchParams.get('msgIds') || '').split(',').map((x) => x.trim()).filter(Boolean).slice(0, 500);
        if (!to || !ids.length) return json(400, { error: 'нужны to и msgIds' });
        try { return json(200, await deliveryGapsFor(to, ids, me)); } catch { return json(200, { devices: [], gaps: {} }); }
      }
      // Квитанция о доставке/прочтении: отправитель узнаёт статус своего сообщения.
      if (req.method === 'POST' && P === '/_prizrak/client/v1/receipt') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const b = await body(); const ids = Array.isArray(b.msgIds) ? b.msgIds : (b.msgIds ? [b.msgIds] : []); if (!b.to || !ids.length) return json(400, { error: 'нужны to и msgIds' }); routeReceipt({ from: me, to: b.to, msgIds: ids, status: b.status === 'read' ? 'read' : 'received', at: Number(b.at) || Date.now(), ...(typeof b.dev === 'string' && b.dev.length <= 64 ? { dev: b.dev } : {}) }); /* 2.1.68: dev — какое устройство получило/прочитало */ return json(200, { ok: true }); }
      if (req.method === 'GET' && P === '/_prizrak/client/v1/inbox') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const dev = url.searchParams.get('device') || null; const lim = Math.min(1000, Math.max(0, Number(url.searchParams.get('limit') || 0) || 0));
        // ДОСТАВКА 2.0: ack=1 → очереди per-device НЕ двигаем при выдаче (двигает только /ack); легаси — двигаем (per-device).
        const ackMode = url.searchParams.get('ack') === '1'; if (ackMode && dev) store.setAckMode(me, dev);
        const msgs = store.historySince(me, sinceParam(), dev, lim); const opt = { advance: !ackMode, limit: 1000 };
        const strip = (room) => { const r = { ...room }; delete r._qid; return r; };
        return json(200, { messages: msgs.map((x) => ({ envelope: x.envelope, seq: x.seq, at: x.at })), head: store.historyHead(me), ack: ackMode && dev ? (store.getAck(me, dev) ?? 0) : undefined, hasMore: lim > 0 && msgs.length >= lim,
          receipts: store.drainReceipts(me, dev, opt).map((r) => ({ ...r, qid: r._qid })), deletions: store.drainDeletions(me, dev, opt).map((r) => ({ ...r, qid: r._qid })), convPurges: store.drainConvPurges(me, dev, opt).map((r) => ({ ...r, qid: r._qid })), edits: store.drainEdits(me, dev, opt).map((r) => ({ ...r, qid: r._qid })), invites: store.drainInvites(me, dev, opt).map((room) => ({ ...strip(room), qid: room._qid })), dlv: store.drainDlv(me, dev, opt).map((r) => ({ ...r, qid: r._qid })), legacy: store.drainLegacyEv(me, dev, opt).map((r) => ({ ...r, qid: r._qid, _qid: undefined })), login: store.drainLoginEv(me, dev, opt).filter((r) => !r.expiresAt || r.expiresAt > Date.now()).map((r) => ({ ...r, qid: r._qid, _qid: undefined })) });
      }
      // Ghost Drive (F2/F3): указатель манифеста бэкапа истории в слоте аккаунта. Сервер видит
      // только {id,nonce} (сами чанки — E2E в сети хранителей). Новое устройство по сид-фразе
      // логинится и забирает указатель → восстанавливает историю.
      if (req.method === 'POST' && P === '/_prizrak/client/v1/drive/manifest') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const b = await body(); if (!b || !b.pointer || !b.pointer.id) return json(400, { error: 'нужен pointer' });
        store.putDriveManifest(me, b.pointer, (b && b.slot) || null);
        // ИЗБРАННОЕ 2.0: зеркалим указатель соседним homeserver'ам (resolver), если клиент дал mirrorToken.
        if (b.mirrorToken && typeof b.mirrorToken === 'string') {
          const at = Date.now(); const slot = (b.slot || 'hist');
          try { store.putDriveMirror(me, slot, b.pointer, b.mirrorToken, at); } catch {}
          for (const dom of Object.keys(cfg.resolver || {})) if (dom && dom !== domain) federationPost(dom, '/_prizrak/federation/v1/drive-manifest-mirror', { user: me, slot, pointer: b.pointer, token: b.mirrorToken, at }).catch(() => {});
        }
        return json(200, { ok: true });
      }
      if (req.method === 'GET' && P === '/_prizrak/client/v1/drive/manifest') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); return json(200, { pointer: store.getDriveManifest(me, url.searchParams.get('slot') || null) }); }
      // account_data: срез моих настроек (имена/аватары/папки/ретеншн). Один блоб на аккаунт —
      // отдаём на входе одним запросом, не реконструируя из истории. Содержимое E2E-непрозрачно серверу.
      if (req.method === 'GET' && P === '/_prizrak/client/v1/self/settings') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); return json(200, { settings: store.getSelfSettings(me) }); }
      // Ф2.2: сколько места занял пользователь на флоте + его квота/цена. Сумма usage со всех узлов
      // (чанки могут координироваться разными узлами). Только чтение — денег тут нет.
      // Ф2.5 v2 диагностика: находится ли ЛИЧНЫЙ ДИСК (по ID диска или по ID узла) во флоте + что он держит.
      if (req.method === 'GET' && P === '/_prizrak/client/v1/drive/pin-check') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const pin = String(url.searchParams.get('pin') || '').trim().toLowerCase();
        if (!pin) return json(400, { error: 'нужен pin' });
        const pr = await resolvePin(pin);
        const rec = store.getDrivePin(pin);
        const held = rec && rec.userId === me ? { have: rec.have || 0, total: rec.total || 0, reportAt: rec.reportAt || 0, at: rec.at || 0 } : null;
        if (!pr) return json(200, { ok: true, resolved: false, held });
        let drives = 0, chunks = 0; try { const r = await fetch(pr.endpoint + '/drive/stat', { signal: AbortSignal.timeout(4000) }); if (r.ok) { const j = await r.json(); drives = Number(j.drives) || 0; chunks = Number(j.chunks) || 0; } } catch {}
        return json(200, { ok: true, resolved: true, kind: pr.kind, endpoint: pr.endpoint, nodeId: pr.nodeId, drives, chunks, held });
      }
      // Владелец публикует, ЧТО обязано лежать на его личном диске (чанки Избранного + бэкапы).
      if (req.method === 'POST' && P === '/_prizrak/client/v1/drive/pin-list') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const b = await body(); const driveId = String((b && b.driveId) || '').trim().toLowerCase();
        if (!/^[0-9a-f]{64}$/.test(driveId)) return json(400, { error: 'нужен driveId (64 hex)' });
        const owner = store.getDrivePin(driveId);
        if (owner && owner.userId && owner.userId !== me) return json(403, { error: 'этот диск закреплён за другим аккаунтом' });
        const n = store.putDrivePin(driveId, me, (b && b.chunkIds) || []);
        store.clearDrivePinFor(me, driveId); // сменил диск — старая запись не должна тянуть чужой список
        return json(200, { ok: true, chunks: n });
      }
      // Сам ДИСК (приложение Prizrak-Drive) забирает свой список. Аутентификация — подписью его же ключом:
      // driveId и есть публичный Ed25519-ключ, поэтому регистрация не нужна, а чужой список не получить.
      if ((req.method === 'GET' && P === '/_prizrak/client/v1/drive/pin-list') || (req.method === 'POST' && P === '/_prizrak/client/v1/drive/pin-report')) {
        const q = url.searchParams;
        const driveId = String(q.get('driveId') || '').trim().toLowerCase();
        const ts = Number(q.get('ts') || 0), sig = String(q.get('sig') || '');
        if (!/^[0-9a-f]{64}$/.test(driveId) || !/^[0-9a-f]{128}$/.test(sig)) return json(400, { error: 'нужны driveId, ts, sig' });
        if (!(Math.abs(Date.now() - ts) < 300000)) return json(401, { error: 'просроченная подпись' });
        const msg = new TextEncoder().encode(`prizrak/drive-pin/v1|${driveId}|${ts}`);
        let okSig = false; try { okSig = ed25519.verify(hexToBytes(sig), msg, hexToBytes(driveId)); } catch {}
        if (!okSig) return json(401, { error: 'подпись не сходится' });
        const rec = store.getDrivePin(driveId);
        // 21.09: диск может быть и «личным диском сервера» (холодное хранилище) — его чанки добавляются к списку.
        const srvIds = coldTier.pinList(driveId);
        if (!rec && !srvIds.length) return json(404, { error: 'этот диск не закреплён ни за кем' });
        if (req.method === 'GET') return json(200, { ok: true, at: rec ? rec.at : Date.now(), chunkIds: [...new Set([...(rec ? rec.chunks : []), ...srvIds])], domain });
        const b = await body(); if (rec) store.reportDrivePin(driveId, { have: (b && b.have) || 0, nodeSeen: (b && b.node) || null }); if (srvIds.length) coldTier.pinReport(driveId, { have: (b && b.have) || 0, node: (b && b.node) || null });
        return json(200, { ok: true });
      }
      if (req.method === 'GET' && P === '/_prizrak/client/v1/drive/quota') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const nodes = [...new Set([...(ddfed && ddfed.nodes ? ddfed.nodes.map((n) => n.endpoint) : []), ...ddNodes])];
        let used = 0;
        await Promise.all(nodes.map(async (u) => { try { const r = await fetch(u.replace(/\/+$/, '') + '/drive/usage?owner=' + encodeURIComponent(me), { signal: AbortSignal.timeout(4000) }); if (r.ok) { const j = await r.json(); used += Number(j && j.bytes) || 0; } } catch {} }));
        const plan = await drivePlanOf(me);
        const extraGb = (plan && plan.active) ? (Number(plan.extraGb) || 0) : 0;
        const quotaBytes = ((_econ.freeQuotaGb || 3) + extraGb) * 1024 * 1024 * 1024;
        return json(200, { usedBytes: used, quotaBytes, overBytes: Math.max(0, used - quotaBytes), pricePerGbMonth: _econ.pricePerGbMonth, graceDays: _econ.graceDays, freeQuotaGb: _econ.freeQuotaGb, extraGb, plan });
      }
      // ── Прокси чанков Ghost Drive к ЛОКАЛЬНОМУ узлу (клиент↔homeserver↔узел). ──
      // Клиенты (телефон/десктоп) не достают порт 8820 узлов напрямую (фаервол), поэтому
      // льют/забирают чанки через homeserver (443). Тело — E2E-шифртекст, сервер его не читает.
      // Узел на приёме раскладывает копии по флоту rf=3 (coordinate). Авторизация не требуется
      // (как и у самого узла): владелец для квоты берётся из заголовка x-drive-owner.
      if (req.method === 'PUT' && P === '/_prizrak/client/v1/drive/put') {
        const owner = String(req.headers['x-drive-owner'] || '');
        const pin = req.headers['x-drive-pin'] ? String(req.headers['x-drive-pin']).trim().toLowerCase() : ''; // Ф2.5: личный диск владельца
        let buf; try { buf = await rawBody(64 * 1024 * 1024); } catch (e) { return json(413, { error: e.message }); }
        // Перебор узлов флота с failover: локальный узел первым, затем остальные (homeserver их
        // достаёт по внутренней сети — 8820 открыт между серверами, но закрыт для клиентов).
        let fleet = [...new Set([DRIVE_LOCAL_URL, ...ddNodes, ...((ddfed && ddfed.nodes) ? ddfed.nodes.map((n) => n.endpoint) : [])].map((u) => String(u).replace(/\/+$/, '')).filter(Boolean))];
        // Ф2.5: если владелец указал свой Storage node ID — ставим его узел ПЕРВЫМ, чтобы он стал
        // координатором и гарантированно оставил личную копию у себя (см. coordinate → pinNodeId).
        // Ф2.5 v2: pin может быть ID ДИСКА — находим узел, к которому он подключён, ставим его первым
        // (он станет координатором) и подставляем ЕГО nodeId: старый код узла понимает пин только так.
        let pinHdr = pin;
        if (pin) { try { const pr = await resolvePin(pin); if (pr && pr.endpoint) { fleet = [pr.endpoint, ...fleet.filter((x) => x !== pr.endpoint)]; if (pr.nodeId) pinHdr = pr.nodeId; } } catch {} }
        let lastErr = 'нет доступных узлов';
        for (const nb of fleet) {
          try {
            const r = await fetch(nb + '/drive/put', { method: 'PUT', body: buf, headers: { 'content-type': 'application/octet-stream', ...(owner ? { 'x-drive-owner': owner } : {}), ...(pinHdr ? { 'x-drive-pin': pinHdr } : {}) }, signal: AbortSignal.timeout(20000) });
            if (!r.ok) { lastErr = nb + ' → ' + r.status; continue; }
            const txt = await r.text();
            res.writeHead(200, { 'content-type': 'application/json' }); res.end(txt); return;
          } catch (e) { lastErr = nb + ' → ' + (e && e.message || e); continue; }
        }
        return json(502, { error: 'drive put: ' + lastErr });
      }
      // Есть ли чанк во флоте (без тела): клиенты проверяют целостность Избранного (аддитивно, ничего не удаляя).
      // 2.1.55: «Статус Prizrak-Drive» — сервер опрашивает /drive/health известных нод (клиенты за NAT/блокировками
      // сами до нод не достают). Отдаём только замаскированные адреса (XX.163.253.127), без url; кэш 10 с.
      if (req.method === 'GET' && P === '/_prizrak/client/v1/drive/health') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        if (!_dh.at || Date.now() - _dh.at > 10000) {
          if (!_dh.p) _dh.p = (async () => {
            const fleet = [...new Set([DRIVE_LOCAL_URL, ...driveEdgeUrls(), ...ddNodes, ...((ddfed && ddfed.nodes) ? ddfed.nodes.map((n) => n.endpoint) : [])].map((u) => String(u).replace(/\/+$/, '')).filter(Boolean))];
            try { _dh.map = await collectDriveHealth(fleet.slice(0, 40), { prev: _dh.map, timeoutMs: 5000 }); _dh.at = Date.now(); } catch {}
          })().finally(() => { _dh.p = null; });
          await _dh.p;
        }
        const nodes = [...(_dh.map ? _dh.map.values() : [])]
          .filter((n) => n.data || !/^localhost(:|$)/.test(n.addr)) // своей локальной ноды нет — не пугаем «не отвечает»
          .map(({ url, ...rest }) => rest);
        return json(200, { ok: true, at: _dh.at, nodes });
      }
      if (req.method === 'GET' && P.startsWith('/_prizrak/client/v1/drive/have/')) {
        const id = decodeURIComponent(P.slice('/_prizrak/client/v1/drive/have/'.length));
        const fleet = [...new Set([DRIVE_LOCAL_URL, ...ddNodes, ...((ddfed && ddfed.nodes) ? ddfed.nodes.map((n) => n.endpoint) : [])].map((u) => String(u).replace(/\/+$/, '')).filter(Boolean))];
        let answered = false;
        for (const nb of fleet) {
          try { const r = await fetch(nb + '/drive/have/' + encodeURIComponent(id), { signal: AbortSignal.timeout(6000) }); if (!r.ok) continue; const j = await r.json(); answered = true; if (j && j.has) return json(200, { ok: true, has: true }); } catch { continue; }
        }
        return answered ? json(200, { ok: true, has: false }) : json(503, { error: 'узлы недоступны' });
      }
      if (req.method === 'GET' && P.startsWith('/_prizrak/client/v1/drive/get/')) {
        const id = decodeURIComponent(P.slice('/_prizrak/client/v1/drive/get/'.length));
        const fleet = [...new Set([DRIVE_LOCAL_URL, ...ddNodes, ...((ddfed && ddfed.nodes) ? ddfed.nodes.map((n) => n.endpoint) : [])].map((u) => String(u).replace(/\/+$/, '')).filter(Boolean))];
        for (const nb of fleet) {
          try {
            const r = await fetch(nb + '/drive/get/' + encodeURIComponent(id), { signal: AbortSignal.timeout(20000) });
            if (!r.ok) continue;
            const ab = Buffer.from(await r.arrayBuffer());
            res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': ab.length }); res.end(ab); return;
          } catch { continue; }
        }
        return json(404, { error: 'чанк недоступен ни на одном узле' });
      }
      // Ф2.7: освобождение места. Удаление/сверку рассылаем на ВЕСЬ флот (координатор чанка мог
      // быть любым узлом); каждый узел освобождает свою атрибуцию и стирает бесхозные чанки.
      if (req.method === 'POST' && (P === '/_prizrak/client/v1/drive/delete' || P === '/_prizrak/client/v1/drive/reconcile')) {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const sub = P.endsWith('/reconcile') ? 'reconcile' : 'delete';
        let b; try { b = await body(); } catch { b = {}; }
        const payload = sub === 'reconcile'
          ? { keep: (b && Array.isArray(b.keep)) ? b.keep.filter((x) => /^[0-9a-f]{64}$/.test(String(x))).slice(0, 200000) : [] }
          : { ids: (b && Array.isArray(b.ids)) ? b.ids.filter((x) => /^[0-9a-f]{64}$/.test(String(x))).slice(0, 50000) : [] };
        const fleet = [...new Set([DRIVE_LOCAL_URL, ...ddNodes, ...((ddfed && ddfed.nodes) ? ddfed.nodes.map((n) => n.endpoint) : [])].map((u) => String(u).replace(/\/+$/, '')).filter(Boolean))];
        let deleted = 0, freed = 0, nodes = 0;
        await Promise.all(fleet.map(async (nb) => {
          try {
            const r = await fetch(nb + '/drive/' + sub, { method: 'POST', headers: { 'content-type': 'application/json', 'x-drive-owner': me }, body: JSON.stringify(payload), signal: AbortSignal.timeout(20000) });
            if (!r.ok) return; const j = await r.json().catch(() => null);
            if (j) { deleted += Number(j.deleted) || 0; freed += Number(j.freed) || 0; nodes++; }
          } catch {}
        }));
        _planCache.delete(me); // квота пересчитается сразу
        return json(200, { ok: true, deleted, freed, nodes });
      }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/self/settings') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const b = await body(); store.setSelfSettings(me, (b && b.settings) || {}); return json(200, { ok: true }); }
      // «Удалить чат навсегда»: стереть у СЕБЯ всю переписку с пиром (полученные — по from,
      // свои копии — по присланным msgId). Чужую копию не трогаем (это данные собеседника).
      // PURGE 2.0 («удалить чат» = стереть ВСЁ и ВЕЗДЕ): у меня на сервере (история/очереди/медиа), на всех моих
      // устройствах (durable conv-purge self), у собеседника на сервере и на всех его устройствах (федерация с
      // верификацией). more:true — дочистка: клиент расшифровал старые selfsync-строки (до 2.1.94, без sp/msgId)
      // и вложения и присылает их seq/mediaId — без повторных событий (иначе устройства гоняли бы purge по кругу).
      // ── 2.1.82: последние номера журналов комнат одним запросом (сверка «нет ли дыр» раз в 10 минут) ──
      if (req.method === 'POST' && P === '/_prizrak/client/v1/rooms/channel/heads') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const b = await body(); const ids = Array.isArray(b && b.roomIds) ? b.roomIds.filter((x) => typeof x === 'string').slice(0, 500) : [];
        const heads = {};
        for (const id of ids) { if (!isRoomLocal(id)) continue; const room = store.getRoom(id); if (!room || !(isParticipant(room, me) || room.owner === me)) continue; heads[id] = store.channelHead(id); }
        return json(200, { heads });
      }
      // ── 2.1.82: АРХИВ аккаунта (личка и старые группы) — копии сообщений, запечатанные ключом аккаунта; сервер содержимое не видит ──
      if (P.startsWith('/_prizrak/client/v1/archive/')) {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const okId = (x, max = 128) => typeof x === 'string' && x.length > 0 && x.length <= max && /^[A-Za-z0-9_.:!@-]+$/.test(x);
        if (req.method === 'POST' && P === '/_prizrak/client/v1/archive/put') {
          const b = await body();
          const items = (Array.isArray(b && b.items) ? b.items : []).slice(0, 500).filter((it) => it && okId(it.chat, 64) && okId(it.msgId) && typeof it.blob === 'string' && it.blob.length > 0 && it.blob.length <= 256 * 1024)
            .map((it) => ({ chat: it.chat, msgId: it.msgId, at: Math.max(0, Math.floor(Number(it.at) || 0)), ver: Math.max(1, Math.floor(Number(it.ver) || 1)), blob: it.blob }));
          const st = store.archiveStats(me);
          if (st.bytes > ARCHIVE_MAX_BYTES) return json(413, { error: 'Архив переписки переполнен', code: 'archive-full', bytes: st.bytes });
          const r = store.archivePut(me, items);
          return json(200, { ok: true, stored: r.n, head: store.archiveHead(me) });
        }
        if (req.method === 'POST' && P === '/_prizrak/client/v1/archive/forget') {
          const b = await body(); const chat = b && b.chat; if (!okId(chat, 64)) return json(400, { error: 'Нужен chat' });
          const ids = Array.isArray(b.msgIds) ? b.msgIds.filter((x) => okId(x)).slice(0, 20000) : null;
          const n = store.archiveForget(me, chat, ids && ids.length ? ids : null);
          if (n) store.logDel('archive-forget', { userId: me, n, detail: ids && ids.length ? 'сообщения' : 'весь чат' });
          return json(200, { ok: true, forgotten: n, head: store.archiveHead(me) });
        }
        if (req.method === 'GET' && P === '/_prizrak/client/v1/archive/changes') {
          const rows = store.archiveChanges(me, Number(url.searchParams.get('after')) || 0, Number(url.searchParams.get('limit')) || 500);
          return json(200, { items: rows, head: store.archiveHead(me), more: rows.length >= (Math.max(1, Math.min(2000, Number(url.searchParams.get('limit')) || 500))) });
        }
        if (req.method === 'GET' && P === '/_prizrak/client/v1/archive/page') {
          const chat = url.searchParams.get('chat'); if (!okId(chat, 64)) return json(400, { error: 'Нужен chat' });
          const lim = Number(url.searchParams.get('limit')) || 100;
          const rows = store.archivePage(me, chat, Number(url.searchParams.get('before')) || 0, lim);
          return json(200, { items: rows, more: rows.length >= Math.max(1, Math.min(1000, lim)) });
        }
        if (req.method === 'GET' && P === '/_prizrak/client/v1/archive/stats') return json(200, { ...store.archiveStats(me), max: ARCHIVE_MAX_BYTES });
        return json(404, { error: 'Неизвестный маршрут' });
      }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/conversation/delete') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const b = await body();
        const peer = (b && b.peer) || null;
        // Избранное (peer === me) этим путём стирать НЕЛЬЗЯ: deleteConversation(me, me) снёс бы ВСЕ selfsync-строки
        // аккаунта (копии всех чатов, черновики, EK-ключи). Аудит Избранного 2026-09-10.
        if (peer && peer === me) return json(400, { error: 'Избранное нельзя стереть этим запросом' });
        const msgIds = (b && Array.isArray(b.msgIds)) ? b.msgIds.filter((x) => typeof x === 'string').slice(0, 20000) : [];
        const seqs = (b && Array.isArray(b.seqs)) ? b.seqs.slice(0, 20000) : null;
        const mediaIds = (b && Array.isArray(b.mediaIds)) ? b.mediaIds.filter((x) => typeof x === 'string').slice(0, 5000) : [];
        if (b && b.more) {
          const r = store.deleteConversation(me, peer, msgIds, seqs); const media = purgeMedia(mediaIds);
          if (peer && mediaIds.length) { try { await routeMediaPurge(peer, me, mediaIds); } catch {} }
          return json(200, { ok: true, removed: r.removed, media });
        }
        const r = purgeLocal(me, peer, msgIds, mediaIds, { self: true, seqs });
        store.logDel('conv-purge', { userId: me, target: peer, n: r.removed || 0, detail: (b && b.everyone !== false ? 'у всех' : 'у себя') + (msgIds.length ? ', msgId ' + msgIds.length : '') }); // 2.1.82
        // Собеседнику — и присланные msgId, и msgId стёртых у меня строк (его сообщения → его selfsync-копии).
        if (b && b.everyone !== false && peer && peer !== me) { try { await routeConvPurge(peer, me, [...new Set([...msgIds, ...r.msgIds])], mediaIds); } catch {} }
        return json(200, { ok: true, removed: r.removed, media: r.media, seq: r.seq, at: r.at });
      }
      // Автоудаление лички (общее для пары): { peer, ttl, owner, at }. Правило владельца — см. store.setDmRetention.
      if (req.method === 'POST' && P === '/_prizrak/client/v1/conversation/retention') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const b = await body(); const peer = (b && b.peer) || null; const ttl = (b && b.ttl) || '';
        if (!peer || peer === me) return json(400, { error: 'Нужен peer' });
        if (ttl && !isValidRetention(ttl)) return json(400, { error: 'Недопустимый срок' });
        const at = Date.now();
        const r = store.setDmRetention(me, peer, { ttl, owner: me, at });
        if (!r.ok) return json(403, { error: 'Срок автоудаления установил собеседник — изменить может только он', current: r.current });
        try { await routeDmRetention(peer, me, r.current); } catch {}
        return json(200, { ok: true, peer, ...r.current });
      }
      if (req.method === 'GET' && P === '/_prizrak/client/v1/dm-retention') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); return json(200, { retention: store.dmRetentionAll(me) }); }
      // Метки «чат с пиром стёрт до seq» — новому устройству, чтобы не собрать чат заново из старых строк.
      if (req.method === 'GET' && P === '/_prizrak/client/v1/purges') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); return json(200, { purges: store.purgeMarks(me) }); }
      if (req.method === 'GET' && P === '/_prizrak/client/v1/history') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const roomId = url.searchParams.get('roomId');
        const before = Number(url.searchParams.get('before') || 0);
        const lim = Number(url.searchParams.get('limit') || 0);
        const dev = url.searchParams.get('device') || null;
        // Волна 1 (26.09): страница одного чата вокруг точки — peer= (личка) / around= / after= → новый путь.
        const peer = url.searchParams.get('peer') || null, around = url.searchParams.get('around'), after = Number(url.searchParams.get('after') || 0);
        if (peer || around || after > 0) {
          const pg = store.historyPage(me, { peer, roomId: roomId || null, before, after, around: around || null, limit: lim || 40, limitBefore: Number(url.searchParams.get('lb') || 20), limitAfter: Number(url.searchParams.get('la') || 20), deviceId: dev });
          return json(200, { messages: pg.messages.map((x) => ({ envelope: x.envelope, seq: x.seq, at: x.at })), oldest: !!pg.oldest, newest: !!pg.newest, ...(pg.found != null ? { found: pg.found, seq: pg.seq || 0 } : {}), head: store.seq });
        }
        const list = before > 0
          ? store.historyBefore(me, before, lim || 40, dev, roomId || null)             // догрузка по скроллу вверх (seq<before; 2.1.57: по комнате + своё отправленное)
          : (roomId ? store.historyForRoom(me, roomId, sinceParam()) : store.historySince(me, sinceParam(), null, lim || 0));
        return json(200, { messages: list.map((x) => ({ envelope: x.envelope, seq: x.seq, at: x.at })) });
      }

      // Комнаты
      if (req.method === 'POST' && P === '/_prizrak/client/v1/rooms/create') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const { type, name, gk } = await body(); const room = makeRoom({ type, name, creator: me, domain, gk: type === 'group' && !!gk && cfg.largeGroups !== false }); store.createRoom(room); return json(200, publicView(room)); }
      if (req.method === 'GET' && P === '/_prizrak/client/v1/rooms') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); return json(200, { rooms: store.roomsForUser(me).map(publicView) }); }
      // Восстановление списка личных чатов на новом устройстве: собеседники по
      // метаданным истории (сервер видит только from/at, содержимое — E2E).
      if (req.method === 'GET' && P === '/_prizrak/client/v1/chats') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); return json(200, { chats: store.dmPeers(me) }); }
      if (req.method === 'GET' && P === '/_prizrak/client/v1/rooms/get') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const r = await clientRoomOp('get', me, { roomId: url.searchParams.get('roomId') }); return json(r.status, r.data); }
      // Presence собеседника: online / был недавно (lastSeen). Для чужого домена — по федерации.
      if (req.method === 'GET' && P === '/_prizrak/client/v1/presence') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const userId = url.searchParams.get('userId') || '';
        if (isLocal(userId)) { const pv = store.getPrivacy(userId); if (pv && Array.isArray(pv.blocked) && pv.blocked.includes(me)) return json(200, { userId, online: false, lastSeen: 0, unknown: true }); return json(200, { userId, ...presenceView(userId) }); } // заблокированный не видит «в сети» / «был(а)»
        try { const base = await resolveBaseUrl(domainOf(userId)); const r = await fetch(`${base}/_prizrak/federation/v1/presence?userId=${encodeURIComponent(userId)}`); if (r.ok) return json(200, await r.json()); } catch {}
        return json(200, { userId, online: false, lastSeen: 0, unknown: true });
      }
      // ── Отложенная отправка ────────────────────────────────────────────────
      // Клиент шифрует сообщение ЗАРАНЕЕ и оставляет готовые конверты здесь. Сервер
      // видит только «кому» и «когда»; текст ему недоступен. Отдельно лежит selfBlob —
      // тот же текст под ключом аккаунта, чтобы владелец видел список на всех СВОИХ
      // устройствах (и никто больше).
      if (req.method === 'POST' && P === '/_prizrak/client/v1/schedule') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const b = await body();
        const envs = Array.isArray(b.envelopes) ? b.envelopes : [];
        if (!envs.length) return json(400, { error: 'нет конвертов' });
        if (envs.length > 64) return json(400, { error: 'слишком много конвертов' });
        const mode = b.mode === 'online' ? 'online' : 'time';
        const at = Number(b.at) || 0;
        const MAX_AHEAD = (b.timelock ? 15 * 365 : 400) * 24 * 3600 * 1000;   // закрытые (time-lock) — до 15 лет; обычные отложенные — год
        if (mode === 'time' && (at < Date.now() - 60000 || at > Date.now() + MAX_AHEAD))
          return json(400, { error: 'время вне допустимого диапазона' });
        if (store.countScheduled(me) >= 500) return json(429, { error: 'слишком много отложенных' });
        // Отправитель в конвертах — всегда сам вызывающий: чужим именем не подпишешься.
        for (const e of envs) { if (!e || typeof e !== 'object') return json(400, { error: 'плохой конверт' }); e.from = me; }
        const id = String(b.id || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || randomBytes(8).toString('hex');
        const rec = store.putScheduled({
          id, userId: me, at: at || (Date.now() + MAX_AHEAD), mode,
          peer: String(b.peer || ''), roomId: String(b.roomId || ''), msgId: String(b.msgId || ''),
          envelopes: envs, selfBlob: String(b.selfBlob || ''), createdAt: Date.now(),
        });
        return json(200, { ok: true, id: rec.id, at: rec.at, mode: rec.mode });
      }
      if (req.method === 'GET' && P === '/_prizrak/client/v1/scheduled') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        return json(200, { items: store.listScheduled(me) });
      }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/schedule/cancel') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const b = await body();
        const ok = store.delScheduled(String(b.id || ''), me);
        return json(ok ? 200 : 404, ok ? { ok: true } : { error: 'не найдено' });
      }
      // Клиент сообщает СВОЁ присутствие: 'active' (передний план) / 'away' (свернулись).
      // ДОСТАВКА 2.0: устройство подтверждает «записал на диск» до seq (и id очередей). Только вперёд.
      if (req.method === 'POST' && P === '/_prizrak/client/v1/ack') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const b = await body(); const dev = (b && b.device) ? String(b.device) : null;
        if (!dev) return json(400, { error: 'нужен device' });
        store.setAckMode(me, dev);
        const ack = Number(b.seq) > 0 ? store.ackDevice(me, dev, Number(b.seq)) : store.getAck(me, dev);
        const q = (b && b.q && typeof b.q === 'object') ? b.q : {};
        for (const k of ['receipt', 'deletion', 'convpurge', 'edit', 'invite', 'keyReq', 'dlv', 'legacy', 'login']) if (Number(q[k]) > 0) store.ackQueue(me, dev, k, Number(q[k]));
        return json(200, { ok: true, ack: ack ?? 0 });
      }
      // 2.1.71 (Fox 28.09): превью ссылки/картинки строит СЕРВЕР отправителя, а не его приложение (см. link-preview.js).
      // Ответ {preview: {...}|null}; карточка уходит внутри шифра получателю. cfg.linkPreview === false — выключено.
      if (req.method === 'GET' && P === '/_prizrak/client/v1/link-preview') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        if (cfg.linkPreview === false) return json(200, { preview: null, off: true });
        const target = url.searchParams.get('url') || '';
        if (!/^https?:\/\//i.test(target) || target.length > 2048) return json(400, { error: 'нужен url http(s)' });
        if (!previewRateOk(me)) return json(429, { error: 'слишком часто' });
        let preview = null; try { preview = await buildLinkPreview(target); } catch { preview = null; }
        return json(200, { preview });
      }
      // 2.1.71: эфемерный сигнал СВОИМ устройствам (не хранится, не повторяется): «у меня открыт чат X» и т. п.
      // Содержимое запечатано ключом аккаунта (сервер видит только блоб). Уходит на все живые сокеты пользователя,
      // кроме устройства-отправителя. Нет живых сокетов — сигнал просто пропадает (по смыслу он и нужен только сейчас).
      if (req.method === 'POST' && P === '/_prizrak/client/v1/self/signal') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const b = await body(); const data = b && typeof b.data === 'string' ? b.data.slice(0, 4096) : '';
        if (!data) return json(400, { error: 'нужен data' });
        const dev = String((b && b.device) || '').slice(0, 80); const set = live.get(me); let sent = 0;
        if (set) for (const ws of set) { if (dev && ws._deviceId === dev) continue; try { ws.send(JSON.stringify({ type: 'self-signal', device: dev || null, data, at: Date.now() })); sent++; } catch {} }
        return json(200, { ok: true, sent });
      }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/presence') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const { state, device } = await body();
        const dev = String(device || '_').slice(0, 80);
        let devs = lastActive.get(me); if (!devs) { devs = new Map(); lastActive.set(me, devs); }
        markPresenceClient(me);
        if (state === 'away') {
          // «ушёл»: последняя активность этого устройства — сейчас (если оно было активно), дальше — не в сети
          if (devs.get(dev)) store.setLastSeen(me, Date.now());
          devs.set(dev, 0);
        } else { devs.set(dev, Date.now()); store.setLastSeen(me, Date.now()); }
        if (devs.size > 20) { for (const [k, v] of devs) { if (!v) devs.delete(k); if (devs.size <= 20) break; } }
        return json(200, { ok: true });
      }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/rooms/invite') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const { roomId, userId } = await body();
        // Приватность приглашаемого (если он наш): ЧС и политика «Группы и каналы».
        if (userId && isLocal(userId) && userId !== me) {
          const pv = store.getPrivacy(userId);
          if (pv) {
            if ((pv.blocked || []).includes(me)) return json(403, { error: 'Пользователь ограничил приглашения в группы' });
            const m = pv.groups || 'all';
            const ok = m === 'all' || (pv.groupsAllow || []).includes(me) || (m === 'contacts' && store.isPeer(userId, me));
            if (!ok) return json(403, { error: 'Пользователь ограничил приглашения в группы' });
          }
        }
        const r = await clientRoomOp('invite', me, { roomId, userId }); return json(r.status, r.data);
      }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/relay-ticket') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const callId = String((await body()).callId || ''); if (!/^[0-9a-f]{8,64}$/.test(callId)) return json(400, { error: 'callId' }); return json(200, { ticket: relayTicket(callId) }); }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/rooms/join') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const r = await clientRoomOp('join', me, { roomId: (await body()).roomId }); return json(r.status, r.data); }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/rooms/keep') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const { roomId, msgId, off } = await body(); const r = await clientRoomOp('keep', me, { roomId, msgId, off: !!off }); return json(r.status, r.data); } // 2.1.100
      if (req.method === 'POST' && P === '/_prizrak/client/v1/rooms/sec-off') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const { roomId, secId, off } = await body(); const r = await clientRoomOp('sec-off', me, { roomId, secId, off: !!off }); return json(r.status, r.data); } // 2.1.100
      if (req.method === 'POST' && P === '/_prizrak/client/v1/rooms/pin') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const { roomId, msgId, unpin, from } = await body(); const r = await clientRoomOp('pin', me, { roomId, msgId, unpin: !!unpin, from: from || null }); return json(r.status, r.data); }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/rooms/leave') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const r = await clientRoomOp('leave', me, { roomId: (await body()).roomId }); return json(r.status, r.data); }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/rooms/send') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const { roomId, envelopes } = await body(); const r = await clientRoomOp('send', me, { roomId, envelopes }); return json(r.status, r.data); }
      // Редактирование ЛС/групп: правка = per-device конверты с тем же msgId. Право/окно 48ч — в editLocal.
      if (req.method === 'POST' && P === '/_prizrak/client/v1/edit') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const b = await body(); const msgId = b.msgId; const envs = Array.isArray(b.envelopes) ? b.envelopes : [];
        if (!msgId || !envs.length) return json(400, { error: 'нужны msgId и envelopes' });
        // Бэкстоп на сервере-отправителе: если исходник тут есть — проверим автора и окно.
        const meta = store.messageMeta(msgId);
        if (meta && meta.from && meta.from !== me) return json(403, { error: 'Править можно только своё сообщение' });
        const _self = envs.every((e) => e && e.to === me); // 2.1.86 (Fox): своё в «Избранном» правится всегда
        if (!_self && meta && meta.at && (Date.now() - meta.at) > EDIT_WINDOW_MS) return json(403, { error: 'Окно редактирования (48ч) истекло' });
        for (const e of envs) { e.from = me; e.msgId = msgId; e.edit = true; try { await deliverEdit(e); } catch {} }
        return json(200, { ok: true, msgId });
      }
      // Редактирование поста канала: новый ciphertext с тем же msgId; право (автор/админ) и окно — в roomOp.
      if (req.method === 'POST' && P === '/_prizrak/client/v1/rooms/edit') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const { roomId, msgId, epoch, ct, nonce, editedAt, sk } = await body(); const r = await clientRoomOp('channel-edit', me, { roomId, msgId, epoch, ct, nonce, editedAt, ...(sk ? { sk: 1 } : {}) }); return json(r.status, r.data); }
      // Ретеншн комнаты (кламп к админскому максимуму; чужая комната — по федерации)
      if (req.method === 'POST' && P === '/_prizrak/client/v1/rooms/retention') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const { roomId, retention } = await body(); const r = await clientRoomOp('retention', me, { roomId, retention }); return json(r.status, r.data); }
      // Настройки группы: приватность, права участников, исключения, медленный режим, видимость истории.
      if (req.method === 'POST' && P === '/_prizrak/client/v1/rooms/settings') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const { roomId, settings } = await body(); const r = await clientRoomOp('settings', me, { roomId, settings }); return json(r.status, r.data); }
      // G5: поиск публичных групп через реестр (клиент ходит через СВОЙ сервер — работает и за стелсом).
      if (req.method === 'GET' && P === '/_prizrak/client/v1/groups/search') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        if (!cfg.registryUrl) return json(200, { results: [], registry: null });
        const q = (url.searchParams.get('q') || '').trim();
        if (q.length < 2) return json(400, { error: 'Минимум 2 символа' });
        try {
          const r = await fetch(`${cfg.registryUrl}/api/search?q=${encodeURIComponent(q)}&limit=30`, { signal: AbortSignal.timeout(8000) });
          const d = await r.json().catch(() => ({}));
          return json(200, { results: Array.isArray(d.results) ? d.results : [], registry: cfg.registryUrl });
        } catch { return json(502, { error: 'Реестр групп недоступен' }); }
      }
      // Роли / передача владельца / кик / бан / разбан / «только чтение» / свой тег — одна дорожка roomOp
      // (2.1.63: работает и для комнаты на другом сервере; все участники получают room-settings).
      if (req.method === 'POST' && P === '/_prizrak/client/v1/rooms/role') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const { roomId, userId, role } = await body(); const r = await clientRoomOp('role', me, { roomId, userId, role }); return json(r.status, r.data); }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/rooms/transfer') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const { roomId, newOwner } = await body(); const r = await clientRoomOp('transfer', me, { roomId, newOwner }); return json(r.status, r.data); }
      if (req.method === 'POST' && (P === '/_prizrak/client/v1/rooms/kick' || P === '/_prizrak/client/v1/rooms/ban')) { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const { roomId, userId } = await body(); const r = await clientRoomOp(P.endsWith('ban') ? 'ban' : 'kick', me, { roomId, userId }); return json(r.status, r.data); }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/rooms/unban') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const { roomId, userId } = await body(); const r = await clientRoomOp('unban', me, { roomId, userId }); return json(r.status, r.data); }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/rooms/readonly') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const { roomId, readOnly } = await body(); const r = await clientRoomOp('readonly', me, { roomId, readOnly }); return json(r.status, r.data); }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/rooms/tag') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const { roomId, userId, tag } = await body(); const r = await clientRoomOp('tag', me, { roomId, userId: userId || me, tag }); return json(r.status, r.data); }

      // ── Канал: общий ключ + история ──────────────────────────────────────
      // ── Каналы: все операции работают и с ЧУЖИМ каналом (по федерации на его дом. сервер) ──
      if (req.method === 'POST' && P === '/_prizrak/client/v1/rooms/channel/grant') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const { roomId, grants } = await body(); const r = await clientRoomOp('channel-grant', me, { roomId, grants }); return json(r.status, r.data); }
      if (req.method === 'GET' && P === '/_prizrak/client/v1/rooms/channel/keys') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const r = await clientRoomOp('channel-keys', me, { roomId: url.searchParams.get('roomId') }); return json(r.status, r.data); }
      if (req.method === 'GET' && P === '/_prizrak/client/v1/rooms/channel/secret') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const r = await clientRoomOp('channel-secret', me, { roomId: url.searchParams.get('roomId') }); return json(r.status, r.data); }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/rooms/channel/set-secret') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const { roomId, secrets } = await body(); const r = await clientRoomOp('channel-set-secret', me, { roomId, secrets }); return json(r.status, r.data); }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/rooms/channel/post') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const { roomId, msgId, epoch, ct, nonce, sec, sk } = await body(); const r = await clientRoomOp('channel-post', me, { roomId, msgId, epoch, ct, nonce, ...(sec ? { sec, sk: sk ? 1 : 0 } : {}) }); return json(r.status, r.data); }
      // 2.1.83: комментарии к постам (канал / группа на общем ключе) — работают и с чужой комнатой (по федерации).
      if (P.startsWith('/_prizrak/client/v1/rooms/comments')) {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        if (req.method === 'GET' && P === '/_prizrak/client/v1/rooms/comments') { const sp0 = url.searchParams; const r = await clientRoomOp('comment-list', me, { roomId: sp0.get('roomId'), thread: sp0.get('thread') || '', ...(sp0.has('after') ? { after: sp0.get('after') } : {}), before: sp0.get('before') || 0, limit: sp0.get('limit') || 100 }); return json(r.status, r.data); }
        if (req.method === 'POST') {
          const b = await body(); const ops = { '/_prizrak/client/v1/rooms/comments/post': 'comment-post', '/_prizrak/client/v1/rooms/comments/edit': 'comment-edit', '/_prizrak/client/v1/rooms/comments/delete': 'comment-delete', '/_prizrak/client/v1/rooms/comments/counts': 'comment-counts' };
          const op = ops[P]; if (!op || !b || !b.roomId) return json(400, { error: 'Неизвестная операция' });
          const { roomId, thread, msgId, epoch, ct, nonce, threads, sk } = b;
          const r = await clientRoomOp(op, me, { roomId, thread, msgId, epoch, ct, nonce, threads, ...(sk ? { sk: 1 } : {}) }); return json(r.status, r.data); // 2.1.84: sk — ключом закрытой подпапки
        }
      }
      // 2.1.80: подпапки и замок группы — одна точка: {op, roomId, …} (операции только из списка).
      if (req.method === 'POST' && P === '/_prizrak/client/v1/rooms/sec') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const { op, ...rest } = await body();
        const OK = new Set(['sec-create', 'sec-update', 'sec-delete', 'sec-delete-all', 'sec-keys', 'sec-grant', 'sec-rotate', 'sec-missing', 'channel-move', 'lock-req', 'lock-reset', 'lock-req-dismiss']);
        if (!OK.has(op) || !rest.roomId) return json(400, { error: 'Неизвестная операция' });
        const r = await clientRoomOp(op, me, rest); return json(r.status, r.data);
      }
      if (req.method === 'GET' && P === '/_prizrak/client/v1/rooms/channel/history') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const sp0 = url.searchParams; const r = await clientRoomOp('channel-history', me, { roomId: sp0.get('roomId'), since: sp0.get('since') || 0, limit: sp0.get('limit') || 0, ...(sp0.has('before') ? { before: sp0.get('before') || '0' } : {}), ...(sp0.get('r') ? { r: 1, ...(sp0.get('ids') ? { ids: 1, sinceAt: sp0.get('sinceAt') || 0 } : {}), ...(sp0.has('afterR') ? { afterR: sp0.get('afterR') || '0' } : { beforeR: sp0.get('beforeR') || '0' }) } : {}) }); return json(r.status, r.data); }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/rooms/reactions/settings') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const { roomId, reactionsEnabled, paidReactionsEnabled, reactionEmojis, maxReactions } = await body(); const r = await clientRoomOp('reactions-settings', me, { roomId, reactionsEnabled, paidReactionsEnabled, reactionEmojis, maxReactions }); return json(r.status, r.data); }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/rooms/channel/react') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const { roomId, msgId, emoji } = await body(); const r = await clientRoomOp('channel-react', me, { roomId, msgId, emoji }); return json(r.status, r.data); }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/rooms/channel/react-paid') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const { roomId, msgId, amount } = await body(); const r = await clientRoomOp('channel-react-paid', me, { roomId, msgId, amount }); return json(r.status, r.data); }
      if (req.method === 'GET' && P === '/_prizrak/client/v1/rooms/channel/reactions') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const r = await clientRoomOp('channel-reactions', me, { roomId: url.searchParams.get('roomId') }); return json(r.status, r.data); }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/rooms/channel/request-keys') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const r = await clientRoomOp('request-keys', me, { roomId: (await body()).roomId }); return json(r.status, r.data); }
      // Диагностика доставки (владелец/админ): до кого сервер достаёт, у кого есть ключ.
      if (req.method === 'GET' && P === '/_prizrak/client/v1/rooms/diag') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const roomId = url.searchParams.get('roomId');
        if (!isRoomLocal(roomId)) { const { status, data } = await federateRoomOp(roomId, { op: '__diag', me }); return json(status, data); }
        const room = store.getRoom(roomId); if (!room) return json(404, { error: 'Комната не найдена' });
        if (!canManage(room, me)) return json(403, { error: 'Диагностика доступна владельцу или админу' });
        const report = await channelDiag(room, me);
        return json(200, { report, domain, type: room.type, keyEpoch: room.keyEpoch || 0 });
      }
      if (req.method === 'GET' && P === '/_prizrak/client/v1/rooms/gk-missing') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const r = await clientRoomOp('gk-missing', me, { roomId: url.searchParams.get('roomId') }); return json(r.status, r.data); }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/rooms/gk-convert') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const b = await body(); const r = await clientRoomOp('gk-convert', me, { roomId: b.roomId });
        return json(r.status, r.data);
      }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/rooms/channel/rotate') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const b = await body(); const r = await clientRoomOp('channel-rotate', me, { roomId: b.roomId, expect: b.expect }); // 00G: и по федерации (комната на чужом сервере)
        return json(r.status, r.data);
      }
      // Удалить сообщение (для всех). Права: свой чат — участник; комната — автор/модератор/админ/владелец.
      if (req.method === 'POST' && P === '/_prizrak/client/v1/messages/delete') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const _delBody = await body(); const { msgId, peer } = _delBody; if (!msgId) return json(400, { error: 'Нужен msgId' });
        let affected = 0;
        if (store.findMessage(msgId)) { const r = performDelete(msgId, me); if (r.code === 403) return json(403, { error: 'Нет прав удалять это сообщение' }); affected = r.affected || 0; if (affected) store.logDel('msg-delete', { userId: me, target: peer || _delBody.roomId || null, n: affected, detail: String(msgId) }); }
        else if (_delBody.roomId && typeof _delBody.roomId === 'string' && _delBody.roomId[0] === '!') { const r = await clientRoomOp('channel-delete', me, { roomId: _delBody.roomId, msgId }); return json(r.status, r.data); } // 00G: пост группы на общем ключе
        // Личное сообщение федеративному собеседнику: его копия — на ЕГО сервере (у нас теперь может быть только
        // своя selfsync-копия с тем же msgId). Форвардим запрос туда — там проверят права и разошлют tombstone.
        if (peer && !isLocal(peer)) { await federationPost(domainOf(peer), '/_prizrak/federation/v1/delete-request', { msgId, from: me }, { verify: true }); return json(200, { ok: true, msgId, affected, forwarded: true }); }
        if (affected) return json(200, { ok: true, msgId, affected });
        return json(404, { error: 'Сообщение не найдено' });
      }

      // Кошелёк 👻
      if (req.method === 'GET' && P === '/_prizrak/client/v1/wallet') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const w = store.wallet(me); return json(200, { balance: w.balance, tx: w.tx }); }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/ghosts/send') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const { to, amount, note } = await body(); const amt = Math.floor(Number(amount)); if (!(amt > 0)) return json(400, { error: 'Некорректная сумма' }); if (!store.getAccount(to) && isLocal(to)) return json(404, { error: 'Получатель не найден' }); store.debit(me, amt, { kind: 'send', to, note }); if (isLocal(to)) store.credit(to, amt, { kind: 'receive', from: me, note }); const s = live.get(to); if (s) for (const ws of s) { try { ws.send(JSON.stringify({ type: 'ghosts', from: me, amount: amt, note })); } catch {} } return json(200, { ok: true, balance: store.wallet(me).balance }); }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/ghosts/buy') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const amt = Math.floor(Number((await body()).amount)); if (!(amt > 0)) return json(400, { error: 'Некорректная сумма' }); return json(200, { ok: true, balance: store.credit(me, amt, { kind: 'purchase' }), demo: true }); }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/ghosts/grant') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); if (!isAdminUser(me)) return json(403, { error: 'Только для администратора' }); const { to, amount } = await body(); const amt = Math.floor(Number(amount)); if (!(amt > 0)) return json(400, { error: 'Некорректная сумма' }); return json(200, { ok: true, to, balance: store.credit(to, amt, { kind: 'grant', from: me }) }); }

      // ── Управление администраторами (любой ник, несколько, на лету) ─────────
      // Действующий админ выдаёт/снимает права isAdmin существующему пользователю. Ник любой.
      if (req.method === 'POST' && P === '/_prizrak/client/v1/admin/grant-admin') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); if (!isAdminUser(me)) return json(403, { error: 'Только для администратора' });
        const { userId } = await body(); if (!userId || !store.getAccount(userId)) return json(404, { error: 'Пользователь не найден (сначала он должен зарегистрироваться)' });
        store.setAdmin(userId, true); return json(200, { ok: true, userId, isAdmin: true });
      }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/admin/revoke-admin') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); if (!isAdminUser(me)) return json(403, { error: 'Только для администратора' });
        const { userId } = await body(); if (!userId || !store.getAccount(userId)) return json(404, { error: 'Пользователь не найден' });
        const admins = store.listAdmins(); if (admins.length <= 1 && admins.includes(userId)) return json(400, { error: 'Нельзя снять последнего администратора' });
        store.setAdmin(userId, false);
        const stillCfg = adminSet.has(userId);
        return json(200, { ok: true, userId, isAdmin: stillCfg, note: stillCfg ? 'остаётся админом по конфигу (admins)' : undefined });
      }
      if (req.method === 'GET' && P === '/_prizrak/client/v1/admin/admins') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); if (!isAdminUser(me)) return json(403, { error: 'Только для администратора' });
        return json(200, { ok: true, admins: store.listAdmins(), configured: [...adminSet] });
      }

      // Медиа (StorageManager, лимит размера)
      if (req.method === 'POST' && P === '/_prizrak/client/v1/media/upload') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const { ciphertext, nonce, mime, roomId, dd, peer } = await body(); if (!ciphertext) return json(400, { error: 'Пустой блоб' }); const gt = groupMediaTag(me, roomId, dd, peer); if (gt.error) return json(403, { error: gt.error }); const id = newToken().slice(0, 24); try { storage.put(id, { ciphertext, nonce, mime, ...gt }); } catch (e) { return json(413, { error: e.message }); } return json(200, { ok: true, mediaId: id, ...(gt.rdd ? { driveDays: gt.rdd } : {}) }); }
      // Удаление медиа-блоба (освобождает место). mediaId — секретный токен доступа,
      // сервер его в открытом виде не видит (он в E2E-конверте), поэтому удаление
      // инициирует клиент при удалении сообщения с вложением.
      // 2.1.74: файл переслали в другой чат — сроком исходной лички его больше не чистим (иначе пересланное пропадёт).
      if (req.method === 'POST' && P === '/_prizrak/client/v1/media/keep') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const b = await body(); const ids = Array.isArray(b.mediaIds) ? b.mediaIds.slice(0, 200) : []; let n = 0; for (const id of ids) { const mt = storage.metaOf(String(id)); if (mt && mt.dm && mt.dm.includes(me) && storage.keep(String(id))) n++; } return json(200, { ok: true, kept: n }); }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/media/delete') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const b = await body(); const ids = Array.isArray(b.mediaIds) ? b.mediaIds : (b.mediaId ? [b.mediaId] : []); if (!ids.length) return json(400, { error: 'Нужен mediaId' }); const n = purgeMedia(ids.map(String)); return json(200, { ok: true, removed: Array.isArray(b.mediaIds) ? n : n > 0 }); }
      // ИЗБРАННОЕ: собственная копия медиа. Сохранённое в Избранное вложение ссылалось на ТОТ ЖЕ блоб, что и
      // сообщение в чате → удаление чата (PURGE 2.0 / автоудаление, в т.ч. собеседником) стирало блоб и у Избранного.
      // Копия под новым id (ключ E2E тот же, id — новый секрет) живёт независимо от исходного сообщения.
      if (req.method === 'POST' && P === '/_prizrak/client/v1/media/copy') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const { id, origin } = await body(); if (!id || typeof id !== 'string') return json(400, { error: 'Нужен id' });
        try { await hotMedia(id); } catch (e) { return json(503, { error: e.message }); }
        let m = storage.getRaw(id);
        if (!m && origin && origin !== domain) m = await pullFederatedMedia(String(id), String(origin));
        if (!m) return json(404, { error: 'Медиа не найдено' });
        const nid = newToken().slice(0, 24);
        try { storage.putRaw(nid, m.buffer, { nonce: m.nonce || '', mime: (m.mime || '') }); } catch (e) { return json(413, { error: e.message }); }
        return json(200, { ok: true, mediaId: nid, bytes: m.buffer.length });
      }
      // Запустить перенос блоба на сервер получателя в ФОНЕ (клиент отправителя дёргает
      // сразу после отправки). Возвращаем сразу; прогресс — через media/push-status.
      if (req.method === 'POST' && P === '/_prizrak/client/v1/media/federate') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const { mediaId, toDomain } = await body(); if (!mediaId || !toDomain) return json(400, { error: 'нужны mediaId и toDomain' });
        if (isOurDomain(toDomain)) return json(200, { ok: true, local: true });
        startPush(String(toDomain), String(mediaId));
        return json(200, { ok: true, started: true });
      }
      // Прогресс переноса на сервер получателя (у отправителя): { sent, total, done, ok }.
      if (req.method === 'GET' && P === '/_prizrak/client/v1/media/push-status') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const p = pushProgress.get(url.searchParams.get('mediaId')); return json(200, p || { done: true, unknown: true });
      }
      if (req.method === 'GET' && P === '/_prizrak/client/v1/media/get') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); const id = url.searchParams.get('id'); const origin = url.searchParams.get('origin'); try { await hotMedia(id); } catch (e) { return json(503, { error: e.message }); } let m = storage.get(id); if (!m && origin && origin !== domain) { const raw = await pullFederatedMedia(id, origin); if (raw) m = { ciphertext: raw.buffer.toString('hex'), nonce: raw.nonce, mime: '' }; } return m ? json(200, m) : json(404, { error: 'Медиа не найдено' }); }

      // ── Чанковая загрузка больших файлов (обходит лимит JSON, даёт прогресс) ──
      if (req.method === 'POST' && P === '/_prizrak/client/v1/media/chunk') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const uploadId = String(url.searchParams.get('uploadId') || '').replace(/[^a-f0-9]/gi, '');
        if (!uploadId) return json(400, { error: 'Нет uploadId' });
        const buf = await rawBody(16 * 1024 * 1024); // до 16МБ на фрагмент
        // Волна 2: mode=at — часть по смещению (параллельная загрузка); без него — как раньше, дописываем в хвост.
        const atOff = url.searchParams.get('mode') === 'at' ? Number(url.searchParams.get('off') || 0) : -1;
        try { if (atOff >= 0) storage.writeChunkAt(uploadId, atOff, buf); else storage.appendChunk(uploadId, buf); } catch (e) { return json(500, { error: e.message }); }
        return json(200, { ok: true, received: storage.tmpSize(uploadId) });
      }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/media/finish') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const { uploadId, nonce, mime, roomId, dd, size, peer } = await body();
        const uid = String(uploadId || '').replace(/[^a-f0-9]/gi, '');
        if (size > 0 && storage.tmpSize(uid) !== Number(size)) { storage.abortUpload(uid); return json(400, { error: `Собрано ${storage.tmpSize(uid)} байт из ${size}` }); } // волна 2: части по смещению — проверяем, что сошлось
        const gt = groupMediaTag(me, roomId, dd, peer); if (gt.error) { storage.abortUpload(uid); return json(403, { error: gt.error }); }
        const id = newToken().slice(0, 24);
        try { storage.finishUpload(id, uid, { nonce, mime, ...gt }); } catch (e) { storage.abortUpload(uid); return json(413, { error: e.message }); }
        return json(200, { ok: true, mediaId: id, ...(gt.rdd ? { driveDays: gt.rdd } : {}) });
      }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/media/abort') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        storage.abortUpload(String((await body()).uploadId || '').replace(/[^a-f0-9]/gi, ''));
        return json(200, { ok: true });
      }
      // Сырой шифртекст (octet-stream) — для скачивания больших файлов без hex-раздувания.
      // Есть ли блоб на НАШЕМ сервере? Нет — тянем с origin (файл целиком оказывается
      // у получателя, ПОСЛЕ чего клиент шлёт квитанции доставки/прочтения).
      if (req.method === 'GET' && P === '/_prizrak/client/v1/media/head') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const id = url.searchParams.get('id'); const origin = url.searchParams.get('origin');
        if (storage.has(id)) return json(200, { present: true });
        const rp = recvProgress.get(id);
        if (rp) return json(200, { present: false, received: rp.received, total: rp.total }); // идёт push от отправителя
        // НЕ тянем сами здесь (иначе гонка с входящим push за один и тот же блоб).
        // Если push так и не придёт — файл подтянется при ручном скачивании (media/raw).
        return json(200, { present: false });
      }
      // Есть ли блоб (для уборки «недоступных» файлов в Избранном): локально или у сервера-источника (HEAD-запрос без переноса).
      if (req.method === 'GET' && P === '/_prizrak/client/v1/media/has') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const id = url.searchParams.get('id') || ''; const origin = url.searchParams.get('origin');
        if (storage.has(id)) return json(200, { ok: true, has: true, local: true });
        if (origin && origin !== domain) { try { const base = await resolveBaseUrl(origin); const r = await fetch(`${base}/_prizrak/federation/v1/media-has?id=${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(8000) }); if (r.ok) { const j = await r.json().catch(() => ({})); return json(200, { ok: true, has: !!j.has, local: false }); } } catch {} return json(200, { ok: true, has: false, unknown: true }); }
        return json(200, { ok: true, has: false });
      }
      if (req.method === 'GET' && P === '/_prizrak/federation/v1/media-has') return json(200, { has: storage.has(url.searchParams.get('id') || '') });
      if ((req.method === 'GET' || req.method === 'HEAD') && P === '/_prizrak/client/v1/media/raw') { // волна 2: HEAD — размер и accept-ranges без тела
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' });
        const id = url.searchParams.get('id'); const origin = url.searchParams.get('origin');
        try { await hotMedia(id); } catch (e) { return json(503, { error: e.message }); }
        // Волна 2: локальный блоб отдаём ПОТОКОМ с диска (и по Range) — раньше 500-мегабайтное видео целиком читалось в память на каждый запрос.
        { const lp = storage.pathOf(id); let lsz = 0; try { lsz = lp ? statSync(lp).size : 0; } catch {}
          if (lp && lsz >= 0 && existsSync(lp)) {
            const mt = storage.metaOf(id) || {}; const rng = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
            let a = 0, b = lsz - 1, code = 200;
            if (rng && (rng[1] || rng[2])) { a = rng[1] ? Number(rng[1]) : Math.max(0, lsz - Number(rng[2])); b = rng[1] && rng[2] ? Math.min(Number(rng[2]), lsz - 1) : lsz - 1; if (!(a >= 0) || a >= lsz || b < a) { res.writeHead(416, { 'content-range': `bytes */${lsz}` }); res.end(); return; } code = 206; }
            const len = b - a + 1;
            res.writeHead(code, { 'content-type': 'application/octet-stream', 'content-length': len, 'accept-ranges': 'bytes', 'x-nonce': mt.nonce || '', 'access-control-allow-origin': '*', ...(code === 206 ? { 'content-range': `bytes ${a}-${b}/${lsz}` } : {}) });
            if (req.method === 'HEAD' || len === 0) { res.end(); return; }
            const rs = createReadStream(lp, { start: a, end: b }); rs.on('error', () => { try { res.destroy(); } catch {} }); rs.pipe(res); return;
          } }
        let m = storage.getRaw(id);
        if (!m && origin && origin !== domain) m = await pullFederatedMedia(id, origin); // блоб на сервере отправителя — тянем оттуда
        if (!m) return json(404, { error: 'Медиа не найдено' });
        // Волна 2 (26.09): Range — плеер/просмотрщик читает только нужные сегменты (блоб v2), докачка с места обрыва.
        const total = m.buffer.length; const rng = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
        if (rng && (rng[1] || rng[2])) {
          let a = rng[1] ? Number(rng[1]) : Math.max(0, total - Number(rng[2])), b = rng[1] && rng[2] ? Number(rng[2]) : total - 1;
          if (!(a >= 0) || a >= total) { res.writeHead(416, { 'content-range': `bytes */${total}` }); res.end(); return; }
          b = Math.min(b, total - 1);
          res.writeHead(206, { 'content-type': 'application/octet-stream', 'content-length': b - a + 1, 'content-range': `bytes ${a}-${b}/${total}`, 'accept-ranges': 'bytes', 'x-nonce': m.nonce || '', 'access-control-allow-origin': '*' });
          res.end(m.buffer.subarray(a, b + 1)); return;
        }
        // Content-Length обязателен — по нему клиент считает % скачивания (кольцо прогресса).
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': total, 'accept-ranges': 'bytes', 'x-nonce': m.nonce || '', 'access-control-allow-origin': '*' });
        res.end(req.method === 'HEAD' ? undefined : m.buffer); return;
      }
      // Федеративная отдача блоба другому серверу (ciphertext — расшифровать без E2E-ключа нельзя).
      // 21.09: превью комнаты для сайта/приложений по ссылке-приглашению — название, тип, число участников (без
      // списка участников и без токена). Частная комната с токеном ссылки — только при верном токене.
      if (req.method === 'GET' && P === '/_prizrak/federation/v1/rooms/preview') {
        const { roomId: rid, joinToken } = splitJoin(url.searchParams.get('roomId') || '');
        const room = store.getRoom(rid);
        const cors = { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'cache-control': 'no-store' };
        if (!room) { res.writeHead(404, cors); res.end(JSON.stringify({ error: 'Комната не найдена' })); return; }
        if (room.privacy !== 'public' && room.joinSecret && room.joinSecret !== joinToken) { res.writeHead(403, cors); res.end(JSON.stringify({ error: 'invite-only' })); return; }
        const cnt = room.type === 'channel' ? (room.subscribers || []).length : (room.members || []).length;
        res.writeHead(200, cors); res.end(JSON.stringify({ id: room.id, type: room.type, name: displayRoomName(room), description: String(room.description || '').slice(0, 200), members: cnt, privacy: room.privacy === 'public' ? 'public' : 'private' })); return;
      }
      // 2.1.75 (00o): пачкой — для счётчика «в сети» в группах с участниками с разных серверов (до 500 id за раз).
      if (req.method === 'POST' && P === '/_prizrak/federation/v1/presence-batch') { const b = await body(); const ids = Array.isArray(b && b.userIds) ? b.userIds.slice(0, 500) : []; const out = {}; for (const u of ids) if (typeof u === 'string' && isLocal(u)) out[u] = { online: !!presenceView(u).online }; return json(200, { presence: out }); }
      if (req.method === 'GET' && P === '/_prizrak/federation/v1/presence') { const userId = url.searchParams.get('userId') || ''; return json(200, isLocal(userId) ? { userId, ...presenceView(userId) } : { userId, online: false, lastSeen: 0, unknown: true }); }
      if (req.method === 'GET' && P === '/_prizrak/federation/v1/media') {
        try { await hotMedia(url.searchParams.get('id')); } catch (e) { return json(503, { error: e.message }); }
        const m = storage.getRaw(url.searchParams.get('id'));
        if (!m) return json(404, { error: 'нет медиа' });
        const mt = storage.metaOf(url.searchParams.get('id')) || {};
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': m.buffer.length, 'x-nonce': m.nonce || '', ...(mt.rdd ? { 'x-drive-days': String(groupDaysFor(mt)), ...(mt.room ? { 'x-room': mt.room } : {}) } : {}), ...(mt.dm ? { 'x-dm': mt.dm.join(' ') } : {}) }); // 2.1.74: метка лички — копия у получателя чистится его сервером по тому же сроку
        res.end(m.buffer); return;
      }

      // Админ: хранилище и ретеншн
      // 21.09: панель администратора в приложении — сведения о сервере, принудительная проверка обновлений, зеркало.
      const adminUpdateInfo = () => {
        if (!cfg.autoupdate || !overrides.__standalone) return { enabled: false, reason: overrides.__standalone ? 'off' : 'app' };
        if (!autoUpd) return { enabled: false, reason: 'layout' };
        const st = autoUpd.state;
        return { enabled: true, mirror: autoUpd.getMirror(), mirrors: autoUpd.mirrors(), lastCheck: st.lastCheck || 0, lastResult: st.lastResult || null, nextCheck: st.nextAt || 0, busy: !!st.busy, pendingVersion: st.pendingVersion || null };
      };
      const adminInfo = () => ({
        domain, version: VERSION, startedAt, uptimeSec: Math.floor((Date.now() - startedAt) / 1000), node: process.version, platform: `${process.platform}/${process.arch}`,
        accounts: store.countAccounts(), rooms: (() => { try { return store.allRooms().length; } catch { return 0; } })(), online: (() => { try { return live.size; } catch { return 0; } })(),
        retention: cfg.historyRetention, retentions: RETENTION_NAMES, storage: storage.stats(), update: adminUpdateInfo(), tier: coldTier.state(),
        cluster: cluster.status(),
        domains,
        clusterConfig: (() => { const cl = (cfg.cluster || {}); const d = cl.dns || {}; return { enabled: !!cl.enabled, domain: cl.domain || '', nodes: cl.nodes || cl.peers || [], selfIp: cl.selfIp || '', port: cl.port || 443, region: cl.region || '', rf: cl.rf || 2, nodeId: cl.nodeId || '', dns: { enabled: !!d.enabled, provider: d.provider || 'cloudflare', zone: d.zone || '', record: d.record || '', downSeconds: d.downSeconds || 300, tokenSet: !!d.token } }; })(),
        udp: { ...(adminCfg.udp || { mode: 'auto' }), autoHost: _udpAutoHost, resolved: udpClientCfgSync(),   // 2.1.25: адрес UDP; 2.1.92: флот нод
          nodes: udpAliveNodes().map((n) => ({ id: udpNodeId(n.host, n.rzPort, n.relayPort), host: n.host, rzPort: n.rzPort, relayPort: n.relayPort, country: n.country || '', version: n.version || '', ip: n.ip || '', agoSec: Math.floor((Date.now() - n.lastSeen) / 1000), upSec: Math.floor((Date.now() - n.firstSeen) / 1000) })) },
      });
      if (req.method === 'POST' && P === '/_prizrak/cluster/msg') { if (!cluster.enabled) return json(404, { error: 'cluster off' }); const r = cluster.handleNodeMessage((await rawBody()).toString()); return json(r.ok ? 200 : 400, r); }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/admin/domains') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); if (!isAdminUser(me)) return json(403, { error: 'Только для администратора' });
        const b = await body(); let list = b && b.domains;
        if (typeof list === 'string') list = list.split(/[\n,\s]+/);
        if (!Array.isArray(list)) return json(400, { error: 'нужен массив domains' });
        list = list.map((d) => String(d).trim().toLowerCase()).filter((d) => /^[a-z0-9.-]{1,253}$/.test(d));
        if (!list.includes(domain)) list = [domain, ...list];
        adminCfg.domains = list; saveAdminCfg();
        return json(200, { ok: true, domains: list, restartRequired: true });
      }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/admin/cluster') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); if (!isAdminUser(me)) return json(403, { error: 'Только для администратора' });
        const b = await body(); const next = { ...(adminCfg.cluster || {}) };
        const toList = (v) => Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : String(v || '').split(/[\n,\s]+/).map((x) => x.trim()).filter(Boolean);
        if (typeof b.enabled === 'boolean') next.enabled = b.enabled;
        if (typeof b.domain === 'string') next.domain = b.domain.trim().toLowerCase();
        if (b.nodes != null) next.nodes = toList(b.nodes); else if (b.peers != null) next.nodes = toList(b.peers);
        if (typeof b.selfIp === 'string') next.selfIp = b.selfIp.trim();
        if (b.port != null) next.port = Math.max(1, Math.min(65535, parseInt(b.port) || 443));
        if (typeof b.nodeId === 'string') next.nodeId = b.nodeId.trim();
        if (typeof b.region === 'string') next.region = b.region.trim();
        if (b.rf != null) next.rf = Math.max(1, Math.min(7, parseInt(b.rf) || 2));
        if (b.dns && typeof b.dns === 'object') {
          const d = { ...(next.dns || {}) };
          if (typeof b.dns.enabled === 'boolean') d.enabled = b.dns.enabled;
          if (typeof b.dns.provider === 'string') d.provider = b.dns.provider.trim() || 'cloudflare';
          if (typeof b.dns.token === 'string' && b.dns.token.length) d.token = b.dns.token.trim(); // пустой — НЕ стираем существующий токен
          if (b.dns.token === null) d.token = '';                                                  // явный сброс токена
          if (typeof b.dns.zone === 'string') d.zone = b.dns.zone.trim();
          if (typeof b.dns.record === 'string') d.record = b.dns.record.trim().toLowerCase();
          if (b.dns.downSeconds != null) d.downSeconds = Math.max(30, Math.min(3600, parseInt(b.dns.downSeconds) || 300));
          next.dns = d;
        }
        adminCfg.cluster = next; saveAdminCfg();
        const safe = { ...next, dns: next.dns ? { ...next.dns, token: undefined, tokenSet: !!next.dns.token } : undefined };
        return json(200, { ok: true, cluster: safe, restartRequired: true }); // применяется при перезапуске сервера
      }
      if (req.method === 'GET' && P === '/_prizrak/client/v1/admin/cluster/dns-peers') { // подтянуть IP-ноды из A-записей домена
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); if (!isAdminUser(me)) return json(403, { error: 'Только для администратора' });
        const dn = ((cfg.cluster && cfg.cluster.domain) || domain || '').trim().toLowerCase();
        try { const dnsp = (await import('node:dns')).promises; const ips = await dnsp.resolve4(dn); return json(200, { domain: dn, ips: Array.from(new Set(ips)) }); }
        catch (e) { return json(200, { domain: dn, ips: [], error: String((e && e.message) || e) }); }
      }
      if (req.method === 'GET' && P === '/_prizrak/client/v1/admin/info') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); if (!isAdminUser(me)) return json(403, { error: 'Только для администратора' }); return json(200, adminInfo()); }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/admin/udp') {   // 2.1.25 (Fox 11.10): адрес UDP для звонков
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); if (!isAdminUser(me)) return json(403, { error: 'Только для администратора' });
        const b = await body(); adminCfg.udp = adminCfg.udp || {};
        if (b.rotateToken) { adminCfg.udp.nodeToken = randomBytes(18).toString('base64url'); }   // 2.1.92: сменить токен нод
        if (b.removeNode) { udpNodes.delete(String(b.removeNode)); }                              // 2.1.92: убрать мёртвую ноду из списка
        if (b.mode != null) {
          const mode = String(b.mode || 'auto');
          if (!['off', 'auto', 'custom'].includes(mode)) return json(400, { error: 'Режим: off, auto или custom' });
          adminCfg.udp.mode = mode; _udpAutoHost = null;   // пересчитать поддомен
        }
        if (b.host != null) adminCfg.udp.host = String(b.host).trim().slice(0, 120).replace(/[^A-Za-z0-9.\-:]/g, '');
        if (b.rzPort != null) { const p0 = Number(b.rzPort); if (p0 >= 1 && p0 <= 65535) adminCfg.udp.rzPort = p0; }
        if (b.relayPort != null) { const p1 = Number(b.relayPort); if (p1 >= 1 && p1 <= 65535) adminCfg.udp.relayPort = p1; }
        // custom без host допустим: адреса дадут зарегистрированные ноды (host — лишь необязательный одиночный адрес).
        saveAdminCfg();
        return json(200, { ok: true, udp: { ...adminCfg.udp, autoHost: _udpAutoHost, resolved: udpClientCfgSync(),
          nodes: udpAliveNodes().map((n) => ({ id: udpNodeId(n.host, n.rzPort, n.relayPort), host: n.host, rzPort: n.rzPort, relayPort: n.relayPort, country: n.country || '', version: n.version || '', ip: n.ip || '', agoSec: Math.floor((Date.now() - n.lastSeen) / 1000), upSec: Math.floor((Date.now() - n.firstSeen) / 1000) })) } });
      }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/admin/update-check') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); if (!isAdminUser(me)) return json(403, { error: 'Только для администратора' });
        if (!autoUpd) return json(409, { error: overrides.__standalone ? 'Автообновление на этом сервере выключено (autoupdate в конфиге)' : 'Обновлениями управляет приложение Prizrak-Server — проверьте их в нём' });
        const r = await autoUpd.checkNow(); return json(200, { ...r, update: adminUpdateInfo() });
      }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/admin/update-mirror') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); if (!isAdminUser(me)) return json(403, { error: 'Только для администратора' });
        const { mirror } = await body(); const m = String(mirror || 'auto');
        if (!['auto', 'download', 'ru', 'world'].includes(m)) return json(400, { error: 'Неизвестное зеркало' });
        adminCfg.updateMirror = m; saveAdminCfg();
        return json(200, { ok: true, mirror: m, update: adminUpdateInfo() });
      }
      // 21.09: холодное хранилище (Prizrak-Drive за homeserver'ом) и свои диски — панель администратора.
      // 2.1.82: копии базы — состояние, ключ копий (сохранить!), «сделать сейчас».
      if (P === '/_prizrak/client/v1/admin/backups' || P === '/_prizrak/client/v1/admin/backups/run') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); if (!isAdminUser(me)) return json(403, { error: 'Только для администратора' });
        if (req.method === 'GET' && P === '/_prizrak/client/v1/admin/backups') return json(200, { ok: true, ...backups.state() });
        if (req.method === 'POST' && P === '/_prizrak/client/v1/admin/backups/run') { const b = await body(); const r = await backups.run({ drive: b && b.drive === true ? true : (b && b.drive === false ? false : null) }); return json(200, { ...r, state: backups.state() }); }
      }
      // 2.1.82: журнал удалений (кто, что, когда; без содержимого) — для администратора.
      if (req.method === 'GET' && P === '/_prizrak/client/v1/admin/deletions') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); if (!isAdminUser(me)) return json(403, { error: 'Только для администратора' }); return json(200, { items: store.delLog(Number(url.searchParams.get('limit')) || 200, { before: Number(url.searchParams.get('before')) || 0 }) }); }
      if (P === '/_prizrak/client/v1/admin/tier' || P === '/_prizrak/client/v1/admin/tier/run' || P === '/_prizrak/client/v1/admin/drives') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); if (!isAdminUser(me)) return json(403, { error: 'Только для администратора' });
        if (req.method === 'GET' && P === '/_prizrak/client/v1/admin/tier') return json(200, { ok: true, tier: coldTier.state(), days: COLD_DAYS, drives: await coldTier.drivesStatus() });
        if (req.method === 'POST' && P === '/_prizrak/client/v1/admin/tier') {
          const b = await body();
          if (b.days != null) { const d = Number(b.days); if (!COLD_DAYS.includes(d)) return json(400, { error: 'Порог: 0 (выкл), 1, 3, 5, 7, 14 или 30 дней' }); adminCfg.tier.days = d; }
          if (b.minKb != null) { const k = Number(b.minKb); if (!(k >= 16 && k <= 65536)) return json(400, { error: 'Минимальный размер: от 16 КБ до 64 МБ' }); adminCfg.tier.minKb = k; }
          if (b.groupHours != null) { const h = Number(b.groupHours); if (!GROUP_HOURS.includes(h)) return json(400, { error: 'Медиа групп → Drive: 1, 3, 6, 12 или 24 часа' }); adminCfg.tier.groupHours = h; } // 2.1.81 (G6)
          if (b.cacheHours != null) { const h = Number(b.cacheHours); if (!CACHE_HOURS.includes(h)) return json(400, { error: 'Кеш: 1, 3, 6, 12, 24 или 48 часов' }); adminCfg.tier.cacheHours = h; }
          saveAdminCfg(); return json(200, { ok: true, tier: coldTier.state() });
        }
        if (req.method === 'POST' && P === '/_prizrak/client/v1/admin/tier/run') { const r = await coldTier.run({ force: true }); return json(200, { ok: true, ...r, tier: coldTier.state() }); }
        if (req.method === 'GET' && P === '/_prizrak/client/v1/admin/drives') return json(200, { ok: true, drives: await coldTier.drivesStatus() });
        if (req.method === 'POST' && P === '/_prizrak/client/v1/admin/drives') {
          const b = await body(); const list = adminCfg.tier.drives || (adminCfg.tier.drives = []);
          if (b.check) { const id = String(b.check).trim().toLowerCase(); if (!/^[0-9a-f]{64}$/.test(id)) return json(400, { error: 'ID диска — 64 шестнадцатеричных символа (строка «ID этого диска» в приложении Prizrak-Drive)' }); return json(200, { ok: true, ...(await coldTier.checkDrive(id)) }); }
          if (b.add && b.add.id) {
            const id = String(b.add.id).trim().toLowerCase(); if (!/^[0-9a-f]{64}$/.test(id)) return json(400, { error: 'ID узла или диска — 64 шестнадцатеричных символа (см. приложение Prizrak-Drive / страницу узла)' });
            if (list.some((d) => d.id === id)) return json(409, { error: 'Этот диск уже добавлен' });
            if (list.length >= 16) return json(400, { error: 'Не больше 16 дисков' });
            list.push({ id, label: String(b.add.label || '').trim().slice(0, 60), addedAt: Date.now() }); coldTier._pinCache.delete(id);
          } else if (b.remove) { const id = String(b.remove).trim().toLowerCase(); const i = list.findIndex((d) => d.id === id); if (i < 0) return json(404, { error: 'Такого диска нет' }); list.splice(i, 1); coldTier.pinClear(id); }
          else if (b.label && b.label.id) { const d = list.find((x) => x.id === String(b.label.id).toLowerCase()); if (d) d.label = String(b.label.label || '').trim().slice(0, 60); }
          else return json(400, { error: 'Нужно add | remove | label' });
          saveAdminCfg(); return json(200, { ok: true, drives: await coldTier.drivesStatus() });
        }
      }
      if (req.method === 'GET' && P === '/_prizrak/client/v1/admin/storage') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); if (!isAdminUser(me)) return json(403, { error: 'Только для администратора' }); return json(200, { retention: cfg.historyRetention, storage: storage.stats() }); }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/admin/storage') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }); if (!isAdminUser(me)) return json(403, { error: 'Только для администратора' });
        const { retention, addPath, maxBytes } = await body();
        if (retention) { if (!isValidRetention(retention)) return json(400, { error: 'Недопустимый срок' }); cfg.historyRetention = retention; adminCfg.historyRetention = retention; }
        if (addPath) { const dir = String(addPath).trim(); if (!isAbsolute(dir)) return json(400, { error: 'Путь должен быть абсолютным' }); try { storage.addPath(dir); } catch (e) { return json(400, { error: 'Не удалось создать каталог: ' + e.message }); } adminCfg.storagePaths = [...new Set([...(adminCfg.storagePaths || []), dir])]; }
        if (maxBytes) { const n = Number(maxBytes); if (!(n >= 64 * 1048576)) return json(400, { error: 'Лимит не меньше 64 МБ' }); storage.setMaxBytes(n); adminCfg.storageMaxBytes = n; }
        saveAdminCfg();
        const pruned = pruneAll();
        return json(200, { ok: true, retention: cfg.historyRetention, storage: storage.stats(), pruned });
      }

      // Федерация
      // Верификация: сервер-инициатор подтверждает, что разрушительная операция действительно его (см. fedRegister).
      if (req.method === 'GET' && P === '/_prizrak/federation/v1/verify') { const id = url.searchParams.get('id') || ''; const r = id ? store.fedPendingGet(id) : null; return json(200, r ? { ok: true, path: r.path, hash: r.hash } : { ok: false }); }
      if (req.method === 'POST' && P === '/_prizrak/federation/v1/dm-retention') {
        const b = await body(); const to = b && b.to; const from = b && b.from;
        if (!to || !isLocal(to) || !from) return json(400, { error: 'Не тот сервер' });
        if (!(await fedVerified(req, P, b))) return json(403, { error: 'Операция не подтверждена сервером отправителя' });
        const ttl = b.ttl || ''; if (ttl && !isValidRetention(ttl)) return json(400, { error: 'Недопустимый срок' });
        const r = store.setDmRetention(to, from, { ttl, owner: from, at: Number(b.at) || Date.now() });
        return json(r.ok ? 200 : 409, r.ok ? { ok: true } : { error: 'владелец другой', current: r.current });
      }
      // Зеркало указателя на бэкап Избранного: принимаем от домашнего сервера пользователя (origin = домен пользователя),
      // отдаём любому, кто предъявит token (capability из ключа Drive — есть только у владельца сида).
      if (req.method === 'POST' && P === '/_prizrak/federation/v1/drive-manifest-mirror') {
        const b = await body(); const user = b && b.user; if (!user || !b.pointer || !b.pointer.id || !b.token) return json(400, { error: 'нужны user, pointer, token' });
        const origin = req._fedOrigin; if (!origin || origin !== domainOf(user)) return json(403, { error: 'не домашний сервер пользователя' });
        const ok = store.putDriveMirror(user, b.slot || 'fav', b.pointer, String(b.token), Number(b.at) || Date.now());
        return json(200, { ok, mirrored: true });
      }
      if (req.method === 'GET' && P === '/_prizrak/federation/v1/drive-manifest-mirror') {
        const user = url.searchParams.get('user') || ''; const slot = url.searchParams.get('slot') || 'fav'; const token = url.searchParams.get('token') || '';
        const r = user && token ? store.getDriveMirror(user, slot) : null;
        if (!r || !r.token || r.token.length !== token.length || !timingSafeEqual(Buffer.from(r.token), Buffer.from(token))) return json(404, { error: 'нет' });
        return json(200, { ok: true, pointer: r.pointer, at: r.at });
      }
      if (req.method === 'POST' && P === '/_prizrak/federation/v1/media-purge') {
        const b = await body(); const to = b && b.to; const ids = (b && Array.isArray(b.mediaIds)) ? b.mediaIds.filter((x) => typeof x === 'string') : [];
        if (!to || !isLocal(to)) return json(400, { error: 'Не тот сервер' });
        return json(200, { ok: true, removed: purgeMedia(ids) }); // mediaId — секретная capability: знаешь id → вправе стереть
      }
      if (req.method === 'POST' && P === '/_prizrak/federation/v1/conv-purge') {
        const b = await body(); const to = b && b.to; const from = b && b.from; const msgIds = (b && Array.isArray(b.msgIds)) ? b.msgIds.filter((x) => typeof x === 'string').slice(0, 20000) : [];
        const mediaIds = (b && Array.isArray(b.mediaIds)) ? b.mediaIds.filter((x) => typeof x === 'string').slice(0, 5000) : [];
        if (!to || !isLocal(to)) return json(400, { error: 'Не тот сервер' });
        if (!(await fedVerified(req, P, b))) return json(403, { error: 'Операция не подтверждена сервером отправителя' });
        purgeLocal(to, from, msgIds, mediaIds);
        return json(200, { ok: true });
      }
      if (req.method === 'GET' && P === '/_prizrak/federation/v1/media-policy') {
        const to = url.searchParams.get('to') || ''; const from = url.searchParams.get('from') || '';
        if (!isLocal(to)) return json(404, { error: 'не наш пользователь' });
        return json(200, { allow: mediaPolicyFor(to, /^[^:\s]+:[^:\s]+$/.test(from) ? from : null) });
      }
      if (req.method === 'GET' && P === '/_prizrak/federation/v1/delivery-gaps') {
        const to = url.searchParams.get('to') || '';
        const ids = (url.searchParams.get('msgIds') || '').split(',').map((x) => x.trim()).filter(Boolean).slice(0, 500);
        if (!isLocal(to)) return json(404, { error: 'не наш пользователь' });
        const fromQ = url.searchParams.get('from') || ''; const fromOk = /^[^:\s]+:[^:\s]+$/.test(fromQ) && !isLocal(fromQ) ? fromQ : null; // спрашивает сервер отправителя; сверка — по автору сообщения
        return json(200, localGaps(to, ids, fromOk));
      }
      if (req.method === 'POST' && P === '/_prizrak/federation/v1/send') {
        const e = await body(); if (!isLocal(e.to)) return json(400, { error: 'Получатель не на этом сервере' });
        if (!fedFromOk(req, e.from, e.roomId)) return json(403, { error: 'Отправитель не с сервера-подписанта' });
        { const g = recipientGone(e.to); if (g) return json(goneStatus(g), goneBody(e.to, g)); } // 2.1.66: не храним «никому», отправителю — честный ответ
        const isNew = deliverLocal(e);
        // Подтверждаем отправителю (на его сервер), что сообщение дошло до НАШЕГО сервера
        // → у него загорается вторая серая галочка ✓✓. Работает и для отложенной доставки из очереди.
        if (isNew && !e.roomId && e.from && e.msgId) routeReceipt({ to: e.from, from: e.to, msgIds: [e.msgId], status: 'server' });
        return json(200, { ok: true, delivered: e.to });
      }
      if (req.method === 'POST' && P === '/_prizrak/federation/v1/receipt') { const r = await body(); if (!isLocal(r.to)) return json(400, { error: 'Не тот сервер' }); if (!fedFromOk(req, r.from)) return json(403, { error: 'Отправитель не с сервера-подписанта' }); { const g = recipientGone(r.to); if (g) return json(goneStatus(g), goneBody(r.to, g)); } deliverReceipt(r); return json(200, { ok: true }); }
      if (req.method === 'POST' && P === '/_prizrak/federation/v1/invite') { const { userId, room } = await body(); if (!isLocal(userId)) return json(400, { error: 'Не тот сервер' }); if (!room || typeof room !== 'object' || !fedFromOk(req, null, room.id)) return json(403, { error: 'Приглашение не от сервера комнаты' }); deliverInvite(userId, room); return json(200, { ok: true }); }
      if (req.method === 'POST' && P === '/_prizrak/federation/v1/delete') { const b = await body(); const { to, msgId, roomId } = b; if (!isLocal(to)) return json(400, { error: 'Не тот сервер' }); if (!(await fedVerified(req, P, b))) return json(403, { error: 'Операция не подтверждена сервером отправителя' }); try { store.markPurged(to, [msgId]); } catch {} deliverDeletion(to, msgId, roomId); return json(200, { ok: true }); }
      if (req.method === 'POST' && P === '/_prizrak/federation/v1/edit') { const e = await body(); if (!isLocal(e.to)) return json(400, { error: 'Получатель не на этом сервере' }); if (!fedFromOk(req, e.from, e.roomId)) return json(403, { error: 'Отправитель не с сервера-подписанта' }); { const g = recipientGone(e.to); if (g) return json(goneStatus(g), goneBody(e.to, g)); } editLocal(e); return json(200, { ok: true }); }
      if (req.method === 'POST' && P === '/_prizrak/federation/v1/delete-request') { const b = await body(); const { msgId, from } = b; if (!(await fedVerified(req, P, b))) return json(403, { error: 'Операция не подтверждена сервером отправителя' }); const r = performDelete(msgId, from); return json(r.code === 403 ? 403 : 200, r.code === 403 ? { error: 'нет прав' } : { ok: true }); }
      // Приём медиа-блоба с сервера отправителя (push). Пишем потоком в хранилище.
      if (req.method === 'POST' && P === '/_prizrak/federation/v1/media-recv') { const id = url.searchParams.get('id'); const nonce = req.headers['x-nonce'] || ''; if (!id) return json(400, { error: 'нужен id' }); if (storage.has(id)) return json(200, { ok: true, already: true }); try { await storage.putStream(id, req, { nonce }); } catch (e) { return json(413, { error: e.message }); } return json(200, { ok: true }); }
      // Чанковый приём блоба (для прогресса на обеих сторонах).
      if (req.method === 'POST' && P === '/_prizrak/federation/v1/media-recv-init') { const id = url.searchParams.get('id'); if (!id) return json(400, { error: 'нужен id' }); try { storage.abortUpload(id); } catch {} recvProgress.set(id, { received: 0, total: Number(url.searchParams.get('total') || 0) }); return json(200, { ok: true }); }
      if (req.method === 'POST' && P === '/_prizrak/federation/v1/media-recv-chunk') { const id = url.searchParams.get('id'); if (!id) return json(400, { error: 'нужен id' }); const buf = await rawBody(4 * 1024 * 1024); storage.appendChunk(id, buf); const p = recvProgress.get(id) || { received: 0, total: Number(req.headers['x-total'] || 0) }; p.received += buf.length; if (req.headers['x-total']) p.total = Number(req.headers['x-total']); recvProgress.set(id, p); return json(200, { ok: true, received: p.received }); }
      if (req.method === 'POST' && P === '/_prizrak/federation/v1/media-recv-fin') { const id = url.searchParams.get('id'); const nonce = url.searchParams.get('nonce') || ''; if (!id) return json(400, { error: 'нужен id' }); try { storage.finishUpload(id, id, { nonce, mime: '', rdd: url.searchParams.get('rdd') || 0, room: url.searchParams.get('room') || null }); } catch (e) { recvProgress.delete(id); return json(413, { error: e.message }); } recvProgress.delete(id); return json(200, { ok: true }); }
      if (req.method === 'GET' && P === '/_prizrak/federation/v1/bundle') { const uid = url.searchParams.get('userId'); const g = recipientGone(uid); if (g) return json(goneStatus(g), goneBody(uid, g)); const u = store.getUser(uid); return u ? json(200, u.publicBundle) : json(404, { error: 'Пользователь не найден', code: 'no-keys' }); }
      // 2.1.68: наследство по федерации — снимок «обязанности» доверенному лицу и его ответы серверу владельца.
      if (req.method === 'POST' && P === '/_prizrak/federation/v1/legacy-evt') {
        const b = await body(); if (!b || !isLocal(b.to) || typeof b.owner !== 'string') return json(400, { error: 'Не тот сервер' });
        if (!fedFromOk(req, b.owner)) return json(403, { error: 'Владелец не с сервера-подписанта' });
        if (recipientGone(b.to)) return json(410, { error: 'Нет такого пользователя', code: 'user-deleted' });
        const duty = b.duty && typeof b.duty === 'object' ? { ...b.duty, owner: b.owner } : { owner: b.owner };
        if (b.ev === 'removed') store.delDuty(b.to, b.owner); else store.putDuty(b.to, b.owner, duty);
        legacyEvLocal(b.to, { ev: String(b.ev || 'update'), owner: b.owner, duty, ...(b.adminNote ? { adminNote: b.adminNote } : {}), ...(b.why ? { why: b.why } : {}) });
        return json(200, { ok: true });
      }
      if (req.method === 'POST' && P === '/_prizrak/federation/v1/legacy-respond') {
        const b = await body(); if (!b || typeof b.from !== 'string' || typeof b.owner !== 'string') return json(400, { error: 'Неверный запрос' });
        if (!fedFromOk(req, b.from)) return json(403, { error: 'Отправитель не с сервера-подписанта' });
        if (b.action === 'sealed') { const t = legacySealedFromTomb(b.owner, b.from); if (t) return json(200, t); }
        const r = await legacyRespond(b.owner, b.from, String(b.action || ''), { diedOn: b.diedOn || null }); return json(r.status, r.data);
      }
      if (req.method === 'POST' && P === '/_prizrak/federation/v1/peer-states') { const { userIds } = await body(); const out = {}; for (const u of (Array.isArray(userIds) ? userIds : []).slice(0, 300)) { if (typeof u !== 'string' || !isLocal(u)) continue; const g = recipientGone(u); out[u] = g ? goneInfo(u, g) : { state: 'ok' }; } return json(200, { states: out }); }
      // 2.1.66: состояние адресата (есть / нет / удалён / памятный) — то же, что уже видно по bundle, одним словом.
      if (req.method === 'GET' && P === '/_prizrak/federation/v1/peer-state') { const uid = url.searchParams.get('userId'); if (!isLocal(uid)) return json(400, { error: 'Не тот сервер' }); const g = recipientGone(uid); return json(200, g ? { state: g, ...goneBody(uid, g), error: undefined } : { state: 'ok' }); }
      if (req.method === 'GET' && P === '/_prizrak/federation/v1/devices') { const u = url.searchParams.get('userId'); return json(200, { devices: store.getDevices(u), manifest: devManifestOf(u) }); }
      // Кросс-серверная операция над комнатой: выполняем здесь (комната «дома») от имени me.
      if (req.method === 'POST' && P === '/_prizrak/federation/v1/room-op') {
        const { op, me, ...p } = await body();
        // К1: операция от имени me — только если запрос подписал домашний сервер me, и комната живёт здесь.
        if (!req._fedOrigin || typeof me !== 'string' || domainOf(me) !== req._fedOrigin) return json(403, { error: 'Операция не от сервера пользователя' });
        if (!p.roomId || !isRoomLocal(p.roomId)) return json(404, { error: 'Комната не на этом сервере' });
        if (op === '__diag') { const room = store.getRoom(p.roomId); if (!room) return json(404, { error: 'Комната не найдена' }); if (!canManage(room, me)) return json(403, { error: 'Диагностика доступна владельцу или админу' }); const report = await channelDiag(room, me); return json(200, { report, domain, type: room.type, keyEpoch: room.keyEpoch || 0 }); }
        const r = await roomOp(op, me, p); return json(r.status, r.data);
      }
      // Кросс-серверная доставка события канала (пост/реакция) нашему локальному участнику.
      if (req.method === 'POST' && P === '/_prizrak/federation/v1/channel-evt') { const { to, ev, durable } = await body(); if (!req._fedOrigin || !ev || typeof ev !== 'object' || roomDomainOf(ev.roomId) !== req._fedOrigin) return json(403, { error: 'Событие не от сервера канала' }); if (isLocal(to)) { if (durable && ev && ev.type === 'channel-keyreq') store.pushKeyReq(to, { roomId: ev.roomId, from: ev.from }); notifyEvent(to, ev); if (ev && ev.type === 'channel-post') bumpDelivered(); } return json(200, { ok: true }); }
      if (req.method === 'GET' && P === '/_prizrak/federation/v1/profile') { return json(200, publicProfile(url.searchParams.get('userId'))); }

      return json(404, { error: 'Неизвестный маршрут' });
    } catch (e) { return json(500, { error: e.message }); }
  };

  // WebSocket в noServer-режиме: один WSS обслуживает upgrade на всех портах (C1).
  const wss = new WebSocketServer({ noServer: true });
  // ── Билеты реле (аудит 2026-09-19) ─────────────────────────────────────────
  // Реле звонков (WS /_prizrak/relay и stealth-реле :8810) раньше принимало кого угодно: PSK один на все
  // серверы, callId — любой. Теперь вошедший пользователь берёт билет POST /relay-ticket {callId} =
  // HMAC(секрет сервера, callId) и кладёт его в offer (E2E, собеседник с другого сервера тоже получает).
  // Первый кадр реле — { callId, ticket }. Старые клиенты без билета — до RELAY_STRICT_AT (или сразу при
  // relayAuth: "strict" в конфиге).
  const RELAY_STRICT_AT = Date.parse('2026-11-01T00:00:00Z');
  const relaySecret = (() => { try { let s = store._meta('relaySecret'); if (!s) { s = randomBytes(32).toString('hex'); store._meta('relaySecret', s); } return s; } catch { return randomBytes(32).toString('hex'); } })();
  const relayTicket = (callId) => createHmac('sha256', relaySecret).update('prizrak/relay-ticket/' + String(callId)).digest('hex').slice(0, 32);
  function relayTicketOk(callId, ticket) {
    if (typeof ticket === 'string' && /^[0-9a-f]{32}$/.test(ticket)) { try { return timingSafeEqual(Buffer.from(ticket, 'hex'), Buffer.from(relayTicket(callId), 'hex')); } catch { return false; } }
    return !(cfg.relayAuth === 'strict' || Date.now() >= RELAY_STRICT_AT);
  }
  // ── Медиа-ретранслятор звонков поверх WebSocket (путь /_prizrak/relay) ───────
  // Едет по тому же 443/Cloudflare, что и realtime → origin скрыт, порт 8810 не нужен,
  // на проводе обычный WSS. Пары по callId; форвардим ТОЛЬКО шифртекст (E2E mediaKey).
  const relayWss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
  const relayCalls = new Map(); // callId → Set<ws>
  relayWss.on('connection', (ws) => {
    let callId = null;
    ws.on('message', (data) => {
      if (callId === null) {
        let id = null, ticket = null; try { const j = JSON.parse(data.toString()); id = j.callId; ticket = j.ticket; } catch {}
        if (!id || String(id).length > 64) { try { ws.close(); } catch {} return; }
        if (!relayTicketOk(String(id), ticket)) { try { ws.close(); } catch {} return; } // реле — только по билету своего сервера
        callId = String(id);
        let set = relayCalls.get(callId); if (!set) { set = new Set(); relayCalls.set(callId, set); }
        if (set.size >= 4) { try { ws.close(); } catch {} return; } // анти-абуз: ≤4 плеч на звонок
        set.add(ws);
        return;
      }
      const peers = relayCalls.get(callId);
      if (peers) for (const p of peers) if (p !== ws && p.readyState === 1) { try { p.send(data, { binary: true }); } catch {} }
    });
    ws.on('close', () => { if (callId) { const set = relayCalls.get(callId); if (set) { set.delete(ws); if (!set.size) relayCalls.delete(callId); } } });
    ws.on('error', () => {});
  });
  function handleUpgrade(req, socket, head) {
    let pathname = '/';
    try { pathname = new URL(req.url, `http://${domain}`).pathname; } catch {}
    if (pathname === '/_prizrak/ws') wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    else if (pathname === '/_prizrak/relay') relayWss.handleUpgrade(req, socket, head, (ws) => relayWss.emit('connection', ws, req));
    else socket.destroy();
  }
  wss.on('connection', (ws, req) => {
    const u = new URL(req.url, `http://${domain}`); const rec = store.getToken(u.searchParams.get('token') || '');
    if (!rec) { ws.close(4001, 'нет токена'); return; }
    const userId = rec.userId; const since = Number(u.searchParams.get('since') || 0);
    ws._deviceId = u.searchParams.get('device') || null; // MD2: устройство сокета
    ws._userId = userId;
    if (!live.has(userId)) live.set(userId, new Set());
    live.get(userId).add(ws);
    if (!isPresenceClient(userId)) store.setLastSeen(userId, Date.now()); // онлайн (старые клиенты — по сокету; новые — только по активности)
    ws.isAlive = true; ws.on('pong', () => { ws.isAlive = true; }); // heartbeat: клиент отвечает на ping
    // Волна 1 (26.09): прикладной пинг для клиентов без ws.ping() (React Native): {type:'ping',t} → {type:'pong',t}.
    // Любой кадр от клиента = он жив (как ping_delay_disconnect у Telegram: молчание дольше интервала → сервер рвёт сам).
    ws.on('message', (data) => {
      ws.isAlive = true;
      if (!data || data.length > 256) return;
      let m = null; try { m = JSON.parse(data.toString()); } catch { return; }
      if (m && m.type === 'ping') { try { ws.send(JSON.stringify({ type: 'pong', t: m.t || 0, now: Date.now() })); } catch {} }
    });
    // ДОСТАВКА 2.0 (ack-режим, `&ack=1`): точка отсчёта — СЕРВЕРНЫЙ ack-курсор устройства, а не то,
    // что прислал клиент (берём меньшее из двух: клиент мог откатиться из бэкапа, ack мог не дойти).
    // Всё после ack переотправляется, пока устройство не подтвердит «записал». Легаси-клиент (без
    // ack) — как раньше: since от клиента, очереди двигаются при выдаче (но уже per-device).
    ws._ack = u.searchParams.get('ack') === '1';
    if (ws._ack) store.setAckMode(userId, ws._deviceId);
    const srvAck = ws._ack ? store.getAck(userId, ws._deviceId) : null;
    const from = srvAck == null ? since : Math.min(since, srvAck);
    if (ws._ack && srvAck == null) store.ackDevice(userId, ws._deviceId, since); // первый контакт: база = курсор клиента (свежий вход = head)
    ws.send(JSON.stringify({ type: 'ready', ack: ws._ack ? (srvAck ?? since) : undefined }));
    sendPending(ws, userId, from, true);
    ws.on('close', () => { const s = live.get(userId); if (s) { s.delete(ws); if (!s.size) live.delete(userId); } if (!isPresenceClient(userId)) store.setLastSeen(userId, Date.now()); }); // старый клиент: «был» = закрытие сокета; новые — только по реальной активности
    ws.on('error', () => {});
  });
  // Серверный heartbeat: пингуем клиентов; кто не ответил pong'ом за интервал — мёртв,
  // рвём (освобождаем presence и не копим зомби-сокеты). Также держит соединение живым через NAT.
  const wsHb = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) { try { ws.terminate(); } catch {} continue; }
      ws.isAlive = false; try { ws.ping(); } catch {}
    }
  }, 30000);
  if (wsHb.unref) wsHb.unref();
  wss.on('close', () => { clearInterval(wsHb); clearInterval(repushTimer); });

  // Периодическая очистка по ретеншну
  const pruneTimer = setInterval(pruneAll, 60 * 60 * 1000);
  if (pruneTimer.unref) pruneTimer.unref();
  pruneAll();

  // Дренаж очереди федерации (store-and-forward): повтор доставки на сервера,
  // которые были недоступны, и отбрасывание протухших по federationRetention.
  const outboxTimer = setInterval(() => { drainOutbox().catch(() => {}); }, 20000);
  const delTimer = setInterval(() => { runAccountDeletions().catch(() => {}); try { oauth.prune(); } catch {} }, Math.max(1000, Number(process.env.PRIZRAK_DELETE_TICK_MS) || 10 * 60e3)); // 2.1.67
  if (delTimer.unref) delTimer.unref();
  const legacyTimer = setInterval(() => { runLegacy().catch(() => {}); }, Math.max(1000, Number(process.env.PRIZRAK_LEGACY_TICK_MS) || 3600e3)); // 2.1.68
  if (legacyTimer.unref) legacyTimer.unref();
  if (outboxTimer.unref) outboxTimer.unref();

  // ── Отправка отложенных ──────────────────────────────────────────────────────
  // По времени — просто сравниваем с часами. «Когда появится в сети» — спрашиваем
  // присутствие: для своих мгновенно (presenceOf), для чужих доменов — по федерации,
  // но не чаще раза в минуту на собеседника, иначе получим шторм запросов.
  const SCHED_ONLINE_POLL_MS = 60000;
  const schedPresenceCache = new Map();     // peer → { at, online }
  async function peerOnline(peer) {
    if (!peer) return false;
    if (isLocal(peer)) return presenceOf(peer).online;
    const c = schedPresenceCache.get(peer);
    if (c && Date.now() - c.at < SCHED_ONLINE_POLL_MS) return c.online;
    let online = false;
    try {
      const base = await resolveBaseUrl(domainOf(peer));
      const r = await fetch(`${base}/_prizrak/federation/v1/presence?userId=${encodeURIComponent(peer)}`);
      if (r.ok) online = !!(await r.json()).online;
    } catch {}
    schedPresenceCache.set(peer, { at: Date.now(), online });
    return online;
  }
  async function drainScheduled() {
    const now = Date.now();
    for (const rec of store.dueScheduled(now)) {
      try {
        if (rec.mode === 'online') {
          // Крайний срок: ждать вечно нельзя, по его наступлении отправляем как есть.
          if (now < rec.at && !(await peerOnline(rec.peer))) continue;
        }
        store.bumpScheduled(rec.id);
        // Удаляем ДО отправки: повторная отправка того же msgId хуже, чем неотправка,
        // а при падении между удалением и доставкой клиент увидит, что его нет в списке.
        store.delScheduled(rec.id, rec.userId);
        for (const env of rec.envelopes) { try { const r = await deliver(env); if (r && r.gone) { dlvNotify({ ...env, from: env.from || rec.userId }, 'gone', r.gone); break; } } catch {} } // 2.1.66: адресата нет — отправителю ⚠
      } catch {}
    }
  }
  const schedTimer = setInterval(() => { drainScheduled().catch(() => {}); }, 20000);
  if (schedTimer.unref) schedTimer.unref();

  // Периодически сбрасываем счётчик доставленных в локальную БД (не на каждое сообщение —
  // экономим запись). Учёт локальный и работает даже без отчёта в банк.
  const statsPersistTimer = setInterval(persistDelivered, 30000);
  if (statsPersistTimer.unref) statsPersistTimer.unref();
  if (store.outboxAll().length) drainOutbox().catch(() => {}); // на старте — попробовать доставить накопившееся

  // ── G5: публикация ПУБЛИЧНЫХ групп/каналов в реестр поиска (tech.prizrak.im) ──
  // Только комнаты с privacy='public'; приватные НИКОГДА не публикуются. Сервер
  // переподтверждает записи периодически (TTL в реестре сам чистит умершие).
  const regMembersOf = (r) => new Set([r.owner, ...(r.admins || []), ...(r.members || []), ...(r.subscribers || [])].filter(Boolean)).size;
  async function registryPublishRoom(room, del = false) {
    if (!cfg.registryUrl) return;
    try {
      const signed = makeGroupRecord(serverIdentity, {
        roomId: room.id, domain, name: room.name, description: room.description,
        members: regMembersOf(room), type: room.type, del,
      });
      await fetch(cfg.registryUrl + '/api/' + (del ? 'unpublish' : 'publish'), {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(signed), signal: AbortSignal.timeout(8000),
      });
    } catch {} // реестр недоступен — не мешаем работе сервера, повторим по таймеру
  }
  async function registrySyncAll() {
    if (!cfg.registryUrl) return;
    for (const room of store.allRooms()) {
      if (room.privacy === 'public') await registryPublishRoom(room);
    }
  }
  let registryTimer = null;
  if (cfg.registryUrl) {
    registryTimer = setInterval(() => { registrySyncAll().catch(() => {}); }, 6 * 3600 * 1000);
    if (registryTimer.unref) registryTimer.unref();
    setTimeout(() => { registrySyncAll().catch(() => {}); }, 30000).unref?.();
  }

  // Порт relay для звонков — из relayUrl (stealth://host:port).
  const relayPort = (() => { const m = String(cfg.relayUrl || '').match(/:(\d+)\s*$/); return m ? Number(m[1]) : null; })();

  // C1: список портов. Точечный запуск (тесты передают port) или явный ports —
  // слушаем как указано; иначе — стабильный список из конфига. Занятые/без прав пропускаем.
  let ports;
  if (Array.isArray(overrides.ports)) ports = overrides.ports;
  else if (overrides.port != null) ports = [cfg.port];
  else ports = (Array.isArray(cfg.ports) && cfg.ports.length) ? cfg.ports : [cfg.port];
  ports = [...new Set(ports.filter((p) => Number.isInteger(p) && p > 0))];

  // C4: TLS-опции (маскировка = настоящий TLS). Грузим cert/key один раз.
  let tlsOpts = null;
  if (cfg.tlsCert && cfg.tlsKey) {
    try { tlsOpts = { cert: readFileSync(cfg.tlsCert), key: readFileSync(cfg.tlsKey) }; }
    catch (e) { console.log(`[homeserver ${domain}] ⚠ TLS не загружен (${e.message}) — TLS-порты будут обычным HTTP`); }
  }
  const tlsPortSet = new Set((cfg.tlsPorts || []).filter((p) => p > 0));
  const isTls = (p) => !!tlsOpts && tlsPortSet.has(p);

  const servers = [];
  return new Promise((resolve) => {
    (async () => {
      const bound = [];
      await Promise.all(ports.map((p) => new Promise((res) => {
        const srv = isTls(p) ? https.createServer(tlsOpts, handler) : http.createServer(handler);
        srv.on('upgrade', handleUpgrade);
        let settled = false;
        srv.once('error', (e) => { if (settled) return; settled = true; if (e && e.code !== 'EADDRINUSE' && e.code !== 'EACCES') console.log(`[homeserver ${domain}] порт :${p} пропущен: ${e.code || e.message}`); res(); });
        srv.listen(p, () => { if (settled) return; settled = true; srv._prizrakTls = isTls(p); bound.push(p); servers.push(srv); res(); });
      })));
      bound.sort((a, b) => a - b);
      const primary = servers.find((s) => s.address()?.port === cfg.port) || servers[0] || null;
      const portsLabel = bound.map((p) => p + (isTls(p) ? '🔒' : '')).join(', ') || '—';
      console.log(`[homeserver ${domain} v${VERSION}] Запуск homeserver'а v${VERSION} · слушает порты: ${portsLabel} · регистрация: ${cfg.registrationEnabled ? 'ВКЛ' : 'ВЫКЛ'}${cfg.registrationInviteCode ? ' (инвайт)' : ''} · ретеншн: ${cfg.historyRetention}${cfg.relayUrl ? ' · relay: ' + cfg.relayUrl : ''}`);
      let relay = null;
      if (relayPort && cfg.startRelay !== false && process.env.PRIZRAK_NO_INPROC_RELAY !== '1') {
        try { relay = await createRelay({ psk: 'prizrak-relay', port: relayPort, host: '0.0.0.0', verify: relayTicketOk }); console.log(`[homeserver ${domain}] ✅ relay для звонков слушает :${relayPort}`); }
        catch (e) { console.log(`[homeserver ${domain}] ⚠ relay НЕ запущен на :${relayPort}: ${e.message}`); }
      }
      // Prizrak Rendezvous — UDP reflect (наш STUN) для прямого P2P звонков (Фаза 3).
      let rendezvous = null;
      if (cfg.startRelay !== false && process.env.PRIZRAK_NO_INPROC_RELAY !== '1') {
        const rzPort = Number(process.env.PRIZRAK_RENDEZVOUS_PORT || 8811);
        try { rendezvous = await createRendezvous({ port: rzPort, host: '0.0.0.0' }); console.log(`[homeserver ${domain}] ✅ rendezvous (наш STUN) слушает UDP :${rzPort}`); }
        catch (e) { console.log(`[homeserver ${domain}] ⚠ rendezvous НЕ запущен: ${e.message}`); }
        // 2.1.212: UDP-реле медиа звонков (запасной путь при симметричном NAT, когда P2P не пробился). Пара по connId.
        const urPort = Number(process.env.PRIZRAK_UDP_RELAY_PORT || 8812);
        try { const ur = await createUdpRelay({ port: urPort, host: '0.0.0.0' }); console.log(`[homeserver ${domain}] ✅ UDP-реле звонков слушает UDP :${ur.port}`); }
        catch (e) { console.log(`[homeserver ${domain}] ⚠ UDP-реле НЕ запущено: ${e.message}`); }
      }
      // Федерация через тайники (Фаза 3): поллим свои ящики, если сеть тайников задана.
      let bootTimer = null, rewardTimer = null, statsTimer = null;
      if (ddfed) {
        // Фаза 6b: если задан бутстрап — тянем подписанный бандл сидов по каналам и доливаем в seeds.
        if (bootstrap) {
          const applyBoot = async () => {
            try {
              const seeds = await bootstrap.resolve();
              if (seeds.length) { ddfed.seeds = [...new Set([...ddfed.seeds, ...seeds.map((s) => s.replace(/\/+$/, ''))])]; }
            } catch {}
          };
          await applyBoot();                                   // до старта поллинга — получить точку входа
          bootTimer = setInterval(applyBoot, 6 * 3600 * 1000); // бандлы ротируются нечасто — раз в 6ч
          bootTimer.unref?.();
          console.log(`[homeserver ${domain}] ✅ бутстрап сидов: каналов ${bootstrap.channels.length}, сидов сейчас ${ddfed.seeds.length}`);
        }
        ddfed.start(Number(cfg.deaddropPollMs || process.env.DD_POLL_MS || 15000));
        console.log(`[homeserver ${domain}] ✅ федерация через тайники включена (сидов: ${ddfed.seeds.length})`);

        // Фаза 7: отчёт о здоровье узлов в Банк Призраков → начисление наград операторам.
        if (cfg.deaddropRewardsUrl && cfg.deaddropRewardsToken) {
          const reportRewards = async () => {
            try {
              await ddfed.refreshNodes();
              const samples = await Promise.all(ddfed.nodes.map(async (n) => {
                try {
                  const h = await (await fetch(n.endpoint + '/dd/health', { signal: AbortSignal.timeout(5000) })).json();
                  return { relayId: h.nodeId || n.relayId, uptimeMs: h.uptimeMs || 0, acks: h.acks || 0, bytes: h.bytes || 0, endpoints: [n.endpoint], group: n.group || '', online: true };
                } catch { return { relayId: n.relayId, endpoints: [n.endpoint], group: n.group || '', online: false }; }
              }));
              // Узлы без публичного адреса (127.x/localhost/10.x/192.168.x — локальные копии, тестовые
              // стенды) в Банк не сообщаем: это не узлы сети, наград им не положено, в админке — мусор.
              const isPublicEp = (u) => { try { const h = new URL(u).hostname.replace(/^\[|\]$/g, '').toLowerCase(); if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h === '::1' || /^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h) || /^f[cd][0-9a-f]{2}:/i.test(h) || /^fe80:/i.test(h)) return false; return true; } catch { return false; } };
              const pub = samples.filter((smp) => (smp.endpoints || []).some(isPublicEp));
              if (pub.length) await fetch(cfg.deaddropRewardsUrl, { method: 'POST', headers: { 'content-type': 'application/json', 'x-report-token': cfg.deaddropRewardsToken }, body: JSON.stringify({ samples: pub }), signal: AbortSignal.timeout(8000) });
            } catch {}
          };
          reportRewards();
          rewardTimer = setInterval(reportRewards, Number(cfg.deaddropRewardsMs || 300000));
          rewardTimer.unref?.();
          console.log(`[homeserver ${domain}] ✅ отчёт наград операторам → ${cfg.deaddropRewardsUrl}`);
        }

        // Отчёт счётчиков доставленных сообщений в Банк Призраков (сетевая статистика).
        // Шлём Server ID + домен + всего доставлено + число аккаунтов, СЛУЧАЙНЫЙ интервал
        // 3–5 мин на каждую отправку (размазываем нагрузку на банк). Токен — как у наград.
        // Включён по умолчанию (URL банка вшит в config.js). Отчёт ПОДПИСЫВАЕТСЯ ключом
        // сервера (Ed25519) → банк проверяет по serverId, общий токен не нужен, чужим
        // серверам отчитаться нельзя. Выключить: PRIZRAK_STATS_URL=off.
        // 21.09: НЕ отчитываться из тестов/демо — база в памяти (storePath: null) значит одноразовая идентичность;
        // домены .invalid/.test/.example/localhost/IP — заведомо не сеть. Иначе каждый прогон тестов рождал в Банке
        // «новый сервер chat.org» и раздувал счётчики на сайте. Первый отчёт — не раньше чем через минуту.
        const statsDomainOk = !/(^|\.)(invalid|test|example|localhost|local)$/i.test(domain) && !/^\d+\.\d+\.\d+\.\d+$/.test(domain);
        if (cfg.statsUrl && String(cfg.statsUrl).toLowerCase() !== 'off' && cfg.storePath && statsDomainOk) {
          const serverId = publicKeys(serverIdentity).ed;
          const minMs = Number(cfg.statsMinMs || 180000), maxMs = Number(cfg.statsMaxMs || 300000);
          const nextDelay = () => minMs + Math.floor(Math.random() * Math.max(1, (maxMs - minMs) + 1));
          const reportStats = async () => {
            persistDelivered();
            try {
              const users = store.countAccounts();
              const ts = Math.floor(Date.now() / 1000);
              // Канонический вид сообщения = порядок полей ниже (тот же на банке при проверке).
              const msg = `${serverId}|${domain}|${deliveredTotal}|${users}|${VERSION}|${ts}`;
              const sig = signStatsReport(serverIdentity, msg);
              await fetch(cfg.statsUrl, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ serverId, domain, delivered: deliveredTotal, users, version: VERSION, ts, sig }),
                signal: AbortSignal.timeout(8000),
              });
            } catch {}
            statsTimer = setTimeout(reportStats, nextDelay());
            statsTimer.unref?.();
          };
          statsTimer = setTimeout(reportStats, 60000 + Math.floor(Math.random() * 30000)); // первый отчёт через 60–90 с после старта
          statsTimer.unref?.();
          console.log(`[homeserver ${domain}] ✅ отчёт счётчиков доставки (подписанный) → ${cfg.statsUrl}`);
        }
      }
      // 🤖 Bot API (packages/botapi) — аналог Telegram Bot API + 👻 PrizrakFather.
      // Поднимается ВНУТРИ процесса (как relay), но только при самостоятельном запуске
      // (__standalone) — тесты и встраивания createServer() его не трогают.
      let botapi = null;
      if (cfg.botapiEnabled !== false && overrides.__standalone === true) {
        try {
          const { startBotApi } = await import('../../botapi/src/botapi-server.js');
          const { randomBytes: rb } = await import('node:crypto');
          const { writeFileSync: wf } = await import('node:fs');
          const tokFile = join(dataDir, 'botapi-admin.token');
          let adm = cfg.botapiAdminToken;
          if (!adm) { try { adm = readFileSync(tokFile, 'utf8').trim(); } catch {} }
          if (!adm) { adm = rb(24).toString('hex'); try { wf(tokFile, adm); } catch {} }
          const apiPort = cfg.botapiPort || 8840;
          // База — первый НЕ-TLS порт ≥1024 (ботам с локалхоста TLS не нужен).
          // Порты <1024 (110, 143, 465, …) не годятся: встроенный fetch Node их
          // блокирует как «bad ports» → был бы «fetch failed» при регистрации отца.
          const plain = bound.find((p) => p >= 1024 && !(cfg.tlsPorts || []).includes(p)) || cfg.port;
          botapi = await startBotApi({ port: apiPort, host: cfg.botapiHost || '127.0.0.1', dbPath: join(dataDir, 'botapi.sqlite'), adminToken: adm, domain, baseUrl: `http://127.0.0.1:${plain}`, inviteCode: cfg.registrationInviteCode || null });
          console.log(`[homeserver ${domain}] ✅ Bot API слушает :${apiPort} — 👻 PrizrakFather: prizrakfather:${domain} (админ-токен: ${tokFile})`);
          console.log(`  ℹ Bot API слушает ${cfg.botapiHost || '127.0.0.1'}:${apiPort}. Боты с других машин: botapiHost: "0.0.0.0" в конфиге + TLS-терминатор (Caddy) перед портом. Документация: ${cfg.inviteBase}/api.html`);
        } catch (e) { console.log(`[homeserver ${domain}] ⚠ Bot API НЕ запущен: ${e.message}`); }
      }
      if (overrides.__standalone && cfg.autoupdate) {
        // Самообновление: страховка на старте (откат, если новая версия не поднимается), затем расписание проверок.
        bootOk({ log: (m) => console.log(`[homeserver ${domain}] [autoupdate] ${m}`) });
        autoUpd = startAutoUpdate({ cfg, version: VERSION, getMirror: () => adminCfg.updateMirror || 'auto', isBusy: () => relayCalls.size > 0, beforeExit: async () => { try { for (const s of servers) { try { s.close(); } catch {} } } catch {} }, log: (m) => console.log(`[homeserver ${domain}] [autoupdate] ${m}`) });
      }
      const closeAll = () => { try { coldTier.stop(); } catch {} try { backups.stop(); } catch {} for (const s of servers) { try { s.close(); } catch {} } if (botapi) { try { botapi.server.close(); } catch {} } if (bootTimer) { try { clearInterval(bootTimer); } catch {} } if (rewardTimer) { try { clearInterval(rewardTimer); } catch {} } if (registryTimer) { try { clearInterval(registryTimer); } catch {} } try { clearInterval(statsPersistTimer); } catch {} try { clearInterval(schedTimer); } catch {} if (statsTimer) { try { clearTimeout(statsTimer); } catch {} } try { persistDelivered(); } catch {} if (ddfed) { try { ddfed.stop(); } catch {} } };
      resolve({ server: primary, servers, closeAll, cluster, boundPorts: bound, store, storage, domain, port: cfg.port, cfg, wss, version: VERSION, pruneAll, drainOutbox, drainScheduled, runAccountDeletions, performAccountDeletion, runLegacy, relay, rendezvous, ddfed, serverIdentity, deliver, coldTier, backups, adminCfg });
    })();
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  // Последний рубеж: даже неожиданная ошибка не должна ронять homeserver.
  process.on('uncaughtException', (e) => console.error('[homeserver] uncaughtException (продолжаем):', e?.message || e));
  process.on('unhandledRejection', (e) => console.error('[homeserver] unhandledRejection (продолжаем):', e?.message || e));
  // Самообновление: если предыдущий запуск был обновлением и новая версия не поднимается — откат (см. autoupdate.js).
  if (bootGuard({ version: readVersion(), log: (m) => console.log('[homeserver] [autoupdate] ' + m) }) === 'rollback') { /* выходим, systemd поднимет предыдущую версию */ }
  else createServer({ __standalone: true }); // самостоятельный запуск — поднимаем и Bot API
}
