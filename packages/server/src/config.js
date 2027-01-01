// config.js — конфигурация homeserver'а.
// Источники (по приоритету): переменные окружения → файл конфига → значения по
// умолчанию. Здесь же живёт ГЛАВНЫЙ ТУМБЛЕР РЕГИСТРАЦИИ.
import { readFileSync, existsSync } from 'node:fs';

const TRUE = new Set(['1', 'true', 'yes', 'on', 'да']);
const FALSE = new Set(['0', 'false', 'no', 'off', 'нет']);

function asBool(v, dflt) {
  if (v === undefined || v === null || v === '') return dflt;
  const s = String(v).toLowerCase();
  if (TRUE.has(s)) return true;
  if (FALSE.has(s)) return false;
  return dflt;
}
// "443,80,8801" → [443,80,8801]; пусто/невалид → null (значит взять дефолт).
function parsePorts(v) {
  if (!v) return null;
  const list = String(v).split(/[,\s]+/).map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0 && n < 65536);
  return list.length ? list : null;
}

export function loadConfig() {
  let file = {};
  const cfgPath = process.env.PRIZRAK_CONFIG;
  if (cfgPath && existsSync(cfgPath)) {
    try { file = JSON.parse(readFileSync(cfgPath, 'utf8')); } catch (e) {
      console.error('Не удалось прочитать конфиг', cfgPath, e.message);
    }
  }

  const cfg = {
    domain: process.env.PRIZRAK_DOMAIN || file.domain || 'localhost',
    // Мультидомен: список обслуживаемых доменов (пользователи могут совпадать: fox:prizrak.im и fox:ru.prizrak.im).
    // Пусто → [domain]. env PRIZRAK_DOMAINS="prizrak.im,ru.prizrak.im" или file.domains.
    domains: (() => { const raw = process.env.PRIZRAK_DOMAINS || file.domains || ''; const arr = Array.isArray(raw) ? raw : String(raw).split(/[,\s]+/); const list = arr.map((d) => String(d).trim().toLowerCase()).filter(Boolean); return list.length ? list : null; })(),
    port: Number(process.env.PRIZRAK_PORT || file.port || 8801),
    // C1: список стабильных портов, которые сервер пытается слушать одновременно.
    // Занятые/недоступные (нет прав на 80/443/25 без root) пропускаются при старте.
    // Клиент сам находит рабочий порт (авто-скан), поэтому в адресе порт не нужен.
    ports: parsePorts(process.env.PRIZRAK_PORTS) || file.ports || [8801, 443, 80, 993, 995, 587, 465, 143, 110, 25],
    // C4: маскировка = НАСТОЯЩИЙ TLS. Если заданы cert/key, эти порты сервер слушает
    // по TLS (HTTPS/WSS) — трафик на 443 неотличим от обычного HTTPS-сайта.
    // Рекомендуется реальный сертификат (Let's Encrypt), тогда клиент проверит его штатно.
    tlsCert: process.env.PRIZRAK_TLS_CERT || file.tlsCert || null,
    tlsKey: process.env.PRIZRAK_TLS_KEY || file.tlsKey || null,
    tlsPorts: parsePorts(process.env.PRIZRAK_TLS_PORTS) || file.tlsPorts || [443, 993, 995, 465],
    storePath: process.env.PRIZRAK_STORE || file.storePath || null,
    // ⭐ Разрешена ли самостоятельная регистрация пользователей.
    registrationEnabled: asBool(process.env.PRIZRAK_REGISTRATION, file.registrationEnabled ?? true),
    // Необязательный секрет-приглашение: если задан, регистрация требует его
    // (полуоткрытый режим — регистрация «по коду»).
    registrationInviteCode: process.env.PRIZRAK_INVITE_CODE || file.registrationInviteCode || null,
    // Администраторы сервера. Ник ЛЮБОЙ (не обязательно root). Можно несколько — через запятую
    // (PRIZRAK_ADMIN=alice,bob) или списком в конфиге (admin:["alice","bob"]). Допустимы и полные
    // id вида user:domain. Кто-то из них при регистрации получает isAdmin; права можно и выдавать
    // на лету существующему пользователю (см. /admin/grant-admin). `admin` — первый (для совместимости).
    admins: (() => {
      const raw = process.env.PRIZRAK_ADMIN || file.admins || file.admin || '';
      const arr = Array.isArray(raw) ? raw : String(raw).split(',');
      return [...new Set(arr.map((s) => String(s).trim()).filter(Boolean))];
    })(),
    get admin() { return this.admins && this.admins.length ? this.admins[0] : null; },
    // Адрес stealth-relay для звонков (клиенты подключаются к нему исходящими,
    // без STUN). Если не задан — звонки требуют внешнего relay.
    relayUrl: process.env.PRIZRAK_RELAY || file.relayUrl || null,
    // Опциональные ЗАПАСНЫЕ адреса relay (клиент пробует их после авто-адреса): другие
    // HTTPS-порты Cloudflare (2053/2083/2087/2096/8443), чужой публичный relay, stealth://host:8810.
    relayUrls: (() => { try { return process.env.PRIZRAK_RELAY_URLS ? JSON.parse(process.env.PRIZRAK_RELAY_URLS) : (Array.isArray(file.relayUrls) ? file.relayUrls : null); } catch { return Array.isArray(file.relayUrls) ? file.relayUrls : null; } })(),
    // Пуш-релей (контентлесс wake через FCM/APNs). Локальный сервис на узле (127.0.0.1:8097),
    // держит ключ Firebase. Пусто → fcm/apns-пуши не шлются (только Tier 0/1). Содержимого в пуше нет.
    push: (() => {
      const f = (file && file.push) || {};
      return {
        // Свой ключ Firebase на этой ноде → сервер шлёт FCM САМ (встроено, без релей-процесса).
        // Путь к service-account.json ИЛИ сам json (строка/объект). Пусто → откат на центральный релей.
        sa: process.env.PRIZRAK_PUSH_SA || f.sa || null,
        // Центральный релей (для нод БЕЗ своего ключа): контентлесс пинг уходит туда.
        relay: process.env.PRIZRAK_PUSH_RELAY || f.relay || 'https://prizrak.im/_prizrak/federation/v1/push-wake',
        relaySecret: process.env.PRIZRAK_PUSH_RELAY_SECRET || f.relaySecret || '',
      };
    })(),
    // Базовый сайт для ссылок-приглашений (страница-заглушка, ведёт в приложение).
    // Автомиграция: старый дефолт prizrak.paymoney.online, записанный в конфиг при init,
    // прозрачно подменяется на новый prizrak.im (кто задал СВОЙ адрес — не трогаем).
    inviteBase: (() => {
      const v = process.env.PRIZRAK_INVITE_BASE || file.inviteBase || 'https://prizrak.im';
      return v.replace(/\/+$/, '') === 'https://prizrak.paymoney.online' ? 'https://prizrak.im' : v;
    })(),
    // Приветственный баланс 👻 для новых аккаунтов.
    // По умолчанию 0: призраки — это покупная валюта Банка (prizrak.paymoney.online),
    // homeserver НЕ должен их «начислять» сам (иначе любой админ намайнит).
    welcomeGhosts: Number(process.env.PRIZRAK_WELCOME_GHOSTS ?? file.welcomeGhosts ?? 0),
    // ── Хранение истории ──────────────────────────────────────────────────
    // Глобальный МАКСИМАЛЬНЫЙ срок хранения (админ). Пользователь не может задать
    // больше. Значения: forever,1y,6mo,3mo,1mo,2w,1w,3d,1d.
    historyRetention: process.env.PRIZRAK_RETENTION || file.historyRetention || 'forever',
    // Пути хранения медиа (можно несколько — напр. разные диски).
    storagePaths: (() => {
      if (process.env.PRIZRAK_STORAGE_PATHS) return process.env.PRIZRAK_STORAGE_PATHS.split(',').map((s) => s.trim()).filter(Boolean);
      if (Array.isArray(file.storagePaths) && file.storagePaths.length) return file.storagePaths;
      return null; // сервер подставит ./data/media
    })(),
    // Общий лимит размера всех файлов (байт), чтобы не забить ФС на 100%.
    storageMaxBytes: Number(process.env.PRIZRAK_STORAGE_MAX ?? file.storageMaxBytes ?? 5 * 1024 * 1024 * 1024),
    resolver: (() => {
      try { return JSON.parse(process.env.PRIZRAK_RESOLVER || JSON.stringify(file.resolver || {})); }
      catch { return {}; }
    })(),
    // Сколько хранить НЕ доставленные на чужой сервер сообщения (store-and-forward),
    // прежде чем бросить (если сервер получателя так и не появился). Те же значения,
    // что и historyRetention: forever,1y,6mo,3mo,1mo,2w,1w,3d,1d.
    federationRetention: process.env.PRIZRAK_FED_RETENTION || file.federationRetention || '3d',
    // 2.1.67: отсрочка самоудаления аккаунта (дней; отмена возможна до срока).
    accountDeleteGraceDays: Number(process.env.PRIZRAK_DELETE_GRACE_DAYS || file.accountDeleteGraceDays || 7),
    // 2.1.68: «Войти через Призрак» (OIDC). oauthProvider: true — ТОЛЬКО на prizrak.im (сервер входа для всех);
    // остальные серверы пересылают туда регистрацию сайтов и ответы своих пользователей (oauthProviderDomain).
    oauthProvider: String(process.env.PRIZRAK_OAUTH_PROVIDER ?? file.oauthProvider ?? '') === 'true' || file.oauthProvider === true,
    oauthIssuer: process.env.PRIZRAK_OAUTH_ISSUER || file.oauthIssuer || '',
    oauthProviderDomain: process.env.PRIZRAK_OAUTH_PROVIDER_DOMAIN || file.oauthProviderDomain || 'prizrak.im',
    // ── Сеть тайников (store-and-forward overlay, Фаза 3). Если пусто — выключено. ──
    // Список сид-узлов тайников (строка через запятую или массив в файле).
    deaddropNodes: (() => { const v = process.env.DD_NODES || file.deaddropNodes || ''; return Array.isArray(v) ? v.join(',') : v; })(),
    deaddropRF: Number(process.env.DD_RF || file.deaddropRF || 4),           // сколько копий (реплик)
    deaddropPollMs: Number(process.env.DD_POLL_MS || file.deaddropPollMs || 15000), // период опроса ящиков
    // ── Ghost Drive: экономика хранения Избранного (Ф2). Все параметры настраиваемы. ──
    driveFreeQuotaGb: Number(process.env.DD_FREE_GB || file.driveFreeQuotaGb || 3),          // бесплатно, ГБ
    drivePricePerGbMonth: Number(process.env.DD_PRICE_GB || file.drivePricePerGbMonth || 50),// 👻 за ГБ·месяц
    driveGraceDays: Number(process.env.DD_GRACE_DAYS || file.driveGraceDays || 14),          // грейс неоплаты
    driveMediaHoldDays: Number(process.env.DD_MEDIA_HOLD_DAYS || file.driveMediaHoldDays || 3), // держим media-оригинал, дней
    // Предраздача публичных ключей серверов-партнёров { "домен": {"ed":"…","x":"…"} } —
    // на случай, когда discovery недостижим (прямой путь заблокирован).
    deaddropKeys: (() => { try { return JSON.parse(process.env.DD_KEYS || JSON.stringify(file.deaddropKeys || {})); } catch { return {}; } })(),
    // Фаза 6b — мультиканальный ПОДПИСАННЫЙ бутстрап сидов. Не список узлов в конфиге, а
    // корень доверия (публичный ключ мейнтейнера) + КАНАЛЫ, откуда тянуть подписанный бандл:
    //   { "maintainerPub":"<64hex>",
    //     "doh":[{"name":"boot.example","url":"https://cloudflare-dns.com/dns-query"}],
    //     "https":[{"url":"https://cdn.example/prizrak-boot.json","host":"front.cdn"}],
    //     "baked": <подписанный бандл (объект) — вшитый резерв> }
    // Достаточно ОДНОГО живого канала: бандл подписан, подделать нельзя, дальше — PEX.
    deaddropBootstrap: (() => { try { return JSON.parse(process.env.DD_BOOTSTRAP || JSON.stringify(file.deaddropBootstrap || null)); } catch { return null; } })(),
    // Фаза 6c — приватные bridge-узлы. Массив «билетов-мостов» (подписанных записей узла,
    // как печатает приватный узел при старте) ЛИБО {relayId, endpoint}. Раздаются вне сети
    // доверенным серверам; в общий реестр не попадают, цензор их не выкачает. Чтобы placement
    // совпал, оба сотрудничающих сервера должны иметь ОДИН И ТОТ ЖЕ мост.
    deaddropBridges: (() => { try { const v = JSON.parse(process.env.DD_BRIDGES || JSON.stringify(file.deaddropBridges || [])); return Array.isArray(v) ? v : []; } catch { return []; } })(),
    // Фаза 6 — admission-PoW при PUT на узлы (0 = выкл). Должно совпадать с политикой узлов сети.
    deaddropPowBits: Number(process.env.DD_POW_BITS || file.deaddropPowBits || 0),
    // Фаза 7 — отчёт о здоровье узлов в Банк Призраков для начисления наград операторам.
    // URL эндпоинта банка и общий токен (совпадает с nodes_report_token банка). Пусто → выкл.
    deaddropRewardsUrl: process.env.DD_REWARDS_URL || file.deaddropRewardsUrl || '',
    deaddropRewardsToken: process.env.DD_REWARDS_TOKEN || file.deaddropRewardsToken || '',
    deaddropRewardsMs: Number(process.env.DD_REWARDS_MS || file.deaddropRewardsMs || 300000), // период отчёта (5 мин)
    // ── Отчёт счётчиков доставленных сообщений в Банк Призраков (сетевая статистика). ──
    // ВКЛЮЧЁН ПО УМОЛЧАНИЮ: URL банка вшит (как и загрузочные узлы). Отчёт ПОДПИСЫВАЕТСЯ
    // Ed25519-ключом самого сервера — банк проверяет подпись по Server ID, общий токен НЕ нужен.
    // Приоритет: PRIZRAK_STATS_URL / statsUrl → база из deaddropRewardsUrl → вшитый дефолт.
    // Выключить полностью: PRIZRAK_STATS_URL=off (учёт всё равно ведётся ЛОКАЛЬНО в БД сервера).
    statsUrl: (() => {
      const explicit = process.env.PRIZRAK_STATS_URL || file.statsUrl;
      if (explicit) return explicit; // может быть 'off' — сервер это распознает и не шлёт
      const rew = process.env.DD_REWARDS_URL || file.deaddropRewardsUrl || '';
      const m = String(rew).match(/^(https?:\/\/[^/]+)/i);
      return m ? m[1] + '/api/stats/report' : 'https://prizrak.paymoney.online/api/stats/report';
    })(),
    // ── Экономика Ghost Drive: единый источник правды — админка Банка (/api/drive/econ). ──
    // Сервер периодически подтягивает цену/квоту/грейс/rf оттуда; при недоступности берёт
    // локальные дефолты выше (driveFreeQuotaGb и т.д.). База банка — как у stats/rewards.
    bankEconUrl: (() => {
      const explicit = process.env.PRIZRAK_BANK_ECON_URL || file.bankEconUrl;
      if (explicit) return explicit; // может быть 'off'
      const rew = process.env.DD_REWARDS_URL || file.deaddropRewardsUrl || '';
      const m = String(rew).match(/^(https?:\/\/[^/]+)/i);
      return m ? m[1] + '/api/drive/econ' : 'https://prizrak.paymoney.online/api/drive/econ';
    })(),
    bankEconMs: Number(process.env.PRIZRAK_BANK_ECON_MS || file.bankEconMs || 300000), // кэш эконом-настроек, 5 мин
    // Публичные TLS-входы ПРЯМО на drive-узлы (Caddy → 127.0.0.1:8820 на хосте узла), через
    // запятую. Клиент бьёт в них напрямую, МИНУЯ homeserver → нет единой точки отказа. Пусто —
    // работает только homeserver-прокси (по-прежнему децентрализованно на уровне флота, но вход один).
    driveEdges: (() => { const v = process.env.DD_DRIVE_EDGES || file.driveEdges || ''; return Array.isArray(v) ? v.join(',') : v; })(),
    statsMinMs: Number(process.env.PRIZRAK_STATS_MIN_MS || file.statsMinMs || 180000), // 3 мин
    statsMaxMs: Number(process.env.PRIZRAK_STATS_MAX_MS || file.statsMaxMs || 300000), // 5 мин
    // ── Реестр поиска публичных групп (G5). Пустая строка = не публиковать. ──
    registryUrl: (process.env.PRIZRAK_REGISTRY ?? file.registryUrl ?? 'https://tech.prizrak.im').replace(/\/$/, ''),
    // ── 🤖 Bot API (packages/botapi) — аналог Telegram Bot API + PrizrakFather. ──
    // Поднимается ВНУТРИ homeserver'а (как relay). Включён по умолчанию при запуске
    // по конфигу; выключить: botapiEnabled:false или PRIZRAK_BOTAPI=off.
    botapiEnabled: asBool(process.env.PRIZRAK_BOTAPI, file.botapiEnabled ?? true),
    botapiPort: Number(process.env.PRIZRAK_BOTAPI_PORT || file.botapiPort || 8840),
    botapiHost: String(process.env.PRIZRAK_BOTAPI_HOST || file.botapiHost || '127.0.0.1'), // аудит 2026-09-19: Bot API по умолчанию только localhost
    // Админ-токен (роль BotFather для HTTP-API). Пусто → сгенерируется и сохранится
    // в data/botapi-admin.token при первом старте.
    botapiAdminToken: process.env.PRIZRAK_BOTAPI_TOKEN || file.botapiAdminToken || null,
    // ── Самообновление сервера (autoupdate.js): раз в 60–120 мин читаем подписанный манифест,
    // качаем zip, проверяем SHA-256, ставим и перезапускаемся, когда нет активных звонков.
    autoupdate: asBool(process.env.PRIZRAK_AUTOUPDATE, file.autoupdate ?? true), // по умолчанию ВКЛ (с 2.1.33): выключается явно autoupdate:false
    updateFeeds: (() => { try { const v = process.env.PRIZRAK_UPDATE_FEEDS ? JSON.parse(process.env.PRIZRAK_UPDATE_FEEDS) : file.updateFeeds; return Array.isArray(v) && v.length ? v : null; } catch { return null; } })(),
    updateRestartWaitMaxMin: Number(process.env.PRIZRAK_UPDATE_WAIT_MIN || file.updateRestartWaitMaxMin || 360), // сколько ждать окончания звонков перед перезапуском
    // ── Кластер (active-active, N+1). По умолчанию ВЫКЛЮЧЕН: одиночный сервер работает как раньше, ничего
    //    кластерного не грузится. Включают только для отказоустойчивости/распределения нагрузки.
    cluster: (() => {
      const c = (file.cluster && typeof file.cluster === 'object') ? file.cluster : {};
      const nodesRaw = process.env.PRIZRAK_CLUSTER_NODES || process.env.PRIZRAK_CLUSTER_PEERS || c.nodes || c.peers || '';
      const toList = (v) => Array.isArray(v) ? v.map(String) : String(v).split(/[,\s]+/).filter(Boolean);
      const d = (c.dns && typeof c.dns === 'object') ? c.dns : {};
      return {
        enabled: asBool(process.env.PRIZRAK_CLUSTER, c.enabled ?? false),
        domain: String(process.env.PRIZRAK_CLUSTER_DOMAIN || c.domain || '').trim().toLowerCase(), // общий домен кластера (пусто → домен сервера)
        nodes: toList(nodesRaw),                                                     // IP-адреса нод (A-записи домена)
        selfIp: String(process.env.PRIZRAK_CLUSTER_SELF_IP || c.selfIp || '').trim(),// IP этой ноды (иначе — по интерфейсам)
        port: Number(process.env.PRIZRAK_CLUSTER_PORT || c.port || 443),             // https-порт нод
        region: process.env.PRIZRAK_CLUSTER_REGION || c.region || '',               // гео-регион
        rf: Number(process.env.PRIZRAK_CLUSTER_RF || c.rf || 2),                     // копий до ACK
        nodeId: process.env.PRIZRAK_CLUSTER_NODE || c.nodeId || '',                  // legacy
        peers: toList(process.env.PRIZRAK_CLUSTER_PEERS || c.peers || ''),           // legacy-алиас nodes
        dns: {                                                                       // Cloudflare health-failover A-записей
          enabled: asBool(process.env.PRIZRAK_CLUSTER_DNS, d.enabled ?? false),
          provider: process.env.PRIZRAK_CLUSTER_DNS_PROVIDER || d.provider || 'cloudflare',
          token: process.env.PRIZRAK_CLUSTER_DNS_TOKEN || d.token || '',             // СЕКРЕТ (Zone.DNS:Edit)
          zone: process.env.PRIZRAK_CLUSTER_DNS_ZONE || d.zone || '',                // имя зоны или zoneId
          record: process.env.PRIZRAK_CLUSTER_DNS_RECORD || d.record || '',          // A-запись (fqdn), пусто → домен
          downSeconds: Number(process.env.PRIZRAK_CLUSTER_DNS_DOWN || d.downSeconds || 300),
        },
      };
    })(),
  };
  return cfg;
}
