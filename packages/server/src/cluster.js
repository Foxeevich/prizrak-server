// cluster.js — менеджер кластера Призрак-сервера. При cluster.enabled=false — ПОЛНЫЙ no-op (одиночный
// сервер работает как раньше, ничего кластерного не грузится).
//
// МОДЕЛЬ (как задаёт админ): ДОМЕН (один, не меняется — это домен самого сервера) + СПИСОК IP, где стоят
// сервера. Это и есть кластер. Ноды адресуются по IP; чтобы общий TLS-сертификат домена проходил,
// транспорт ходит на IP с SNI/Host = домен (см. cluster-net.js). id ноды для HRW-владельца = её IP,
// список IP одинаков на всех нодах → выбор владельца детерминирован.
//
// DNS-FAILOVER (Cloudflare): нода-МЕНЕДЖЕР (детерминированно — минимальный IP среди живых) следит за
// здоровьем нод (пинг /health) и правит A-записи домена: мёртвую дольше downSeconds убирает, вернувшуюся
// возвращает. Вернувшаяся нода сама догоняет журнал кластера анти-энтропией.
import os from 'node:os';
import { Node } from './cluster-replicator.js';
import { makeHttpTransport } from './cluster-transport.js';
import { getJson } from './cluster-net.js';
import { makeCloudflareDns, reconcileA } from './cluster-dns.js';

// Строка ноды (порядок токенов свободный): IP [двухбуквенный код страны] [домен 3-го уровня].
//   «85.21.0.10 RU spb.prizrak.im» → {ip, cc:'RU', fqdn:'spb.prizrak.im', host, port}.
// host (для транспорта/HRW) = IP (а если IP не задан — fqdn). cc/fqdn — метаданные для выбора сервера
// клиентом: клиент коннектится к домену 3-го уровня ноды (валидный TLS, прямо или через Cloudflare-прокси).
const CC_RE = /^[A-Za-z]{2}$/;
const IP4_RE = /^(\d{1,3}\.){3}\d{1,3}$/;
function parseNode(line, defPort) {
  const toks = String(line || '').trim().split(/\s+/).filter(Boolean);
  if (!toks.length) return null;
  let ip = '', fqdn = '', cc = '', port = 0;
  for (const raw of toks) {
    if (CC_RE.test(raw)) { cc = raw.toUpperCase(); continue; }     // двухбуквенный код страны
    const s = raw.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    const m = s.match(/^(\[[^\]]+\]|[^:\/]+)(?::(\d+))?$/);
    const h = m ? m[1].replace(/^\[|\]$/g, '') : s;
    const p = m && m[2] ? Number(m[2]) : 0;
    if (IP4_RE.test(h) || (h.includes(':') && /^[0-9a-fA-F:]+$/.test(h))) { ip = h; if (p) port = p; }
    else if (/[A-Za-z]/.test(h) && h.includes('.')) { fqdn = h.toLowerCase(); if (p) port = p; }
  }
  const host = ip || fqdn;
  if (!host) return null;
  return { host, ip, fqdn, cc, port: port || defPort || 443 };
}

// Публичный список выбираемых клиентом нод (только те, у кого есть домен 3-го уровня).
// label — метка для UI (первый сегмент поддомена заглавными: spb.prizrak.im → «SPB»).
function clientNodesFrom(parsed) {
  const seen = new Set(), out = [];
  for (const p of parsed) {
    if (!p.fqdn || seen.has(p.fqdn)) continue;
    seen.add(p.fqdn);
    out.push({ host: p.fqdn, cc: p.cc || '', label: (p.fqdn.split('.')[0] || p.fqdn).toUpperCase() });
  }
  return out;
}

function localIps() {
  const out = new Set();
  try { for (const list of Object.values(os.networkInterfaces())) for (const ni of (list || [])) if (ni && !ni.internal) out.add(ni.address); } catch {}
  return out;
}

export function createClusterManager({ cfg, serverIdentity, domain, log = () => {} } = {}) {
  const cc = (cfg && cfg.cluster) || {};
  const selfPubHex = (serverIdentity && serverIdentity.edPubHex) || '';
  const clusterDomain = String(cc.domain || domain || 'localhost').trim().toLowerCase();

  if (!cc.enabled) {
    // Даже выключенным отдаём «удостоверение этой ноды» — чтобы админ видел домен и pubkey для соседей.
    return {
      enabled: false,
      status: () => ({ enabled: false, domain: clusterDomain, self: { ip: cc.selfIp || '', pub: selfPubHex } }),
      clientNodes: () => [],
      handleNodeMessage: () => ({ ok: false, error: 'cluster off' }),
      stop() {},
    };
  }

  const port = Number(cc.port) || 443;
  const rawNodes = (Array.isArray(cc.nodes) && cc.nodes.length ? cc.nodes : (cc.peers || []));
  const parsed = rawNodes.map((n) => parseNode(n, port)).filter(Boolean);

  // Определяем свой IP (чтобы исключить себя из «сетевых» соседей и понимать, менеджер ли мы).
  const mine = localIps();
  let selfIp = String(cc.selfIp || '').trim() || parsed.map((p) => p.host).find((h) => mine.has(h)) || '';

  // Полный набор id (IP) кластера = все перечисленные + свой (должен быть одинаков на всех нодах).
  const hostsSet = new Set(parsed.map((p) => p.host));
  if (selfIp) hostsSet.add(selfIp);
  const nodeIds = [...hostsSet].sort();                       // детерминированный порядок для HRW
  const portOf = {}; for (const p of parsed) portOf[p.host] = p.port; if (selfIp && !portOf[selfIp]) portOf[selfIp] = port;
  if (!selfIp) log('[cluster] ⚠ не удалось определить свой IP (укажите cluster.selfIp) — DNS-менеджмент/владение могут работать неточно');

  const regionOf = {}; for (const id of nodeIds) regionOf[id] = (id === selfIp ? (cc.region || '') : '');
  // Метаданные ноды по её id (ip): страна + домен 3-го уровня (для выбора сервера клиентом).
  const ccOf = {}, fqdnOf = {};
  for (const p of parsed) { const id = p.ip || p.host; if (p.cc) ccOf[id] = p.cc; if (p.fqdn) fqdnOf[id] = p.fqdn; }
  const peerIds = nodeIds.filter((id) => id !== selfIp);

  // Живая Map соседей: ip → { url, pub, servername }. Ключ резолвится из их /.well-known.
  const peerMap = new Map();
  for (const id of peerIds) peerMap.set(id, { url: `https://${id}:${portOf[id] || port}`, pub: '', servername: clusterDomain });

  const selfPrivHex = Buffer.from(serverIdentity.edPriv).toString('hex');
  const transport = makeHttpTransport({ selfId: selfIp || clusterDomain, privHex: selfPrivHex, peers: peerMap });

  const health = new Map();                                   // ip → { alive, downSince }
  const markAlive = (id, ok) => {
    const h = health.get(id) || { alive: false, downSince: Date.now() };
    if (ok) { h.alive = true; h.downSince = null; }
    else { h.alive = false; if (!h.downSince) h.downSince = Date.now(); }
    health.set(id, h);
  };
  const isAlive = (id) => id === selfIp || !!(health.get(id) && health.get(id).alive);
  const downMs = (id) => { const h = health.get(id); return h && h.downSince ? (Date.now() - h.downSince) : 0; };

  const nearest = (from, all) => {
    const myReg = regionOf[from];
    return all.find((n) => n !== from && regionOf[n] && regionOf[n] === myReg) || all.find((n) => n !== from);
  };
  const repl = new Node({ id: selfIp || clusterDomain, nodes: nodeIds, transport, rf: Number(cc.rf) || 2, nearest, onEntry: () => {} });

  // ── DNS-провайдер (опционально) ──
  const dnsCfg = (cc.dns && typeof cc.dns === 'object') ? cc.dns : {};
  const dnsRecord = (dnsCfg.record || clusterDomain).trim().toLowerCase();
  const downSeconds = Number(dnsCfg.downSeconds) || 300;
  let dns = null, dnsErr = '';
  if (dnsCfg.enabled && dnsCfg.token && dnsCfg.zone) {
    try {
      if ((dnsCfg.provider || 'cloudflare') === 'cloudflare') dns = makeCloudflareDns({ token: dnsCfg.token, zone: dnsCfg.zone, record: dnsRecord });
    } catch (e) { dnsErr = String(e && e.message || e); }
  }
  let lastDns = { at: 0, records: [], added: [], removed: [], err: '' };

  // Менеджер DNS = минимальный IP среди ЖИВЫХ нод (детерминированно на всех, без протокола выборов).
  const managerIp = () => nodeIds.filter(isAlive).sort()[0] || selfIp;
  const isManager = () => dns && selfIp && managerIp() === selfIp;

  // Желаемый набор A-записей: живые + «ещё не окончательно мёртвые» (мертвы < downSeconds). Жёстко
  // мёртвые (>= downSeconds) выпадают. Себя держим всегда.
  const desiredDnsIps = () => nodeIds.filter((id) => id === selfIp || isAlive(id) || downMs(id) < downSeconds * 1000);

  async function resolveKeys() {
    for (const id of peerIds) {
      const p = peerMap.get(id); if (p && p.pub) continue;
      try {
        const r = await getJson(`https://${id}:${portOf[id] || port}/.well-known/prizrak/server`, { servername: clusterDomain, timeoutMs: 5000 });
        const pub = r.json && r.json.keys && r.json.keys.ed;
        if (/^[0-9a-f]{64}$/i.test(String(pub || ''))) { peerMap.set(id, { url: p.url, pub, servername: clusterDomain }); log('[cluster] ключ соседа резолвнут: ' + id); }
      } catch {}
    }
  }
  async function ping() {
    for (const id of peerIds) {
      try { const r = await getJson(`https://${id}:${portOf[id] || port}/health`, { servername: clusterDomain, timeoutMs: 4000 }); markAlive(id, r.status >= 200 && r.status < 500); }
      catch { markAlive(id, false); }
    }
  }
  async function reconcileDns() {
    if (!isManager()) return;
    try {
      const res = await reconcileA(dns, { desired: desiredDnsIps(), ours: nodeIds, log });
      lastDns = { at: Date.now(), records: res.records, added: res.added, removed: res.removed, err: '' };
    } catch (e) { lastDns = { ...lastDns, at: Date.now(), err: String(e && e.message || e) }; }
  }
  // Анти-энтропия: раз в тик просим случайного живого соседа прислать, чего нам не хватает (догон
  // после простоя — вернувшаяся нода так сама догоняет кластер).
  function antiEntropyTick() {
    const live = peerIds.filter(isAlive);
    if (live.length) repl.antiEntropy(live[Math.floor(Math.random() * live.length)]);
  }

  let dnsEvery = 0;
  const tick = async () => {
    await resolveKeys();
    await ping();
    antiEntropyTick();
    if (dns && (++dnsEvery % 4 === 1)) await reconcileDns();  // ~раз в 60с (тик 15с)
  };
  const timer = setInterval(tick, 15000); if (timer.unref) timer.unref(); tick();
  log(`[cluster] включён: домен=${clusterDomain} self=${selfIp || '?'} ноды=[${nodeIds.join(',')}] rf=${Number(cc.rf) || 2}` + (dns ? ' +DNS(cloudflare)' : (dnsErr ? ' DNS-ошибка:' + dnsErr : '')));

  return {
    enabled: true,
    replicator: repl,
    status: () => ({
      enabled: true, domain: clusterDomain, selfIp, region: cc.region || '', rf: Number(cc.rf) || 2, port,
      self: { ip: selfIp, pub: selfPubHex },
      manager: managerIp(), isManager: isManager() || false,
      dns: {
        enabled: !!dnsCfg.enabled, configured: !!dns, provider: dnsCfg.provider || 'cloudflare',
        record: dnsRecord, zoneSet: !!dnsCfg.zone, tokenSet: !!dnsCfg.token, downSeconds,
        managedBy: dns ? managerIp() : '', lastSyncSec: lastDns.at ? Math.floor((Date.now() - lastDns.at) / 1000) : null,
        records: lastDns.records, lastAdded: lastDns.added, lastRemoved: lastDns.removed, error: dnsErr || lastDns.err || '',
      },
      nodes: nodeIds.map((id) => ({
        ip: id, self: id === selfIp, region: regionOf[id] || '',
        cc: ccOf[id] || '', fqdn: fqdnOf[id] || '', label: fqdnOf[id] ? fqdnOf[id].split('.')[0].toUpperCase() : '',
        keyResolved: id === selfIp ? true : !!(peerMap.get(id) && peerMap.get(id).pub),
        alive: isAlive(id),
        downSec: id === selfIp ? 0 : Math.floor(downMs(id) / 1000),
        inDns: lastDns.records.length ? lastDns.records.includes(id) : null,
      })),
      wal: { entries: repl.wal.entries.size, users: repl.wal.userSeq.size },
    }),
    clientNodes: () => clientNodesFrom(parsed),
    handleNodeMessage: (rawBody) => transport.handleIncoming(rawBody),
    stop() { clearInterval(timer); },
  };
}
