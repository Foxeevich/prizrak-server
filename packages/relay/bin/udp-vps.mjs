#!/usr/bin/env node
// udp-vps.mjs — нода Prizrak-UDP-relay: rendezvous («наш STUN») + UDP-реле медиа звонков для отдельной VPS.
// ──────────────────────────────────────────────────────────────────────────
// Зачем: основной домашний сервер часто за Cloudflare — UDP на него не доходит. Чтобы звонки в новом режиме
// работали и не светить IP основного сервера, эти два UDP-сервиса поднимают на отдельной(ых) дешёвой(ых) VPS.
// Нода САМА регистрируется на домашнем сервере (URP_SERVER + URP_TOKEN) раз в ~60 c — и появляется в его админке
// с живым статусом; сервер отдаёт клиентам ВСЕ живые ноды. Можно поднять несколько — они сложатся в один флот.
// Трафик звонков E2E-зашифрован: нода видит только шифртекст и ничего не хранит.
//
// Установка на VPS (с автозапуском и автообновлением — НЕ запускайте node руками):
//   распакуйте prizrak-udp-relay-<ver>.zip и из его корня:
//     URP_SERVER=https://ваш-домен URP_TOKEN=<токен из админки> URP_PUBLIC_HOST=<внешний IP VPS> sudo ./install.sh
//   install.sh заведёт сервис prizrak-udp-relay (Restart=always, старт при ребуте), откроет UDP-порты, включит
//   автообновление с зеркал (URP_AUTOUPDATE=0 — выключить). Этот файл — точка входа сервиса (ExecStart).
// ──────────────────────────────────────────────────────────────────────────
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { createRendezvous } from '../src/rendezvous.js';
import { createUdpRelay } from '../src/udp-relay.js';
import { appDirOf, bootGuard, startAutoUpdate } from '../src/autoupdate.js';

const __file = fileURLToPath(import.meta.url);
const VERSION = (() => { try { return JSON.parse(readFileSync(resolve(__file, '..', '..', 'package.json'), 'utf8')).version || '0.0.0'; } catch { return '0.0.0'; } })();
const log = (...a) => console.log('[udp-relay]', ...a);

const rzPort = Number(process.env.PRIZRAK_RENDEZVOUS_PORT || 8811);
const urPort = Number(process.env.PRIZRAK_UDP_RELAY_PORT || 8812);

try { await createRendezvous({ port: rzPort, host: '0.0.0.0' }); log(`rendezvous (наш STUN) слушает UDP :${rzPort}`); }
catch (e) { console.error('[udp-relay] rendezvous НЕ запущен:', e.message); }
try { const ur = await createUdpRelay({ port: urPort, host: '0.0.0.0' }); log(`UDP-реле звонков слушает UDP :${ur && ur.port || urPort}`); }
catch (e) { console.error('[udp-relay] UDP-реле НЕ запущено:', e.message); }

// ── Саморегистрация на ДОМАШНИХ СЕРВЕРАХ, к которым нода прицеплена ──
// Одна UDP-нода (дешёвая VPS) может обслуживать несколько серверов. Админ каждого сервера выдаёт свой токен
// (админка → Звонки → UDP-ноды → Токен), а оператор ноды перечисляет серверы, которым она себя предлагает.
// Нода шлёт анонс КАЖДОМУ раз в ~60 c и появляется в админке каждого из них с живым статусом.
//   URP_SERVERS="https://a.ru|ТОКЕН_A ; https://b.ru|ТОКЕН_B"   (пары URL|ТОКЕН через ';' или перенос строки)
//   либо один сервер:  URP_SERVER=https://a.ru URP_TOKEN=ТОКЕН_A
const PUBLIC_HOST = String(process.env.URP_PUBLIC_HOST || '').trim();  // внешний IP/хост VPS; пусто — сервер возьмёт по входящему адресу
const COUNTRY = String(process.env.URP_COUNTRY || '').trim().toUpperCase().replace(/[^A-Z]/g, '').slice(0, 2);  // страна ноды (ISO-2) — для выбора ближайшей
function parseTargets() {
  const out = [], seen = new Set();
  const add = (url, tok) => { url = String(url || '').trim().replace(/\/+$/, ''); tok = String(tok || '').trim(); if (!url || !tok) return; const k = url + '\n' + tok; if (seen.has(k)) return; seen.add(k); out.push({ url, token: tok }); };
  const multi = String(process.env.URP_SERVERS || '').trim();
  if (multi) for (const part of multi.split(/[;\n]+/)) { const i = part.indexOf('|'); if (i > 0) add(part.slice(0, i), part.slice(i + 1)); }
  add(process.env.URP_SERVER, process.env.URP_TOKEN);   // одиночный сервер (совместимость)
  return out;
}
const TARGETS = parseTargets();
if (TARGETS.length) {
  const announceTo = async (tg) => {
    try {
      const r = await fetch(tg.url + '/_prizrak/udp/announce', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: tg.token, host: PUBLIC_HOST, rzPort, relayPort: urPort, version: VERSION, country: COUNTRY }),
        signal: AbortSignal.timeout(10000),
      });
      if (!r.ok) { const t = await r.text().catch(() => ''); log(`⚠ ${tg.url}: регистрация отклонена (${r.status}) ${t.slice(0, 120)}`); }
    } catch (e) { log(`⚠ ${tg.url}: недоступен для регистрации:`, (e && e.message) || e); }
  };
  const beat = () => Promise.all(TARGETS.map(announceTo));
  await beat();
  setInterval(() => { beat().catch(() => {}); }, 60000).unref?.();
  log(`прицеплена к ${TARGETS.length} сервер(ам): ${TARGETS.map((t) => t.url).join(', ')} как ${PUBLIC_HOST || '<по входящему IP>'}:${rzPort}/${urPort} (анонс раз в 60 c)`);
} else {
  log('серверы не заданы (URP_SERVERS / URP_SERVER+URP_TOKEN) — работаю без саморегистрации (впишите адрес ноды вручную в настройках сервера)');
}

// ── Автообновление с зеркал (как у узла-тайника) ──
if (process.env.URP_AUTOUPDATE === '0') {
  log('автообновление выключено (URP_AUTOUPDATE=0)');
} else {
  const appDir = appDirOf(__file);
  if (appDir) {
    const dataDir = join(appDir, 'data'); try { (await import('node:fs')).mkdirSync(dataDir, { recursive: true }); } catch {}
    const g = bootGuard(appDir, dataDir, log);
    if (!g.rolledBack) startAutoUpdate({ version: VERSION, appDir, dataDir, log });
  } else {
    log('запуск из монорепо (не бандл) — автообновление не активно');
  }
}

log(`готова, версия ${VERSION}.`);
