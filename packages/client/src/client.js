// client.js — клиент Prizrak (v1.2).
// Личность (OpenPGP+prekeys) → регистрация/логин → E2E-сессии → чаты, группы,
// каналы, вложения/голосовые, кошелёк 👻, звонки без STUN, real-time (WebSocket).
import { summarizeDriveHealth, ownerHash } from './drive-health.js'; // 2.1.114: «Статус Prizrak-Drive»
import { mentionsRef } from './mentions.js';
import { retentionMs } from './retention-keys.js'; // 2.1.195: фильтр восстановления из Drive по сроку лички
import { timeoutSignal } from './update-hosts.js'; // 2.1.146: таймаут, который есть и в React Native
import {
  createIdentity, createDeviceIdentity, publishPreKeys, verifyPreKeyBundle, startSession, acceptSession,
  pgpSign, pgpVerify,
  serializeMessage, deserializeMessage,
  encryptBlob, decryptBlob, bytesToHex, hexToBytes, randomBytes, RatchetSession, fingerprintOf,
  encryptBlobV2, decryptBlobV2, decryptSegments, encryptBlobV2Async, decryptBlobV2Async, v2Range, v2CipherSize, segCount, BLOB_SEG,
  pgpEncrypt, pgpDecrypt,
  deriveKeyFromPassword, derivePasswordKeys, sealJSON, openJSON, groupLockRecord, groupLockCheck,
  generateMnemonic, normalizeMnemonic, isValidMnemonic,
  ekNewKey, ekEncrypt, ekDecrypt, ekSeal, ekOpen, ekDeriveFor,
} from '../../crypto/src/index.js';
import { deriveBackupKey, backupJSONToNodes, restoreJSONFromNodes, backupBytes, restoreBytes, nodeTransport } from './ghostdrive.js';
import { Call, parseRelay } from './call.js';
import { secById as _secById, secOpen as _secOpen, canReadSec as _canReadSec, secList as _secList, secPostAllowed as _secPostAllowed } from './room-rights.js'; // 2.1.80: подпапки
import { validHwid, hwidHashes } from './hwid.js';
import { runPump, splitParts, partSizeFor } from './media-pump.js'; // волна 2: части параллельно, число соединений по каналу
import { ed25519 } from '@noble/curves/ed25519';
import { sha256 } from '@noble/hashes/sha256';
import { concatBytes } from '@noble/hashes/utils';
// 🎞 07.10: анимация подарка — {h: SHA-1 файла в Банке, t: lottie|gif|webp}.
const giftAnimOk = (a) => !!(a && /^[0-9a-f]{40}$/.test(String(a.h || '')) && ['lottie', 'gif', 'webp'].includes(a.t));
const B64A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function bytesToB64(u) { let o = ''; let i = 0; for (; i + 2 < u.length; i += 3) { const n = (u[i] << 16) | (u[i + 1] << 8) | u[i + 2]; o += B64A[n >> 18] + B64A[(n >> 12) & 63] + B64A[(n >> 6) & 63] + B64A[n & 63]; } const r = u.length - i; if (r === 1) { const n = u[i] << 16; o += B64A[n >> 18] + B64A[(n >> 12) & 63] + '=='; } else if (r === 2) { const n = (u[i] << 16) | (u[i + 1] << 8); o += B64A[n >> 18] + B64A[(n >> 12) & 63] + B64A[(n >> 6) & 63] + '='; } return o; }

const DEFAULT_BANK = 'https://prizrak.paymoney.online';
// C2: стабильные порты для клиента. 443 первым (там маскировка под TLS), затем 8801,
// затем «почтовые» порты, которые в мире практически не блокируют.
export const CLIENT_PORTS = [443, 8801, 80, 993, 995, 587, 465, 143, 110, 25];
// Аудит 2026-09-19 (В1): сначала — только TLS-порты (443 и запасные HTTPS-порты, которые проксирует и
// Cloudflare: 8443, 2053), и лишь потом открытые http-порты. Для НАШИХ доменов (prizrak.im и поддомены)
// http не пробуем вовсе: токен по открытому каналу перехватывается активным «посредником» (провайдер,
// Wi-Fi, ТСПУ), который рвёт 443 и подсовывает http. Чужие self-hosted серверы без TLS — по-старому.
export const HTTPS_PORTS = [443, 8443, 2053];
/** Имя-идентификатор («!hex:домен») — не название; такое нигде не показываем (21.09, скрин Fox). */
export const looksLikeRoomId = (v) => /^![0-9a-f]{8,}(:|$)/i.test(String(v || '').trim());
export function displayRoomName(room) {
  const n = String((room && room.name) || '').trim();
  return (!n || looksLikeRoomId(n)) ? ((room && room.type) === 'channel' ? 'Канал' : 'Группа') : n;
}
/** Разбор ссылки-приглашения: https://…/?join=<id[~токен]>&n=<название>, prizrak://join/<id>?n=…, join/<id>. */
export function parseJoinLink(link) {
  const s = String(link || '').trim();
  let id = null, name = null;
  const q = s.match(/[?&]join=([^&#]+)/); if (q) id = decodeURIComponent(q[1]);
  if (!id) { const m = s.match(/join[/#]([^?&#]+)/); if (m) id = decodeURIComponent(m[1]); }
  if (!id) throw new Error('Некорректная ссылка-приглашение');
  const n = s.match(/[?&]n=([^&#]+)/); if (n) { try { name = decodeURIComponent(n[1].replace(/\+/g, ' ')).trim().slice(0, 80) || null; } catch {} }
  if (name && looksLikeRoomId(name)) name = null;
  return { roomId: id.trim(), name };
}
export const HTTPS_ONLY_HOSTS = /(^|\.)prizrak\.im$/i;
export const httpsOnlyHost = (host) => HTTPS_ONLY_HOSTS.test(String(host || '').trim());

// ── Статистика трафика ────────────────────────────────────────────────────────
// Считаем, сколько байт приложение отправило (tx) и получило (rx) — по категориям и по дням.
// Во многих странах интернет не безлимитный, поэтому пользователь должен видеть, что именно
// «ест» трафик. Учёт ПРИБЛИЗИТЕЛЬНЫЙ: считаем тела HTTP-запросов/ответов (+ небольшая надбавка
// на заголовки), кадры WebSocket, кадры звонков и байты на проводе VPN-туннеля. TLS-рукопожатия
// и повторные передачи TCP не видны приложению — реальный счётчик оператора будет чуть больше.
// Категории: app — сообщения, служебные запросы, Банк; image/video/audio/file — вложения по
// типу; call — звонки; vpn — туннель Призрак-VPN (включая работу узлом); drive — хранилище.
export const TRAFFIC_CATS = ['app', 'image', 'video', 'audio', 'file', 'call', 'vpn', 'drive'];
const HTTP_OVERHEAD_TX = 320, HTTP_OVERHEAD_RX = 200; // заголовки запроса/ответа (оценка)
const TRAFFIC_KEEP_DAYS = 400;
const _pad2 = (n) => (n < 10 ? '0' : '') + n;
/** Ключ дня в ЛОКАЛЬНОМ времени пользователя: YYYY-MM-DD. */
export function trafficDayKey(ts = Date.now()) { const d = new Date(ts); return d.getFullYear() + '-' + _pad2(d.getMonth() + 1) + '-' + _pad2(d.getDate()); }
/** Категория трафика по MIME-типу вложения (плюс явные флаги голосового/кружочка). */
export function trafficCatOfMime(mime, flags = {}) {
  if (flags && (flags.voice || flags.videoNote)) return flags.videoNote ? 'video' : 'audio';
  const m = String(mime || '').toLowerCase();
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('video/')) return 'video';
  if (m.startsWith('audio/')) return 'audio';
  return 'file';
}
export function trafficCatOfAtt(att) { return trafficCatOfMime(att && att.mime, att || {}); }
function _utf8Len(str) { try { return new TextEncoder().encode(str).length; } catch { return String(str).length; } }
function _bodyBytes(body) {
  if (body == null) return 0;
  if (typeof body === 'string') return _utf8Len(body);
  if (body instanceof Uint8Array || body instanceof ArrayBuffer) return body.byteLength;
  if (typeof body.size === 'number') return body.size; // Blob
  return 0;
}
export class TrafficMeter {
  constructor() { this.days = {}; this.session = { rx: 0, tx: 0 }; this.onChange = null; this._t = null; this._dirty = false; } // session — с запуска процесса (для живого индикатора)
  add(cat, rx = 0, tx = 0, ts = Date.now()) {
    rx = Math.max(0, Math.round(Number(rx) || 0)); tx = Math.max(0, Math.round(Number(tx) || 0));
    if (!rx && !tx) return;
    this.session.rx += rx; this.session.tx += tx;
    if (!TRAFFIC_CATS.includes(cat)) cat = 'app';
    const k = trafficDayKey(ts);
    const d = this.days[k] || (this.days[k] = {});
    const c = d[cat] || (d[cat] = { rx: 0, tx: 0 });
    c.rx += rx; c.tx += tx;
    this._dirty = true;
    if (!this._t) this._t = setTimeout(() => { this._t = null; this._flush(); }, 2000); // не пишем на диск на каждый байт
  }
  _flush() { if (!this._dirty) return; this._dirty = false; this._prune(); try { this.onChange && this.onChange(this); } catch {} }
  /** Немедленно отдать накопленное (перед уходом в фон/выходом). */
  flush() { if (this._t) { clearTimeout(this._t); this._t = null; } this._flush(); }
  _prune() { const keys = Object.keys(this.days).sort(); while (keys.length > TRAFFIC_KEEP_DAYS) delete this.days[keys.shift()]; }
  load(obj) { if (obj && typeof obj === 'object' && obj.days && typeof obj.days === 'object') this.days = obj.days; return this; }
  /** Влить сохранённое в уже накопленное (если запись с диска пришла позже первых запросов). */
  merge(obj) {
    if (!obj || typeof obj !== 'object' || !obj.days) return this;
    for (const k of Object.keys(obj.days)) { const src = obj.days[k] || {}; const d = this.days[k] || (this.days[k] = {});
      for (const c of Object.keys(src)) { const v = src[c] || {}; const t = d[c] || (d[c] = { rx: 0, tx: 0 }); t.rx += Number(v.rx) || 0; t.tx += Number(v.tx) || 0; } }
    return this;
  }
  toJSON() { return { v: 1, days: this.days }; }
  reset() { this.days = {}; this._dirty = true; this.flush(); }
  /** Сводка для экрана статистики: суммы по категориям за сегодня/7/30 дней/всё время + ряд по дням. */
  summary(now = Date.now(), daysBack = 30) {
    const zero = () => { const o = {}; for (const c of TRAFFIC_CATS) o[c] = { rx: 0, tx: 0 }; return o; };
    const periods = { today: zero(), week: zero(), month: zero(), total: zero() };
    const keys = Object.keys(this.days).sort();
    const today = trafficDayKey(now), weekAgo = trafficDayKey(now - 6 * 86400000), monthAgo = trafficDayKey(now - 29 * 86400000);
    for (const k of keys) {
      const d = this.days[k];
      for (const c of TRAFFIC_CATS) {
        const v = d[c]; if (!v) continue;
        const bump = (p) => { p[c].rx += v.rx; p[c].tx += v.tx; };
        bump(periods.total); if (k >= monthAgo) bump(periods.month); if (k >= weekAgo) bump(periods.week); if (k === today) bump(periods.today);
      }
    }
    const series = [];
    for (let i = daysBack - 1; i >= 0; i--) {
      const k = trafficDayKey(now - i * 86400000); const d = this.days[k] || {}; const row = { day: k, cats: {}, total: 0, detail: {} }; // detail: {cat:{rx,tx}} — для тапа по дню (моб. 2.1.149)
      for (const c of TRAFFIC_CATS) { const v = d[c]; const n = v ? v.rx + v.tx : 0; row.cats[c] = n; row.total += n; row.detail[c] = { rx: v ? v.rx : 0, tx: v ? v.tx : 0 }; }
      series.push(row);
    }
    const sum = (p) => { let rx = 0, tx = 0; for (const c of TRAFFIC_CATS) { rx += p[c].rx; tx += p[c].tx; } return { rx, tx, total: rx + tx }; };
    return { cats: TRAFFIC_CATS.slice(), periods, sums: { today: sum(periods.today), week: sum(periods.week), month: sum(periods.month), total: sum(periods.total) }, series, since: keys[0] || null };
  }
}
/** fetch-обёртка со счётчиком: tx = тело запроса (+заголовки), rx = Content-Length ответа,
 * а если сервер его не прислал — фактически прочитанное тело (json/text/arrayBuffer). */
export function meteredFetch(meter, cat, fetchImpl) {
  const f = fetchImpl || ((...a) => globalThis.fetch(...a));
  return async (url, opts) => {
    try { meter.add(cat, 0, _bodyBytes(opts && opts.body) + HTTP_OVERHEAD_TX); } catch {}
    const res = await f(url, opts);
    try {
      const cl = Number(res && res.headers && res.headers.get && res.headers.get('content-length')) || 0;
      if (cl > 0) meter.add(cat, cl + HTTP_OVERHEAD_RX, 0);
      else if (res && typeof res.text === 'function') {
        let counted = false; const count = (n) => { if (!counted) { counted = true; meter.add(cat, n + HTTP_OVERHEAD_RX, 0); } };
        const oText = res.text.bind(res), oAB = typeof res.arrayBuffer === 'function' ? res.arrayBuffer.bind(res) : null;
        res.text = async () => { const t = await oText(); count(_utf8Len(t)); return t; };
        res.json = async () => { const t = await oText(); count(_utf8Len(t)); return JSON.parse(t); };
        if (oAB) res.arrayBuffer = async () => { const b = await oAB(); count(b.byteLength); return b; };
      }
    } catch {}
    return res;
  };
}

// ── Перекличка в Банке Призраков ────────────────────────────────────────────
// Каждый пользователь должен хотя бы раз «отметиться» в Банке (POST /api/directory/register),
// чтобы его логин был виден в админке и ему можно было начислить 👻. Правила (чистые функции,
// одинаковые для десктопа и мобилки; сама запись хранится приложением):
//   • не зарегистрирован → пробуем не чаще раза в сутки (BANK_CHECK_RETRY_MS), пока не получится;
//   • зарегистрирован → в Банк не ломимся; лишь раз в BANK_CHECK_CONFIRM_MS подтверждаем, что запись
//     на месте (админ мог удалить пользователя из каталога — тогда зарегистрируемся заново).
export const BANK_CHECK_RETRY_MS = 24 * 60 * 60 * 1000;
export const BANK_CHECK_CONFIRM_MS = 30 * 24 * 60 * 60 * 1000;
export function bankCheckDue(rec, userId, now = Date.now()) {
  if (!rec || typeof rec !== 'object' || rec.userId !== userId) return true;
  if (rec.registeredAt) return now - Number(rec.registeredAt) >= BANK_CHECK_CONFIRM_MS;
  return !rec.lastTry || now - Number(rec.lastTry) >= BANK_CHECK_RETRY_MS;
}
export function bankCheckMark(rec, userId, ok, now = Date.now()) {
  const prev = (rec && rec.userId === userId) ? rec : {};
  return ok
    ? { userId, registeredAt: now, firstAt: prev.firstAt || now, lastTry: now, fails: 0 }
    : { userId, registeredAt: 0, firstAt: prev.firstAt || 0, lastTry: now, fails: (prev.fails || 0) + 1 }; // не вышло → снова по разу в сутки
}

// Разобрать адрес сервера: вернуть { scheme?, host, port? }. Принимает
// «host», «host:port», «http(s)://host[:port]».
function parseServerInput(input) {
  let s = String(input || '').trim().replace(/\/+$/, '');
  let scheme = null;
  const m = s.match(/^(https?):\/\/(.+)$/i); if (m) { scheme = m[1].toLowerCase(); s = m[2]; }
  const hm = s.match(/^([^/:]+)(?::(\d+))?/);
  return { scheme, host: hm ? hm[1] : s, port: hm && hm[2] ? Number(hm[2]) : null };
}
function candidateUrls({ scheme, host, port }) {
  const own = httpsOnlyHost(host);
  if (port) { const sch = scheme || (HTTPS_PORTS.includes(port) ? 'https' : 'http'); if (own && sch !== 'https') throw new Error(`Для ${host} допустим только https`); return [`${sch}://${host}:${port}`]; }
  const https = HTTPS_PORTS.map((p) => `https://${host}:${p}`);
  if (own || scheme === 'https') return https;
  return [...https, ...CLIENT_PORTS.filter((p) => !HTTPS_PORTS.includes(p)).map((p) => `http://${host}:${p}`)];
}
async function probeConfig(url, timeoutMs = 3500) {
  try {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), timeoutMs);
    const r = await fetch(url + '/_prizrak/client/v1/config', { signal: ctrl.signal });
    clearTimeout(t); return r.ok;
  } catch { return false; }
}

// Цитата внутри сообщения: {id, from, text}. Текст оригинала кладём КОРОТКИМ куском —
// плитка «в ответ на…» должна рисоваться даже там, где оригинала нет (не догрузилась
// история, собеседник его удалил, устройство новое). Целиком тащить незачем: это
// удвоило бы трафик на каждую цитату.
const REPLY_SNIPPET = 160;
// 00G: участник комнаты по её publicView (owner/admins/members/subscribers).
function isParticipantView(room, u) { return !!(room && u && (room.owner === u || (room.admins || []).includes(u) || (room.members || []).includes(u) || (room.subscribers || []).includes(u))); }
function replyRef(r) {
  if (!r || !r.id) return null;
  const out = { id: String(r.id).slice(0, 64) };
  if (r.from) out.from = String(r.from).slice(0, 128);
  const txt = String(r.text || '').replace(/\s+/g, ' ').trim();
  if (txt) out.text = txt.slice(0, REPLY_SNIPPET);
  if (r.kind) out.kind = String(r.kind).slice(0, 16);   // 'voice' | 'photo' | 'file' — если цитируем не текст
  // 2.1.167: «Ответить в личку» из группы/канала — откуда цитата (показываем «из группы «…»»; перейти к ней в личке нельзя).
  if (r.src && typeof r.src === 'object' && r.src.room) {
    const s = { room: String(r.src.room).slice(0, 128) };
    if (r.src.name) s.name = String(r.src.name).replace(/\s+/g, ' ').trim().slice(0, 64);
    if (r.src.kind === 'channel' || r.src.kind === 'group') s.kind = r.src.kind;
    out.src = s;
  }
  return out;
}
// 2.1.179: «переслано от» — кто автор оригинала и из какого чата. Едет внутри шифра (fw), у получателя — fwdFrom/fwdChat.
function fwdRef(f) {
  if (!f || !f.from) return null;
  const out = { from: String(f.from).slice(0, 200) };
  if (f.chat) out.chat = String(f.chat).replace(/\s+/g, ' ').trim().slice(0, 120);
  return out;
}
// 2.1.19 закрытые отложенные: метаданные замка на текст-заглушке {u: когда откроется, c: когда создано}
function tlMeta(tl){ if(!tl||typeof tl!=='object') return null; const u=Number(tl.u)||0, cc=Number(tl.c)||0; return u>0?{u,c:cc}:null; }
function fwdOut(fw) { return fw && typeof fw === 'object' && typeof fw.from === 'string' ? { fwdFrom: fw.from.slice(0, 200), fwdChat: typeof fw.chat === 'string' ? fw.chat.slice(0, 120) : null } : {}; }
function syncInnerFwd(inner) { if (inner && inner.fw && !inner.fwdFrom) { const o = fwdOut(inner.fw); if (o.fwdFrom) return { ...inner, ...o }; } return inner; }

const SELF_ONLY_T = new Set(['sync-sent', 'sync-read', 'alias', 'avatar', 'retention', 'sync-edit', 'draft', 'sync-pin', 'call-taken', 'chat-bg', 'cmseen']);
// Возможности этого клиента, объявляются в bundle устройства (аудит 2026-09-19, волна 5):
//   ek1 — эпох-ключи; rk1 — служебный rekey всегда подписан PGP-корнем (неподписанный от такого
//   устройства — подделка); dm1 — публикуем подписанный список своих устройств.
const CLIENT_CAPS = ['ek1', 'rk1', 'dm1', 'gk1']; // gk1 (00G): читает группы на общем ключе
const RK_STRICT_AT = Date.parse('2026-12-01T00:00:00Z'); // после — неподписанный rekey не принимаем ни от кого
const RK_WINDOW_MS = 10 * 60 * 1000;

export class PrizrakClient {
  // C2: по «голому» адресу (без порта) найти рабочий порт — опрашиваем кандидатов
  // ПАРАЛЛЕЛЬНО и берём первый рабочий по приоритету. Явный порт — используем как есть.
  static async resolveBaseUrl(input) {
    const parsed = parseServerInput(input);
    const urls = candidateUrls(parsed);
    if (urls.length === 1) return urls[0];
    const oks = await Promise.all(urls.map(async (u) => (await probeConfig(u)) ? u : null));
    const hit = oks.find(Boolean);
    if (!hit && httpsOnlyHost(parsed.host)) throw new Error(`Сервер ${parsed.host} недоступен по TLS (порты ${HTTPS_PORTS.join(', ')}). По http к нему не подключаемся.`);
    return hit || urls[0];
  }

  /** В1: сохранённый адрес нашего домена по http (подобран старой версией) → один раз переподобрать TLS-порт.
   * Возвращает true, если адрес сменился. Сервер недоступен по TLS → бросает (по http не идём). */
  async rebaseIfInsecure() {
    const p = parseServerInput(this.baseUrl);
    if (p.scheme !== 'http' || !httpsOnlyHost(p.host)) return false;
    const nb = await PrizrakClient.resolveBaseUrl(p.host);
    if (nb === this.baseUrl) return false;
    this.baseUrl = nb; return true;
  }
  constructor({ name, userId, baseUrl, bankBase, deviceId }) {
    Object.assign(this, { name, userId, baseUrl });
    this.homeBase = baseUrl; this.serverChoice = ''; this.clusterNodes = []; this._nodeFails = 0; // выбор ноды кластера (пусто = авто/основной домен)
    this.bankBase = bankBase || DEFAULT_BANK; // Банк Призраков (централизованный реестр валюты)
    this.traffic = new TrafficMeter(); this._fxCache = {}; // статистика трафика (см. TrafficMeter)
    this.deviceId = deviceId || null;         // MD1: id устройства (задаётся хостом; иначе одно-девайсный режим)
    this.hwid = null;                          // 🎁 отпечаток устройства (хеши) для бесплатного VPN — setHwid()
    this.identity = null; this.preKeys = null; this.token = null; this.isAdmin = false;
    this.deviceIdentity = null; this.devicePreKeys = null; // MD1: per-device ключи (подписаны PGP-корнем)
    this.sessions = new Map(); this.pendingHandshake = new Map();
    this.ws = null; this.relayUrl = null; this.cursor = 0; this.verified = {}; this.pins = {}; this.channelKeys = {}; this._gkRooms = new Set(); this._ak = null; this._akOk = new Map(); // 00G
    this._peerIdk = {};      // peerId → identityKey собеседника, под который построена сессия
    // ── ДОСТАВКА 2.0 (почтовый ящик с подтверждением) ──────────────────────────────────────
    // ackSeq — seq, до которого входящие ЗАПИСАНЫ НА ДИСК (текст → ratchet-состояние → ack серверу).
    //   Это и есть `since` на реконнекте: сервер переотдаёт всё после — потерь между «увидел» и
    //   «записал» больше нет. cursor остаётся «увидел» (для живого HTTP-опроса).
    // seen — недавние msgId (durable, пишется вместе с состоянием): повтор конверта отбрасываем ДО
    //   расшифровки; ratchet держит окно повторных ключей (crypto), так что и незамеченный повтор
    //   расшифруется, а не сломает сессию. qack — подтверждённые id очередей (квитанции/правки/…).
    // persistHook — ЕДИНСТВЕННАЯ точка записи состояния (задаёт приложение): сперва текст сообщений,
    //   потом serializeState(). Клиент сам ничего не пишет и не подтверждает серверу, пока хук не отработал.
    this.ackSeq = null; this.seen = []; this._seenSet = new Set(); this.qack = {};
    this.persistHook = null; this._pend = null; this._commitT = null; this._committing = false; this.commitDelayMs = 200;
    this.commitMinIntervalMs = 2000; this._lastCommitAt = 0; // не чаще раза в 2с (запись истории/состояния дорогая); force — при уходе в фон/выходе
    // ── ЭПОХ-КЛЮЧИ (EK) ── mine: свои ключи [{id,key,createdAt,activeAt}]; peers: {owner:{id:{key,createdAt}}};
    // sharedTo: {"peer|dev": {id: ts}}; pending: конверты без ключа (durable, ждут ключ). См. _ek*.
    this.ek = { mine: [], peers: {}, sharedTo: {}, pending: [], v2At: Date.now() }; // v2At: с какого момента ключи выдаются только производными
    this._ekNow = () => Date.now(); // подменяется в тестах (ротация 3/5 дней)
    // PURGE 2.0: метки «чат с пиром стёрт до seq/at» — всё старее из истории/догона отбрасываем (см. isPurgedEvent).
    this.purged = {}; this._purgeScan = new Set();
    // АВТОУДАЛЕНИЕ ЛИЧКИ (общее для пары): peer → { ttl, owner, at }. Владелец — кто включил; менять
    // может только он, пока не выключит. Сервер — источник истины (loadDmRetention), sys-сообщения — живые правки.
    this.dmRetention = {};
    this.favChunks = []; // чанки текущего бэкап-блоба Избранного (освобождаем при следующем бэкапе)
    this.forgetQ = []; // чанки, которые НЕ удалось освободить (нет сети / узел лёг) — повторяем, иначе место течёт
  }
  static get EK_ROTATE_MS() { return 3 * 86400e3; }   // через 3 дня создаём и раздаём следующий ключ
  static get EK_ACTIVE_MS() { return 5 * 86400e3; }   // через 5 дней переходим на него для отправки
  static get EK_KEEP_MS() { return 180 * 86400e3; }   // свои старые ключи храним 180 дней (ответы на запросы)
  static get SEEN_MAX() { return 3000; }
  _seenKey(env) { return env && env.msgId ? `${env.msgId}|${env.fromDevice || ''}|${env.toDevice || ''}` : null; }
  _isSeen(env) { const k = this._seenKey(env); return !!(k && this._seenSet.has(k)); }
  // seen двухъярусный: в памяти (_seenSet) — сразу (дедуп повторов), в durable-список (seen, уходит в
  // serializeState) — ТОЛЬКО после записи текста в commit. Иначе независимая запись состояния
  // (напр. после своей отправки) унесла бы «видел» на диск раньше текста → повтор после краша отброшен → потеря.
  _markSeen(env) {
    const k = this._seenKey(env); if (!k || this._seenSet.has(k)) return;
    this._seenSet.add(k);
    if (!this._pend) this._pend = { seq: 0, q: {}, ps: [], seenPend: [] };
    (this._pend.seenPend ||= []).push(k);
  }
  _promoteSeen(list) {
    for (const k of (list || [])) { if (!this.seen.includes(k)) this.seen.push(k); }
    while (this.seen.length > PrizrakClient.SEEN_MAX) { const old = this.seen.shift(); if (!this.seen.includes(old)) this._seenSet.delete(old); }
  }

  async init() {
    this.identity = await createIdentity(this.name, this.userId);
    this.preKeys = await publishPreKeys(this.identity, 20);
    return this;
  }
  get fingerprint() { return this.identity.fingerprint; }

  // ── Сохранение/восстановление состояния (запоминание входа) ───────────────
  serializeState() {
    const idk = this.identity.identityKey, ps = this.preKeys.privateState;
    const sessions = {}; for (const [peer, r] of this.sessions) sessions[peer] = r.serialize();
    return {
      v: 1, name: this.name, userId: this.userId, baseUrl: this.baseUrl, bankBase: this.bankBase, homeBase: this.homeBase || this.baseUrl, serverChoice: this.serverChoice || '',
      token: this.token, isAdmin: this.isAdmin, relayUrl: this.relayUrl, cursor: this.cursor, verified: this.verified, pins: this.pins, devMan: this._devMan || {}, authV: this.authV || null, channelKeys: this.channelKeys, gkRooms: [...(this._gkRooms || [])], authorKey: this._ak || null, peerIdk: this._peerIdk,
      ackSeq: this.ackSeq == null ? null : this.ackSeq, seen: this.seen.slice(-PrizrakClient.SEEN_MAX), qack: this.qack || {},
      ek: this._ekSerialize(), purged: this.purged || {}, dmRetention: this.dmRetention || {}, mediaPriv: this._mediaPriv || null, favChunks: this.favChunks || [], forgetQ: (this.forgetQ || []).slice(0, 20000),
      pendingHandshake: Object.fromEntries(this.pendingHandshake),
      pgp: this.identity.pgp, fingerprint: this.identity.fingerprint,
      identityKey: { priv: bytesToHex(idk.priv), pub: bytesToHex(idk.pub) },
      publicBundle: this.preKeys.publicBundle,
      privateState: {
        signedPreKey: { priv: bytesToHex(ps.signedPreKey.priv), pub: bytesToHex(ps.signedPreKey.pub) },
        oneTimePreKeys: ps.oneTimePreKeys.map((o) => ({ id: o.id, priv: bytesToHex(o.priv), pub: bytesToHex(o.pub) })),
      },
      // MD2: ключи ЭТОГО устройства должны переживать перезапуск (иначе на рестарте
      // сменится device-ключ, и сообщения, зашифрованные на прежний, не расшифруются).
      deviceId: this.deviceId || null,
      device: (this.deviceIdentity && this.devicePreKeys) ? {
        identityKey: { priv: bytesToHex(this.deviceIdentity.identityKey.priv), pub: bytesToHex(this.deviceIdentity.identityKey.pub) },
        publicBundle: this.devicePreKeys.publicBundle,
        privateState: {
          signedPreKey: { priv: bytesToHex(this.devicePreKeys.privateState.signedPreKey.priv), pub: bytesToHex(this.devicePreKeys.privateState.signedPreKey.pub) },
          oneTimePreKeys: this.devicePreKeys.privateState.oneTimePreKeys.map((o) => ({ id: o.id, priv: bytesToHex(o.priv), pub: bytesToHex(o.pub) })),
        },
      } : null,
      sessions,
    };
  }
  // Развернуть сохранённые device-ключи (общие с account-PGP) — для fromState/adopt.
  static _deserDevice(dev, pgp, name, userId) {
    return {
      deviceIdentity: { name, userId, pgp, identityKey: { priv: hexToBytes(dev.identityKey.priv), pub: hexToBytes(dev.identityKey.pub) } },
      devicePreKeys: {
        publicBundle: dev.publicBundle,
        privateState: {
          signedPreKey: { priv: hexToBytes(dev.privateState.signedPreKey.priv), pub: hexToBytes(dev.privateState.signedPreKey.pub) },
          oneTimePreKeys: dev.privateState.oneTimePreKeys.map((o) => ({ id: o.id, priv: hexToBytes(o.priv), pub: hexToBytes(o.pub) })),
        },
      },
    };
  }
  static fromState(state) {
    const c = new PrizrakClient({ name: state.name, userId: state.userId, baseUrl: state.baseUrl, bankBase: state.bankBase });
    c.homeBase = state.homeBase || state.baseUrl; c.serverChoice = state.serverChoice || ''; if (c.serverChoice) c.selectServer(c.serverChoice); // выбор ноды кластера
    c.token = state.token; c.isAdmin = state.isAdmin; c.relayUrl = state.relayUrl; c.cursor = state.cursor || 0; c.verified = state.verified || {}; c.pins = state.pins || {}; c._devMan = state.devMan || {}; c.authV = state.authV || undefined; c.channelKeys = state.channelKeys || {}; c._gkRooms = new Set(Array.isArray(state.gkRooms) ? state.gkRooms : []); c._ak = state.authorKey && state.authorKey.priv && state.authorKey.cert ? state.authorKey : null; c._peerIdk = state.peerIdk || {};
    c._mediaPriv = state.mediaPriv && typeof state.mediaPriv === 'object' ? state.mediaPriv : null; // 2.1.65: мой запрет приёма медиа (до ответа сервера)
    // ДОСТАВКА 2.0: состояние старого клиента (без ackSeq) → считаем записанным всё до прежнего
    // курсора (это то, что он и так больше не получил бы). Дальше ackSeq двигает только commit.
    c.ackSeq = (typeof state.ackSeq === 'number') ? state.ackSeq : (state.cursor || 0);
    c.qack = (state.qack && typeof state.qack === 'object') ? { ...state.qack } : {};
    for (const k of (Array.isArray(state.seen) ? state.seen : [])) if (typeof k === 'string' && !c._seenSet.has(k)) { c._seenSet.add(k); c.seen.push(k); }
    c._ekLoad(state.ek);
    c.purged = (state.purged && typeof state.purged === 'object') ? { ...state.purged } : {};
    c.dmRetention = (state.dmRetention && typeof state.dmRetention === 'object') ? { ...state.dmRetention } : {};
    c.favChunks = Array.isArray(state.favChunks) ? state.favChunks.slice() : [];
    c.forgetQ = Array.isArray(state.forgetQ) ? state.forgetQ.slice() : [];
    c.identity = {
      name: state.name, userId: state.userId, pgp: state.pgp, fingerprint: state.fingerprint,
      identityKey: { priv: hexToBytes(state.identityKey.priv), pub: hexToBytes(state.identityKey.pub) },
    };
    c.preKeys = {
      publicBundle: state.publicBundle,
      privateState: {
        signedPreKey: { priv: hexToBytes(state.privateState.signedPreKey.priv), pub: hexToBytes(state.privateState.signedPreKey.pub) },
        oneTimePreKeys: state.privateState.oneTimePreKeys.map((o) => ({ id: o.id, priv: hexToBytes(o.priv), pub: hexToBytes(o.pub) })),
      },
    };
    if (state.deviceId) c.deviceId = state.deviceId;
    if (state.device) { const d = PrizrakClient._deserDevice(state.device, state.pgp, state.name, state.userId); c.deviceIdentity = d.deviceIdentity; c.devicePreKeys = d.devicePreKeys; }
    for (const [peer, s] of Object.entries(state.sessions || {})) c.sessions.set(peer, RatchetSession.fromJSON(s));
    for (const [peer, h] of Object.entries(state.pendingHandshake || {})) c.pendingHandshake.set(peer, h);
    return c;
  }
  /**
   * Явный релогин (ввод пароля) создаёт СВЕЖИЙ клиент с пустыми ратчет-сессиями —
   * и тогда все прежние сообщения собеседников превращаются в «нет сессии»
   * (их нельзя расшифровать: forward secrecy). Если это тот же аккаунт на той же
   * машине, перенимаем сохранённые сессии из локального состояния, чтобы история
   * осталась читаемой и не сыпались предупреждения. Чужое состояние игнорируем.
   */
  adoptSessionsFrom(state) {
    if (!state || state.userId !== this.userId) return false;
    try {
      for (const [peer, s] of Object.entries(state.sessions || {})) if (!this.sessions.has(peer)) this.sessions.set(peer, RatchetSession.fromJSON(s));
      for (const [peer, h] of Object.entries(state.pendingHandshake || {})) if (!this.pendingHandshake.has(peer)) this.pendingHandshake.set(peer, h);
      this._peerIdk = { ...(state.peerIdk || {}), ...(this._peerIdk || {}) };
      this.verified = { ...(state.verified || {}), ...(this.verified || {}) };
      this.pins = { ...(state.pins || {}), ...(this.pins || {}) };
      this.channelKeys = { ...(state.channelKeys || {}), ...(this.channelKeys || {}) };
      // MD2: сохранить СТАБИЛЬНЫЕ ключи устройства при релогине (иначе device-ключ сменится).
      if (state.device && !this.deviceIdentity) { const d = PrizrakClient._deserDevice(state.device, this.identity.pgp, this.name, this.userId); this.deviceIdentity = d.deviceIdentity; this.devicePreKeys = d.devicePreKeys; if (!this.deviceId && state.deviceId) this.deviceId = state.deviceId; }
      // Продолжаем читать входящие с прежнего места — не перечитываем весь бэклог заново.
      if ((state.cursor || 0) > (this.cursor || 0)) this.cursor = state.cursor;
      const a = (typeof state.ackSeq === 'number') ? state.ackSeq : (state.cursor || 0);
      if (this.ackSeq == null || a > this.ackSeq) this.ackSeq = a;
      for (const k of (Array.isArray(state.seen) ? state.seen : [])) if (typeof k === 'string' && !this._seenSet.has(k)) { this._seenSet.add(k); this.seen.push(k); }
      if (state.qack && typeof state.qack === 'object') for (const [k, v] of Object.entries(state.qack)) if (!(this.qack[k] >= v)) this.qack[k] = v;
      this._ekLoad(state.ek); // ключи эпох переживают релогин
      return true;
    } catch { return false; }
  }

  _headers() { const h = { 'content-type': 'application/json' }; if (this.token) h.authorization = `Bearer ${this.token}`; return h; }
  /** fetch со счётчиком трафика для категории cat (см. TRAFFIC_CATS). */
  _fx(cat = 'app') { return this._fxCache[cat] || (this._fxCache[cat] = meteredFetch(this.traffic, cat)); }
  // Волна 1 (26.09, по образцу таймаутов Telegram): у _get/_post раньше НЕ БЫЛО таймаута — оборванный посреди запроса
  // TCP висел вечно, а с ним «крутилось» приложение. Теперь таймаут адаптивный: база 10 с (у нас есть запросы, которые
  // сами ходят по федерации/к узлам по 4–5 с); после ответа сжимается к max(2·RTT, 10 с); после таймаута удваивается
  // до 90 с; плюс поправка на размер тела (8 КБ/с). Ошибка — {code:'timeout'}.
  _reqTimeoutMs(bytes = 0) {
    const base = Math.min(90000, Math.max(10000, this._rto || 10000));
    return base + Math.ceil((Number(bytes) || 0) / 8192) * 1000;
  }
  async _timedFetch(fx, url, opts, bytes = 0) {
    const ms = this._reqTimeoutMs(bytes);
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    const t0 = Date.now();
    const timer = ac ? setTimeout(() => { try { ac.abort(); } catch {} }, ms) : null;
    if (timer && timer.unref) timer.unref();
    try {
      const res = await fx(url, ac ? { ...(opts || {}), signal: ac.signal } : (opts || {}));
      const rtt = Date.now() - t0; this._noteRtt(rtt);
      this._rto = Math.max(10000, Math.min(90000, 2 * (this._rtt || rtt))); // ответили — таймаут к 2·RTT (но ≥ 10 с)
      return res;
    } catch (e) {
      if (ac && ac.signal.aborted) { this._rto = Math.min(90000, (this._rto || 10000) * 2); const err = new Error('Сервер не ответил вовремя'); err.code = 'timeout'; err.timeout = ms; throw err; }
      throw e;
    } finally { if (timer) clearTimeout(timer); }
  }
  // 2.1.152 (журнал пользователя 28.09: «часы компьютера расходятся с сервером на 1042 с»): время ОТПРАВКИ (sts) бралось
  // с часов устройства. Часы отстают на 17 минут → каждое сообщение этого человека у всех вставало на 17 минут раньше,
  // то есть уезжало вверх, в уже прочитанное, и выглядело пропавшим. Теперь поправка по заголовку Date ответов своего
  // сервера (учитывается, только если расхождение больше минуты — иначе дрожание сети не трогаем).
  _noteSrvDate(res) {
    try { const t = Date.parse(res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('date') : ''); if (!Number.isFinite(t)) return; const sk = t - Date.now(); this._srvSkewMs = this._srvSkewMs == null ? sk : Math.round(this._srvSkewMs * 0.7 + sk * 0.3); } catch {}
  }
  /** Сейчас по часам сервера (мс); часы устройства верны (±60 с) — просто Date.now(). */
  nowMs() { const sk = Number(this._srvSkewMs); return Date.now() + (Number.isFinite(sk) && Math.abs(sk) > 60000 ? sk : 0); }
  clockSkewMs() { const sk = Number(this._srvSkewMs); return Number.isFinite(sk) && Math.abs(sk) > 60000 ? sk : 0; }
  async _post(path, payload, auth = true, cat = 'app') {
    const body = JSON.stringify(payload);
    const res = await this._timedFetch(this._fx(cat), `${this.baseUrl}${path}`, { method: 'POST', headers: auth ? this._headers() : { 'content-type': 'application/json' }, body }, body.length);
    this._noteSrvDate(res);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { if (auth) this._checkAuthLost(res.status, data); const e = new Error(data.error || `${path}: ${res.status}`); e.status = res.status; if (data.code) e.code = data.code; if (data.deletedAt) e.deletedAt = data.deletedAt; if (data.diedOn) e.diedOn = data.diedOn; if (data.sec) e.sec = data.sec; throw e; }
    return data;
  }
  async _get(path, cat = 'app') {
    const res = await this._timedFetch(this._fx(cat), `${this.baseUrl}${path}`, { headers: this._headers() });
    this._noteSrvDate(res);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { this._checkAuthLost(res.status, data); const e = new Error(data.error || `${path}: ${res.status}`); e.status = res.status; if (data.code) e.code = data.code; if (data.deletedAt) e.deletedAt = data.deletedAt; if (data.diedOn) e.diedOn = data.diedOn; throw e; }
    return data;
  }
  // Сервер завершил этот сеанс (токен отозван: смена пароля с отзывом, восстановление по фразе, выход с
  // другого устройства) — 401 «Нужен токен» при том, что токен у нас есть. Один раз сообщаем приложению
  // событием session-revoked: оно предлагает войти заново (аудит 2026-09-19, В6). onAuthLost — для хостов
  // без подписки на события (например, до connectRealtime).
  _checkAuthLost(status, data) {
    if (status !== 401 || !this.token || this._authLost) return;
    if (!/Нужен токен/.test(String((data && data.error) || ''))) return;
    this._authLost = true;
    const ev = { kind: 'session-revoked', at: Date.now() };
    if (typeof this.onAuthLost === 'function') { try { this.onAuthLost(ev); } catch {} return; }
    try { if (this._onEvent) this._onEvent(ev); } catch {}
  }

  // ── Аккаунт ────────────────────────────────────────────────────────────────
  async serverConfig() { const c = await this._get('/_prizrak/client/v1/config'); this.relayUrl = c.relayUrl || null; this.relayUrls = Array.isArray(c.relayUrls) ? c.relayUrls : null; this.udpSrvKnown = ('udp' in c); this.udpCfgSrv = (c.udp && c.udp.host) ? c.udp : null; this.clusterNodes = Array.isArray(c.clusterNodes) ? c.clusterNodes : []; return c; } // 2.1.25: адрес UDP для звонков с сервера (udpSrvKnown — сервер умеет это поле)

  // ── Выбор сервера кластера (как VPN-пикер страны) ──────────────────────────────────────────
  // Клиент может подключиться к КОНКРЕТНОЙ ноде по её домену 3-го уровня (spb.prizrak.im) с валидным
  // TLS (прямо или через Cloudflare-прокси — прозрачно). Пусто = авто (основной домен). При обрыве
  // выбранной ноды — автопереключение на ближайшую по пингу, иначе назад на авто.
  _baseForHost(host) { try { const u = new URL(this.homeBase || this.baseUrl); u.hostname = host; return u.origin; } catch { return 'https://' + host; } }
  serverChoiceHost() { return this.serverChoice || ''; }
  selectServer(host) {
    host = String(host || '').trim().toLowerCase();
    this._nodeFails = 0;
    if (!host) { this.serverChoice = ''; this.baseUrl = this.homeBase || this.baseUrl; return this.baseUrl; }
    this.serverChoice = host; this.baseUrl = this._baseForHost(host); return this.baseUrl;
  }
  async pingOne(host, timeoutMs = 2500) {
    const now = () => (globalThis.performance ? performance.now() : Date.now());
    const base = host ? this._baseForHost(host) : (this.homeBase || this.baseUrl);
    const t0 = now();
    try {
      const ctrl = new AbortController(); const tt = setTimeout(() => ctrl.abort(), timeoutMs);
      const r = await globalThis.fetch(base + '/_prizrak/client/v1/config', { signal: ctrl.signal, cache: 'no-store' }); clearTimeout(tt);
      if (!r || !r.ok) return null; return Math.round(now() - t0);
    } catch { return null; }
  }
  // Пинг всех выбираемых нод + «авто» (основной домен). Для UI-пикера.
  async pingClusterNodes({ timeoutMs = 2500 } = {}) {
    const nodes = Array.isArray(this.clusterNodes) ? this.clusterNodes : [];
    let homeHost = ''; try { homeHost = new URL(this.homeBase || this.baseUrl).hostname; } catch {}
    const [homeMs, ranked] = await Promise.all([
      this.pingOne('', timeoutMs),
      Promise.all(nodes.map(async (n) => ({ host: n.host, cc: n.cc || '', label: n.label || (n.host || '').split('.')[0].toUpperCase(), ms: await this.pingOne(n.host, timeoutMs) }))),
    ]);
    ranked.sort((a, b) => (a.ms == null ? 1e9 : a.ms) - (b.ms == null ? 1e9 : b.ms));
    return { home: { host: homeHost, ms: homeMs }, nodes: ranked, choice: this.serverChoice || '' };
  }
  // Если выбранная нода недоступна — переключиться на ближайшую живую, иначе на авто. true = адрес сменился.
  async _failoverIfDown() {
    if (!this.serverChoice) return false;
    if ((await this.pingOne(this.serverChoice, 2500)) != null) { this._nodeFails = 0; return false; }
    this._nodeFails = (this._nodeFails || 0) + 1;
    if (this._nodeFails < 2) return false;                       // один промах — ждём, вдруг сеть моргнула
    const others = (this.clusterNodes || []).filter((n) => n.host && n.host !== this.serverChoice);
    const alive = (await Promise.all(others.map(async (n) => ({ host: n.host, ms: await this.pingOne(n.host, 2500) })))).filter((x) => x.ms != null).sort((a, b) => a.ms - b.ms);
    this.selectServer(alive.length ? alive[0].host : '');       // ближайшая живая, иначе авто
    try { await this.serverConfig(); } catch {}
    return true;
  }
  // ── Резервная копия личности (шифруется паролем, хранится на сервере) ──────
  // Гарантирует, что вход на новом устройстве/после переустановки восстановит
  // ТЕ ЖЕ приватные ключи, совпадающие с опубликованным bundle. Без этого
  // повторный вход генерировал новые ключи → входящие не расшифровывались.
  _exportSecret() {
    const idk = this.identity.identityKey, ps = this.preKeys.privateState;
    return {
      pgp: this.identity.pgp, fingerprint: this.identity.fingerprint,
      identityKey: { priv: bytesToHex(idk.priv), pub: bytesToHex(idk.pub) },
      publicBundle: this.preKeys.publicBundle,
      privateState: {
        signedPreKey: { priv: bytesToHex(ps.signedPreKey.priv), pub: bytesToHex(ps.signedPreKey.pub) },
        oneTimePreKeys: ps.oneTimePreKeys.map((o) => ({ id: o.id, priv: bytesToHex(o.priv), pub: bytesToHex(o.pub) })),
      },
    };
  }
  _importSecret(sec) {
    this.identity = {
      name: this.name, userId: this.userId, pgp: sec.pgp, fingerprint: sec.fingerprint,
      identityKey: { priv: hexToBytes(sec.identityKey.priv), pub: hexToBytes(sec.identityKey.pub) },
    };
    this.preKeys = {
      publicBundle: sec.publicBundle,
      privateState: {
        signedPreKey: { priv: hexToBytes(sec.privateState.signedPreKey.priv), pub: hexToBytes(sec.privateState.signedPreKey.pub) },
        oneTimePreKeys: sec.privateState.oneTimePreKeys.map((o) => ({ id: o.id, priv: hexToBytes(o.priv), pub: hexToBytes(o.pub) })),
      },
    };
  }
  _makeBackup(password) { return sealJSON(deriveKeyFromPassword(password, this.userId), this._exportSecret()); }
  _openBackup(password, blob) { return openJSON(deriveKeyFromPassword(password, this.userId), blob); }

  // ── К3: вход без передачи пароля (сервер ≥2.1.46, флаг authV2 в /config) ───────
  async _serverAuthV2() {
    if (this._authV2 !== undefined) return this._authV2;
    try { const c = await this._get('/_prizrak/client/v1/config'); this._authV2 = !!c.authV2; } catch { this._authV2 = false; }
    return this._authV2;
  }
  /** Аккаунт ещё на старой схеме (пароль уходит на сервер при входе)? Тогда приложение один раз просит пароль. */
  async needsAuthUpgrade() {
    if (this.authV === 2 || !this.token) return false;
    if (!(await this._serverAuthV2())) return false;
    try { const r = await this._get('/_prizrak/client/v1/auth-status'); this.authV = r.authV; return r.authV !== 2; } catch { return false; }
  }
  /** Перевести аккаунт на вход v2 (пароль уходит на сервер последний раз, дальше — только authKey). */
  async upgradeAuth(password) {
    const { authKey, wrapKey } = derivePasswordKeys(password, this.userId);
    const r = await this._post('/_prizrak/client/v1/auth-upgrade', { password, authKey, keyBackup: this._makeBackupV2(wrapKey) });
    this.authV = 2; return r;
  }
  _makeBackupV2(wrapKey) { return 'v2:' + sealJSON(wrapKey, this._exportSecret()); }
  // Открыть копию ключей: v2 — ключом-обёрткой, старую — ключом из пароля (пока аккаунт не переведён).
  _openAnyBackup(blob, password, wrapKey) {
    if (typeof blob === 'string' && blob.startsWith('v2:')) return openJSON(wrapKey, blob.slice(3));
    return openJSON(deriveKeyFromPassword(password, this.userId), blob);
  }
  async register(password, { inviteCode } = {}) {
    if (await this._serverAuthV2()) {
      const { authKey, wrapKey } = derivePasswordKeys(password, this.userId);
      const d = await this._post('/_prizrak/client/v1/register', { userId: this.userId, authKey, inviteCode, publicBundle: this.preKeys.publicBundle, keyBackup: this._makeBackupV2(wrapKey) }, false);
      this.token = d.token; this.isAdmin = d.isAdmin; this.authV = 2;
      return d;
    }
    const keyBackup = this._makeBackup(password);
    const d = await this._post('/_prizrak/client/v1/register', { userId: this.userId, password, inviteCode, publicBundle: this.preKeys.publicBundle, keyBackup }, false);
    this.token = d.token; this.isAdmin = d.isAdmin; this.authV = 1;
    return d;
  }
  /** Смена пароля аккаунта. Сервер пустит только с устройства, подключённого ≥ 24 ч назад
   * (иначе бросит с code 'device-too-new' и availableAt). Копия личности перешифровывается новым паролем. */
  // revokeOthers — завершить все остальные сеансы (с 2.1.46 сервер это умеет, клиенты ≥2.1.103/2.1.141 перелогиниваются).
  async changePassword(oldPassword, newPassword, { revokeOthers = true } = {}) {
    if (typeof newPassword !== 'string' || newPassword.length < 8) throw new Error('Новый пароль должен быть не короче 8 символов');
    try {
      if (await this._serverAuthV2()) {
        const nk = derivePasswordKeys(newPassword, this.userId);
        const base = { newAuthKey: nk.authKey, deviceId: this.deviceId || null, keyBackup: this._makeBackupV2(nk.wrapKey), revokeOthers };
        let r;
        try { r = await this._post('/_prizrak/client/v1/change-password', { ...base, oldAuthKey: derivePasswordKeys(oldPassword, this.userId).authKey }); }
        catch (e) { if (e.code !== 'auth-v1') throw e; r = await this._post('/_prizrak/client/v1/change-password', { ...base, oldPassword }); } // аккаунт ещё v1: последний раз — паролем
        this.authV = 2; return r;
      }
      const keyBackup = this._makeBackup(newPassword);
      return await this._post('/_prizrak/client/v1/change-password', { oldPassword, newPassword, deviceId: this.deviceId || null, keyBackup, revokeOthers });
    } catch (e) {
      // _post отдаёт только текст ошибки — вытащим код из текста сервера для UI
      if (/больше суток/.test(String(e && e.message))) e.code = 'device-too-new';
      throw e;
    }
  }
  // ── 2.1.67: самоудаление аккаунта (отсрочка на сервере, отмена любым своим устройством) ──
  async requestAccountDeletion(password, { rooms = [], remoteRooms = [] } = {}) {
    const base = { rooms, remoteRooms };
    if (await this._serverAuthV2()) {
      try { return await this._post('/_prizrak/client/v1/account/delete', { ...base, authKey: derivePasswordKeys(String(password || ''), this.userId).authKey }); }
      catch (e) { if (e.code !== 'auth-v1') throw e; }
    }
    return this._post('/_prizrak/client/v1/account/delete', { ...base, password: String(password || '') });
  }
  async cancelAccountDeletion() { return this._post('/_prizrak/client/v1/account/delete-cancel', {}); }
  async accountDeletionStatus() { return this._get('/_prizrak/client/v1/account/delete-status'); }
  async adminDeleteUser(userId) { return this._post('/_prizrak/client/v1/admin/delete-user', { userId }); }
  /** Состояния собеседников пачкой: {id: {state, deletedAt?, diedOn?}}. Кэш — как у peerState. */
  async peerStates(ids, { fresh = false } = {}) {
    if (!this._pst) this._pst = new Map();
    const ttl = (st) => (st === 'ok' ? 600000 : st === 'unreachable' ? 60000 : 6 * 3600e3);
    const out = {}; const need = [];
    for (const id of [...new Set((ids || []).filter((x) => typeof x === 'string' && x.includes(':') && x !== this.userId && !PrizrakClient.isRoomId(x)))]) {
      const c = this._pst.get(id);
      if (!fresh && c && Date.now() - c._at < ttl(c.state)) { const o = { ...c }; delete o._at; out[id] = o; } else need.push(id);
    }
    for (let i = 0; i < need.length; i += 300) {
      try {
        const d = await this._post('/_prizrak/client/v1/peer-states', { userIds: need.slice(i, i + 300) });
        for (const [id, st] of Object.entries((d && d.states) || {})) { if (st && typeof st.state === 'string') { this._peerStateSet(id, st); out[id] = { ...st }; } }
      } catch { break; } // старый сервер — не знаем; спросим по одному при открытии чата
    }
    return out;
  }
  // ── 2.1.68: «цифровое наследство» ──
  async legacyGet() { return this._get('/_prizrak/client/v1/legacy'); }
  async legacySet(cfg) { return this._post('/_prizrak/client/v1/legacy', cfg || {}); }
  async legacyOff() { return this._post('/_prizrak/client/v1/legacy', { off: true }); }
  async legacyAway(until) { return this._post('/_prizrak/client/v1/legacy/away', { until: until || 0 }); }
  /** Запечатанное письмо наследнику: шифруем НА ЕГО ключ здесь; сервер хранит шифр и отдаст только после процедуры.
      includeArchive — положить в письмо ключ резервной копии истории (Ghost Drive): наследник сможет её открыть. */
  async legacySeal(heirId, letter, { includeArchive = false } = {}) {
    const b = await this.fetchBundle(heirId);
    if (!b || !b.pgpPublicKey) throw new Error('Не удалось получить ключ наследника');
    const pkg = { v: 1, from: this.userId, at: Date.now(), letter: String(letter || '').slice(0, 200000) };
    if (includeArchive) pkg.driveKey = bytesToHex(this._driveKey());
    const blob = await pgpEncrypt(b.pgpPublicKey, JSON.stringify(pkg));
    return this._post('/_prizrak/client/v1/legacy/sealed', { blob, forUser: heirId });
  }
  async legacyClearSeal() { return this._post('/_prizrak/client/v1/legacy/sealed', { clear: true }); }
  async legacyDuties() { const d = await this._get('/_prizrak/client/v1/legacy/duties'); return (d && d.duties) || []; }
  async legacyRespond(owner, action, extra = {}) { return this._post('/_prizrak/client/v1/legacy/respond', { owner, action, ...extra }); }
  /** Наследник: открыть письмо после исполнения. → {letter, from, at, hasArchive} */
  async legacyOpenSealed(owner) {
    const r = await this.legacyRespond(owner, 'sealed');
    if (!r || !r.sealed || !r.sealed.blob) return { letter: null, hasArchive: false };
    const pkg = JSON.parse(await pgpDecrypt(this.identity.pgp.privateKey, r.sealed.blob));
    this._legacyPkg = this._legacyPkg || {}; this._legacyPkg[owner] = { pkg, pointer: r.driveManifest || null };
    return { letter: pkg.letter || '', from: pkg.from || owner, at: pkg.at || null, hasArchive: !!(pkg.driveKey && r.driveManifest) };
  }
  /** Наследник: восстановить резервную копию истории ушедшего (если он её приложил). */
  async legacyRestoreArchive(owner) {
    let c = this._legacyPkg && this._legacyPkg[owner]; if (!c) { await this.legacyOpenSealed(owner); c = this._legacyPkg && this._legacyPkg[owner]; }
    if (!c || !c.pkg.driveKey || !c.pointer) throw new Error('Архива переписки в наследстве нет');
    const urls = await this.driveNodes(); if (!urls.length) throw new Error('нет доступных drive-узлов');
    return restoreJSONFromNodes(c.pointer, hexToBytes(c.pkg.driveKey), urls, this._fx('drive'));
  }
  async adminLegacyVeto(owner) { return this._post('/_prizrak/client/v1/admin/legacy-veto', { owner }); }
  // ── 2.1.68: «Войти через Призрак» — подтверждение входа на сайты, мои сайты, входы на сайты ──
  async oauthPending() { const d = await this._get('/_prizrak/client/v1/oauth/pending'); return (d && d.pending) || []; }
  async oauthAnswer(provider, reqId, { allow = false, choice = 0, profile = false, remember = false } = {}) { return this._post('/_prizrak/client/v1/oauth/answer', { provider, reqId, allow: !!allow, choice: Number(choice) || 0, profile: !!profile, remember: !!remember }); }
  async oauthQr(provider, reqId, nonce) { return this._post('/_prizrak/client/v1/oauth/qr', { provider, reqId, nonce }); }
  async oauthSites(op = 'list', args = {}) { return this._post('/_prizrak/client/v1/oauth/sites', { ...args, op }); }
  async oauthGrants(op = 'list', args = {}) { return this._post('/_prizrak/client/v1/oauth/grants', { ...args, op }); }
  async adminOauthSites() { const d = await this._get('/_prizrak/client/v1/admin/oauth-sites'); return (d && d.sites) || []; }
  async adminOauthBlock(client_id, blocked) { return this._post('/_prizrak/client/v1/admin/oauth-block', { client_id, blocked: !!blocked }); }
  static parseLoginQr(text) { const m = String(text || '').trim().match(/^prizrak-login:([a-z0-9.-]{1,253}(?::\d{1,5})?):([A-Za-z0-9_-]{8,64}):([A-Za-z0-9_-]{4,64})$/i); return m ? { provider: m[1].toLowerCase(), reqId: m[2], nonce: m[3] } : null; }
  async login(password) {
    // Отправляем и текущие (свежесгенерированные) ключи: если у сервера ещё нет
    // резервной копии (легаси-аккаунт), он примет их как авторитетные (re-key).
    if (await this._serverAuthV2()) {
      const { authKey, wrapKey } = derivePasswordKeys(password, this.userId);
      let d;
      try {
        d = await this._post('/_prizrak/client/v1/login', { userId: this.userId, authKey, publicBundle: this.preKeys.publicBundle, keyBackup: this._makeBackupV2(wrapKey) }, false);
      } catch (e) {
        if (e.code !== 'auth-v1') throw e;
        // Аккаунт ещё на старой схеме: входим паролем (последний раз) и сразу переводим на v2.
        d = await this._post('/_prizrak/client/v1/login', { userId: this.userId, password, publicBundle: this.preKeys.publicBundle, keyBackup: this._makeBackup(password) }, false);
        this.token = d.token; this.isAdmin = d.isAdmin;
        if (d.keyBackup) { try { this._importSecret(this._openAnyBackup(d.keyBackup, password, wrapKey)); } catch {} }
        try { await this._post('/_prizrak/client/v1/auth-upgrade', { password, authKey, keyBackup: this._makeBackupV2(wrapKey) }); this.authV = 2; d.authV = 2; d.upgraded = true; } catch { this.authV = 1; }
        return d;
      }
      this.token = d.token; this.isAdmin = d.isAdmin; this.authV = d.authV || 2;
      if (d.keyBackup) { try { this._importSecret(this._openAnyBackup(d.keyBackup, password, wrapKey)); } catch { /* другой пароль/битый бэкап — оставляем текущие ключи */ } }
      return d;
    }
    const keyBackup = this._makeBackup(password);
    const d = await this._post('/_prizrak/client/v1/login', { userId: this.userId, password, publicBundle: this.preKeys.publicBundle, keyBackup }, false);
    this.token = d.token; this.isAdmin = d.isAdmin;
    // Если бэкап уже есть — восстановить ИСХОДНУЮ личность (совпадёт с bundle).
    if (d.keyBackup) {
      try { this._importSecret(this._openBackup(password, d.keyBackup)); }
      catch { /* другой пароль/битый бэкап — оставляем текущие ключи */ }
    }
    return d;
  }

  // ── Экспорт/импорт копии аккаунта в файл (офлайн-восстановление) ───────────
  // Файл содержит userId (открыто, для деривации ключа) и запечатанную паролем
  // личность (те же приватные ключи). Хранить в безопасном месте — это доступ к аккаунту.
  exportBackupBlob(filePassword) {
    return { v: 1, kind: 'prizrak-account-backup', userId: this.userId, baseUrl: this.baseUrl,
      fingerprint: this.identity.fingerprint,
      blob: sealJSON(deriveKeyFromPassword(filePassword, this.userId), this._exportSecret()) };
  }
  static openBackupBlob(filePassword, file) {
    if (!file || !file.userId || !file.blob) throw new Error('Некорректный файл копии аккаунта');
    return openJSON(deriveKeyFromPassword(filePassword, file.userId), file.blob); // → секрет личности (бросит при неверном пароле)
  }
  // Восстановить личность из файла и войти на сервер (пароль аккаунта — для авторизации).
  async loginWithSecret(accountPassword, secret) {
    this._importSecret(secret);          // ставим ключи из файла ДО логина
    return this.login(accountPassword);  // login запушит нашу личность как keyBackup, если у сервера её нет
  }

  // ── B3: фраза восстановления (сид-фраза) ──────────────────────────────────
  // Аутентификатор фразы для сервера (сервер хранит его как второй «пароль»,
  // солёным хэшем — по фразе восстановление и сброс пароля). Сама фраза не уходит.
  _seedAuth(mnemonic) { return bytesToHex(sha256(new TextEncoder().encode('prizrak-seedauth|' + this.userId + '|' + normalizeMnemonic(mnemonic)))); }
  // Включить восстановление по фразе: генерируем фразу, запечатываем ею копию личности,
  // кладём копию + аутентификатор фразы на сервер. Возвращаем фразу для показа пользователю.
  // password — пароль аккаунта: с 2.1.45 сервер без него не даёт заменить уже включённую фразу (аудит В6).
  async enableSeedRecovery(password = null) {
    const mnemonic = generateMnemonic();
    const seedBackup = sealJSON(deriveKeyFromPassword(mnemonic, this.userId), this._exportSecret());
    // v2: вместо пароля — ключ входа (сервер хранит хэш именно его); старый аккаунт — пароль.
    let cred = password;
    if (password && (await this._serverAuthV2()) && this.authV !== 1) cred = derivePasswordKeys(password, this.userId).authKey;
    try { await this._post('/_prizrak/client/v1/seed-backup', { seedBackup, seedAuth: this._seedAuth(mnemonic), ...(cred ? { password: cred } : {}) }); }
    catch (e) { if (!(password && cred !== password && e.status === 401)) throw e; await this._post('/_prizrak/client/v1/seed-backup', { seedBackup, seedAuth: this._seedAuth(mnemonic), password }); } // аккаунт ещё v1
    return mnemonic;
  }
  // Восстановиться по фразе: сервер по аутентификатору фразы отдаёт копию личности и
  // ставит новый пароль, мы расшифровываем копию фразой и входим.
  async recoverBySeed(mnemonic, newPassword) {
    if (!isValidMnemonic(mnemonic)) throw new Error('Неверная фраза восстановления');
    const v2 = await this._serverAuthV2();
    const nk = v2 ? derivePasswordKeys(newPassword, this.userId) : null;
    const d = await this._post('/_prizrak/client/v1/recover-seed', { userId: this.userId, seedAuth: this._seedAuth(mnemonic), ...(v2 ? { newAuthKey: nk.authKey } : { newPassword }) }, false);
    const secret = openJSON(deriveKeyFromPassword(mnemonic, this.userId), d.seedBackup);
    this._importSecret(secret);
    this.token = d.token; this.isAdmin = d.isAdmin; this.authV = v2 ? 2 : 1;
    // Копия ключей под новым паролем (старая была под старым паролем и новым ключом не откроется).
    if (v2) { try { await this._post('/_prizrak/client/v1/key-backup', { authKey: nk.authKey, keyBackup: this._makeBackupV2(nk.wrapKey) }); } catch {} }
    return d;
  }

  // ── MD1: устройства (реестр per-device ключей под общим PGP-корнем) ─────────
  // Собрать и опубликовать bundle текущего устройства (свежий X25519 + prekeys,
  // подписанные корневым PGP). Вызывается после логина/регистрации.
  async publishDevice() {
    try { if (this.token) this._post('/_prizrak/client/v1/ghost-key', { ghostPub: this.ghostPubHex() }).catch(() => {}); } catch {} // К9: заверить ключ кошелька у своего сервера (один раз, дальше сервер менять не даст)
    if (!this.deviceId) return null; // одно-девайсный режим — реестр не трогаем
    if (!this.deviceIdentity) {
      this.deviceIdentity = createDeviceIdentity(this.identity);
      this.devicePreKeys = await publishPreKeys(this.deviceIdentity, 20);
    }
    const bundle = { ...this.devicePreKeys.publicBundle, deviceId: this.deviceId, caps: CLIENT_CAPS }; // ek1: эпох-ключи; rk1: rekey подписан; dm1: подписанный список устройств
    // 2.1.114: deviceInfo — чем является устройство (модель телефона, имя/модель компьютера, ОС). Задаёт приложение;
    // сервер хранит и отдаёт ТОЛЬКО владельцу — в «Мои устройства» видно, что есть что, а не пять раз «fox».
    let r = null; try { r = await this._post('/_prizrak/client/v1/devices/publish', { deviceId: this.deviceId, bundle, name: this.name, ...((this.deviceInfo || PrizrakClient.defaultDeviceInfo) ? { info: this.deviceInfo || PrizrakClient.defaultDeviceInfo } : {}) }); } catch {}
    if (this._manifestStale(r)) { try { await this.publishDeviceManifest(); } catch {} } // список устройств сменился / нас в нём нет → переподписать
    return bundle;
  }
  // 2.1.151 (расследование «на десктопе пропадают сообщения группы»): подписанный список устройств (dm1) мог быть
  // подписан БЕЗ этого устройства — телефон переподписал его, когда десктоп был вытеснен из реестра (лимит устройств)
  // или /devices не ответил. Раньше манифест переподписывался только по isNew/«манифеста нет», и устройство,
  // которого в нём нет, оставалось невидимым для собеседников НАВСЕГДА: per-device конверты (смешанный набор
  // устройств) на него не шли, ключи эпох ему не раздавались. Теперь: сервер отдаёт ids манифеста
  // (manifestIds; старый сервер — нет → переподписываем как раньше), и если нас там нет или в реестре есть
  // устройство вне манифеста — подписываем заново.
  _manifestStale(r) {
    if (!r || r.isNew || !r.manifest) return true;
    if (!Array.isArray(r.manifestIds)) return false; // старый сервер: только по isNew/наличию
    const ids = r.manifestIds.map(String);
    if (!ids.includes(String(this.deviceId))) return true;
    if (Array.isArray(r.deviceIds) && r.deviceIds.some((id) => !ids.includes(String(id)))) return true;
    return false;
  }
  /** Самопроверка (после (ре)коннекта и раз в час): мы есть в реестре и в подписанном списке? Нет → лечим. */
  async ensureDeviceListed() {
    if (!this.deviceId || !this.identity || !this.identity.pgp) return false;
    let r = null; try { r = await this._get(`/_prizrak/client/v1/devices?userId=${encodeURIComponent(this.userId)}`); } catch { return false; }
    const inRegistry = (r && r.devices || []).some((d) => d && d.deviceId === this.deviceId);
    const man = r && r.manifest; const ids = man && Array.isArray(man.ids) ? man.ids.map(String) : null;
    if (inRegistry && (!ids || ids.includes(String(this.deviceId)))) return false;
    this._log(`[devices] устройство ${this.deviceId} ${inRegistry ? 'нет в подписанном списке' : 'выпало из реестра'} → переопубликуем и переподпишем список`);
    if (!inRegistry) { try { await this.publishDevice(); } catch {} }
    try { await this.publishDeviceManifest(); } catch {}
    return true;
  }
  // К4 строго (волна 5): подписанный PGP-корнем список id своих устройств. Сервер (и федерация) отдают его
  // вместе с bundle'ами; собеседник принимает только устройства из списка. Так сервер не может
  // «воскресить» отозванное устройство — его bundle подписан корнем и сам по себе выглядит честно.
  async publishDeviceManifest() {
    if (!this.deviceId || !this.identity || !this.identity.pgp) return null;
    // 2.1.151: список берём НАПРЯМУЮ и при ошибке сети НЕ подписываем. Раньше myDevices() при сбое отдавал [] —
    // и устройство подписывало список «только я», вычёркивая остальные устройства аккаунта (десктоп переставал
    // получать сообщения, адресованные по устройствам, до следующей переподписи).
    const r = await this._get(`/_prizrak/client/v1/devices?userId=${encodeURIComponent(this.userId)}`);
    if (!r || !Array.isArray(r.devices)) throw new Error('devices: нет списка');
    const ids = r.devices.map((d) => d && d.deviceId).filter(Boolean).map(String);
    if (!ids.includes(String(this.deviceId))) ids.push(String(this.deviceId));
    ids.sort();
    const ts = Date.now();
    const sig = await pgpSign(this.identity.pgp.privateKey, new TextEncoder().encode(PrizrakClient._devManText(this.userId, ts, ids)));
    const man = { ts, ids, sig };
    await this._post('/_prizrak/client/v1/devices/manifest', man);
    this._devCache?.delete(this.userId);
    return man;
  }
  static _devManText(userId, ts, ids) { return `prizrak/devices|${userId}|${ts}|${ids.join(',')}`; }
  // Проверить манифест собеседника: подпись закреплённым корнем, свежесть, монотонность ts. Возвращает
  // список разрешённых id или null (манифеста нет/не проверился → без фильтра, как раньше).
  async _devManifestOk(userId, manifest, rootPgp) {
    this._devMan ||= {};
    const prev = this._devMan[userId] || null;
    if (!manifest || !Array.isArray(manifest.ids) || !manifest.sig || !Number.isFinite(Number(manifest.ts))) return prev ? prev.ids : null; // сервер «потерял» манифест → держим последний известный
    const ts = Number(manifest.ts); const ids = manifest.ids.map(String).slice(0, 64).sort();
    if (prev && prev.ts === ts && prev.sig === manifest.sig) return prev.ids;
    if (prev && ts < prev.ts) return prev.ids;                                   // откат на старый манифест — не принимаем
    if (ts > Date.now() + 5 * 60 * 1000 || !rootPgp) return prev ? prev.ids : null;
    let ok = false; try { ok = await pgpVerify(rootPgp, new TextEncoder().encode(PrizrakClient._devManText(userId, ts, ids)), manifest.sig); } catch {}
    if (!ok) return prev ? prev.ids : null;
    this._devMan[userId] = { ts, ids, sig: manifest.sig };
    return ids;
  }
  // Идемпотентно ПЕРЕ-опубликовать УЖЕ существующий bundle устройства (БЕЗ генерации
  // новых ключей). Зовём на каждом (ре)коннекте реалтайма: если сервер передеплоили и
  // он потерял реестр устройств, наше устройство снова станет видимым отправителям —
  // иначе fan-out просто перестаёт слать на него (баг «сообщения приходят не на все устройства»).
  _reannounceDevice() {
    if (!this.deviceId || !this.deviceIdentity || !this.devicePreKeys) return; // нет готового bundle — НЕ генерим (не ломаем сессии)
    const bundle = { ...this.devicePreKeys.publicBundle, deviceId: this.deviceId, caps: CLIENT_CAPS };
    this._post('/_prizrak/client/v1/devices/publish', { deviceId: this.deviceId, bundle, name: this.name })
      .then((r) => { if (r && Array.isArray(r.manifestIds) && this._manifestStale(r)) return this.publishDeviceManifest(); }) // 2.1.151: нас нет в подписанном списке → переподписать
      .catch(() => {});
  }
  // Список устройств пользователя, у которых bundle прошёл проверку подписи (PGP-корень).
  // MD5: кэшируем на короткий TTL, чтобы fan-out на группу не дёргал реестр на каждое
  // сообщение. Свежесть: при появлении нового устройства (пришло сообщение с новым
  // fromDevice) или отзыве — кэш сбрасывается. maxAgeMs:0 форсит свежий запрос.
  async deviceList(userId, { maxAgeMs = 5000 } = {}) {
    this._devCache ||= new Map();
    const c = this._devCache.get(userId);
    if (c && (Date.now() - c.at) < maxAgeMs) return c.devs;
    let devices = [], manifest = null;
    try { const r = await this._get(`/_prizrak/client/v1/devices?userId=${encodeURIComponent(userId)}`); devices = r.devices || []; manifest = r.manifest || null; } catch { devices = []; }
    const good = [];
    for (const d of devices) {
      if (!d || !d.bundle) continue;
      try { await verifyPreKeyBundle(d.bundle); good.push({ deviceId: d.deviceId, bundle: d.bundle, fp: fingerprintOf(d.bundle.pgpPublicKey) }); } catch { /* битая подпись — игнор */ }
    }
    // К4: все устройства должны быть подписаны ОДНИМ корнем — закреплённым (TOFU) для собеседника, нашим для себя.
    let rooted = this._filterByRoot(userId, good);
    // К4 строго: подписанный список устройств (если владелец его публикует) — только устройства из него.
    const rootPgp = userId === this.userId ? this.identity.pgp.publicKey : (rooted[0] && rooted[0].bundle.pgpPublicKey) || null;
    const allow = await this._devManifestOk(userId, manifest, rootPgp);
    if (allow) rooted = rooted.filter((d) => allow.includes(String(d.deviceId)));
    const okList = rooted.map(({ deviceId, bundle }) => ({ deviceId, bundle }));
    this._devCache.set(userId, { devs: okList, at: Date.now() });
    return okList;
  }
  // Сбросить кэш устройств пользователя, если увидели неизвестное ранее устройство.
  _maybeRefreshDev(userId, deviceId) {
    if (!deviceId || !this._devCache) return;
    const c = this._devCache.get(userId);
    if (c && !c.devs.some((d) => d.deviceId === deviceId)) this._devCache.delete(userId);
  }
  async revokeDevice(deviceId) { const r = await this._post('/_prizrak/client/v1/devices/revoke', { deviceId }); this._devCache?.delete(this.userId); try { await this.publishDeviceManifest(); } catch {} return r; }
  // MD6: свои устройства с метаданными (имя, когда добавлено, это ли устройство).
  async myDevices() {
    let devices = [];
    try { devices = (await this._get(`/_prizrak/client/v1/devices?userId=${encodeURIComponent(this.userId)}`)).devices || []; } catch { devices = []; }
    return devices.map((d) => ({ deviceId: d.deviceId, name: d.name || '', addedAt: d.addedAt || 0, updatedAt: d.updatedAt || 0, current: d.deviceId === this.deviceId, ...(d.info && typeof d.info === 'object' ? { info: d.info } : {}) }));
  }

  // ── E2E-сессии (MD2: per-устройство) ────────────────────────────────────────
  async fetchBundle(peerId) {
    const b = await this._get(`/_prizrak/client/v1/bundle?userId=${encodeURIComponent(peerId)}`);
    if (b && b.pgpPublicKey && !this._pinOk(peerId, b.pgpPublicKey, null)) throw new Error('Ключ собеседника сменился — сверьте код безопасности');
    return b;
  }
  // ── К4 (аудит 2026-09-19): закрепление ключей собеседников (TOFU) ─────────
  // При первом контакте запоминаем отпечаток PGP-корня собеседника. Все его устройства должны быть
  // подписаны этим корнем. Корень сменился → событие key-changed (приложение показывает «ключ
  // собеседника изменился»). Для контакта, которого вы ПРОВЕРИЛИ по коду безопасности, новый ключ не
  // принимается, пока вы не сверите его заново (acceptKeyChange/markVerified); для непроверенного —
  // предупреждаем и продолжаем (как Signal). Свой аккаунт: корень обязан совпадать с нашим.
  _pinOk(userId, pgpPublicKey, deviceId) {
    if (!userId || !pgpPublicKey) return true;
    const fp = fingerprintOf(pgpPublicKey);
    if (userId === this.userId) {
      if (fp === this.identity.fingerprint || fingerprintOf(this.identity.pgp.publicKey) === fp) return true;
      this._keyEvent({ kind: 'key-changed', userId, deviceId, oldFp: this.identity.fingerprint, newFp: fp, self: true, blocked: true });
      return false; // чужое «наше» устройство: не шифруем на него свои копии
    }
    this.pins ||= {};
    const pinned = this.pins[userId];
    if (!pinned) { this.pins[userId] = fp; return true; }
    if (pinned === fp) return true;
    const verified = !!(this.verified && this.verified[userId]);
    this._keyEvent({ kind: 'key-changed', userId, deviceId, oldFp: pinned, newFp: fp, verified, blocked: verified });
    if (verified) return false;
    this.pins[userId] = fp; // непроверенный контакт: предупредили — принимаем новый ключ
    return true;
  }
  _filterByRoot(userId, good) {
    if (!good.length) return good;
    const count = {}; for (const d of good) count[d.fp] = (count[d.fp] || 0) + 1;
    const common = Object.keys(count).sort((a, b) => count[b] - count[a])[0];
    let root;
    if (userId === this.userId) root = this.identity.fingerprint;
    else {
      this.pins ||= {};
      root = this.pins[userId];
      if (!root) { root = this.pins[userId] = common; }
      else if (!count[root]) { // у собеседника не осталось ни одного устройства со знакомым корнем — сменил ключ целиком
        const verified = !!(this.verified && this.verified[userId]);
        this._keyEvent({ kind: 'key-changed', userId, deviceId: null, oldFp: root, newFp: common, verified, blocked: verified });
        if (verified) return [];
        root = this.pins[userId] = common;
      }
    }
    for (const d of good) if (d.fp !== root) this._keyEvent({ kind: 'key-changed', userId, deviceId: d.deviceId, oldFp: root, newFp: d.fp, self: userId === this.userId, extraDevice: true, blocked: true });
    return good.filter((d) => d.fp === root);
  }
  _keyEvent(ev) {
    this._keyEvSeen ||= new Set();
    const k = ev.userId + '|' + ev.newFp; if (this._keyEvSeen.has(k)) return; this._keyEvSeen.add(k);
    try { if (this._onEvent) this._onEvent({ ...ev, at: Date.now() }); } catch {}
  }
  /** Пользователь сверил новый код безопасности и принимает новый ключ собеседника. */
  async acceptKeyChange(userId) {
    this._devCache?.delete(userId);
    const b = await this._get(`/_prizrak/client/v1/bundle?userId=${encodeURIComponent(userId)}`);
    const fp = fingerprintOf(b.pgpPublicKey);
    this.pins[userId] = fp; if (this.verified[userId]) this.verified[userId] = fp;
    return fp;
  }
  // Входящее рукопожатие: ключ отправителя должен совпадать с ключом устройства из его подписанного
  // списка устройств. Не совпал / устройства нет → событие key-unverified (проверка после приёма, мягко).
  async _checkHandshakeSender(from, fromDevice, ik) {
    try {
      if (!from || !ik) return;
      let ok = false;
      if (fromDevice) { const devs = await this.deviceList(from, { maxAgeMs: 0 }); ok = devs.some((d) => d.deviceId === fromDevice && d.bundle.identityKey === ik); }
      if (!ok) { try { const b = await this.fetchBundle(from); ok = !!b && b.identityKey === ik; } catch {} }
      if (!ok) this._keyEvent({ kind: 'key-unverified', userId: from, deviceId: fromDevice || null, newFp: 'ik:' + String(ik).slice(0, 32) });
    } catch {}
  }
  _addr(userId, deviceId) { return deviceId ? `${userId}|${deviceId}` : userId; }
  // Цели отправки: устройства получателя (по реестру) или один легаси-адрес (без
  // устройства) для старых собеседников без реестра — обратная совместимость.
  async _targetsFor(userId, maxAgeMs = 0) {
    let devs = [];
    try { devs = await this.deviceList(userId, maxAgeMs > 0 ? { maxAgeMs } : undefined); } catch { devs = []; }
    if (devs.length) return devs.map((d) => ({ deviceId: d.deviceId, bundle: d.bundle }));
    return [{ deviceId: null, bundle: null }];
  }
  // Гарантировать ратчет-сессию к адресу (userId|deviceId). Для device-адреса
  // инициатор — ЛИЧНОСТЬ УСТРОЙСТВА (deviceIdentity), для легаси — аккаунт-личность.
  async _ensureAddrSession(userId, deviceId, bundle) {
    const addr = this._addr(userId, deviceId);
    let b = bundle;
    if (!b) { try { b = await this.fetchBundle(userId); } catch { /* оффлайн — работаем со старой сессией */ } }
    if (!b) return; // нет bundle и нет сети — оставим что есть (или пропустим на отправке)
    if (this.sessions.has(addr)) {
      const known = this._peerIdk[addr];
      if (known === undefined || known === b.identityKey) { this._peerIdk[addr] = b.identityKey; return; }
      // ключ устройства/собеседника сменился → пересобрать сессию (ниже)
    }
    const myIdentity = deviceId ? (this.deviceIdentity || this.identity) : this.identity;
    const { ratchet, handshake } = await startSession(myIdentity, b);
    this.sessions.set(addr, ratchet); this.pendingHandshake.set(addr, handshake); this._peerIdk[addr] = b.identityKey;
  }
  _encryptForAddr(addr, plaintext) {
    const payload = serializeMessage(this.sessions.get(addr).encrypt(plaintext));
    const env = { type: 'message', payload };
    // handshake прикладываем к КАЖДОМУ сообщению, пока адрес не «подтвердил» сессию.
    if (this.pendingHandshake.has(addr)) env.handshake = this.pendingHandshake.get(addr);
    return env;
  }
  // Собрать конверты для всех устройств получателя (fan-out). Возвращает массив env.
  async _envelopesFor(peerId, obj, outerType, fo = null) {
    const msgId = obj.msgId || bytesToHex(randomBytes(8)); obj.msgId = msgId;
    // Время ОТПРАВКИ внутри E2E-конверта (sts): приёмник показывает его, а не момент приёма —
    // иначе догон спящего устройства красит всю переписку временем пробуждения («всё 16:55»).
    if (!obj.sts && !obj.edit && (obj.t === 'text' || obj.t === 'att' || obj.t === 'gift' || obj.t === 'sys')) obj.sts = this.nowMs(); // 2.1.152: по часам сервера
    const plaintext = JSON.stringify(obj);
    const targets = await this._targetsFor(peerId, fo && fo.devMaxAgeMs);
    const envs = [];
    // ── EK: все устройства собеседника понимают эпох-ключи → ОДИН конверт на всех (без сессий/порядка).
    // 2.1.122 (смешанный набор): раньше ОДНО старое устройство получателя переводило ВСЕ его устройства на ratchet
    // (а там — «замки», когда сессия ломается). Теперь EK получают все устройства, которые его понимают (копия
    // конверта на каждое, toDevice), а ratchet — только старые. Шифртекст EK один на всех копиях.
    let ekDone = null;
    if (obj.t !== 'hs') {
      const ekDevs = targets.filter((d) => this._ekCapable([d]));
      if (ekDevs.length) {
        try {
          await this._ekEnsure();
          await this._ekShareTo(peerId, ekDevs);
          const cur = ekDeriveFor(this._ekCurrent(), peerId); // ключ ТОЛЬКО для этого получателя
          const aad = `${this.userId}|${msgId}|${cur.id}`;
          const payload = ekEncrypt(cur.key, msgId, aad, plaintext);
          const mk = (dev) => { const env = { type: outerType, msgId, to: peerId, from: this.userId, ek: { id: cur.id }, payload }; if (dev) env.toDevice = dev; if (this.deviceId) env.fromDevice = this.deviceId; return env; };
          if (ekDevs.length === targets.length) return { msgId, envs: [mk(null)] }; // все понимают — как раньше, один конверт
          for (const d of ekDevs) envs.push(mk(d.deviceId));
          ekDone = new Set(ekDevs.map((d) => d.deviceId));
        } catch { envs.length = 0; ekDone = null; /* сбой EK-пути → ниже прежний путь (ratchet) для всех */ }
      }
    }
    for (const t of targets) {
      if (ekDone && ekDone.has(t.deviceId)) continue; // это устройство уже получило EK-копию
      try {
        await this._ensureAddrSession(peerId, t.deviceId, t.bundle);
        const addr = this._addr(peerId, t.deviceId);
        if (!this.sessions.has(addr)) continue; // оффлайн/нет bundle — пропускаем это устройство
        const env = this._encryptForAddr(addr, plaintext);
        env.type = outerType; env.msgId = msgId; env.to = peerId;
        if (t.deviceId) env.toDevice = t.deviceId;
        if (this.deviceId) env.fromDevice = this.deviceId;
        envs.push(env);
      } catch { /* одно устройство недоступно — не валим отправку остальным */ }
    }
    return { msgId, envs };
  }
  async _sendWrapped(peerId, obj, outerType = 'message', opts = null) {
    const { msgId, envs } = await this._envelopesFor(peerId, obj, outerType);
    let delivered = false, queued = false, stale = false, gone = null, goneInfo = null, unreachable = false;
    for (const env of envs) {
      if (opts && opts.redeliver) env.redeliver = true; // собеседник попросил повторить msgId → сервер кладёт новой строкой, не дедуплицирует
      try { const resp = await this._post('/_prizrak/client/v1/send', env); delivered = delivered || !!(resp && resp.delivered); queued = queued || !!(resp && resp.queued); stale = stale || !!(resp && resp.stale); }
      catch (e) { if (e && PrizrakClient.GONE_CODES.includes(e.code)) { gone = e.code; goneInfo = { deletedAt: e.deletedAt || null, diedOn: e.diedOn || null }; break; } }
    }
    // 2.1.66: ни одного конверта — узнаём почему: адресата нет/удалён (не шлём и не держим в очереди) или его сервер лежит.
    if (!envs.length && peerId !== this.userId && obj.t !== 'hs') {
      const st = await this.peerState(peerId, { fresh: true }).catch(() => null);
      if (st && PrizrakClient.GONE_CODES.includes(st.state)) { gone = st.state; goneInfo = { deletedAt: st.deletedAt || null, diedOn: st.diedOn || null }; }
      else if (st && st.state === 'unreachable') unreachable = true;
    }
    if (gone) this._peerStateSet(peerId, { state: gone, ...(goneInfo || {}) });
    return { msgId, delivered, queued, ...(stale ? { stale: true } : {}), ...(gone ? { gone, ...(goneInfo || {}) } : {}), ...(unreachable ? { unreachable: true } : {}) };
  }
  // ── 2.1.66: состояние собеседника: есть / нет такого / удалил аккаунт / памятный / сервер недоступен ──
  // Кэш: «ok» — 10 мин, «нет/удалён/памятный» — 6 ч (это навсегда, но дёшево перепроверить), «недоступен» — 1 мин.
  _peerStateSet(peerId, st) { if (!this._pst) this._pst = new Map(); this._pst.set(peerId, { ...st, _at: Date.now() }); }
  async peerState(peerId, { fresh = false } = {}) {
    if (!peerId || peerId === this.userId || PrizrakClient.isRoomId(peerId)) return { state: 'ok' };
    if (!this._pst) this._pst = new Map();
    const c = this._pst.get(peerId);
    const ttl = (st) => (st === 'ok' ? 600000 : st === 'unreachable' ? 60000 : 6 * 3600e3);
    if (!fresh && c && Date.now() - c._at < ttl(c.state)) { const o = { ...c }; delete o._at; return o; }
    let st = null;
    try { const d = await this._get(`/_prizrak/client/v1/peer-state?userId=${encodeURIComponent(peerId)}`); if (d && typeof d.state === 'string') st = { state: d.state, ...(d.deletedAt ? { deletedAt: d.deletedAt } : {}), ...(d.diedOn ? { diedOn: d.diedOn } : {}), ...(d.stale ? { stale: true } : {}) }; }
    catch (e) {
      // свой сервер старый (нет peer-state) — по bundle
      if (e && e.status === 404 && !e.code) {
        try { await this._get(`/_prizrak/client/v1/bundle?userId=${encodeURIComponent(peerId)}`); st = { state: 'ok' }; }
        catch (e2) { st = e2 && PrizrakClient.GONE_CODES.includes(e2.code) ? { state: e2.code } : (e2 && e2.status === 404 && !e2.code ? { state: 'no-such-user' } : (e2 && (e2.status >= 500 || e2.code === 'server-unreachable') ? { state: 'unreachable' } : null)); }
      } else if (e && e.status == null) return c ? { state: c.state } : { state: 'unknown' }; // нет сети у нас — не выдумываем
    }
    if (!st) return { state: 'unknown' };
    this._peerStateSet(peerId, st);
    return st;
  }
  static goneError(r) {
    const txt = { 'no-such-user': 'Такого пользователя нет', 'user-deleted': 'Пользователь удалил аккаунт', 'user-memorial': 'Аккаунт в память о пользователе — писать нельзя' };
    const e = new Error(txt[r.gone] || 'Получатель недоступен'); e.code = r.gone; e.gone = true; if (r.deletedAt) e.deletedAt = r.deletedAt; if (r.diedOn) e.diedOn = r.diedOn; return e;
  }

  // ── Квитанции доставки/прочтения ──────────────────────────────────────────
  async sendReceipt(to, msgIds, status) { try { return await this._post('/_prizrak/client/v1/receipt', { to, msgIds, status, ...(this.deviceId ? { dev: this.deviceId } : {}) }); } catch { return null; } } // 2.1.68: + устройство
  // Волна 3 (26.09): квитанции «прочитано» копятся по собеседнику и уходят одним запросом через 300 мс (или сразу при
  // {now:true} / ≥ 200 id); id, уже отправленные, не шлём повторно. Раньше каждый вызов = отдельный запрос (E2E-квитанции
  // на все устройства собеседника — заметный трафик при прокрутке и при «прослушано» по одному).
  async markRead(peerId, msgIds, { now = false } = {}) {
    if (!peerId || !msgIds || !msgIds.length) return null;
    if (!this._readSent) { this._readSent = new Map(); this._readQ = new Map(); }
    let sent = this._readSent.get(peerId); if (!sent) { sent = new Set(); this._readSent.set(peerId, sent); }
    const fresh = msgIds.filter((id) => id && !sent.has(id)); if (!fresh.length) return null;
    for (const id of fresh) { sent.add(id); if (sent.size > 5000) { const first = sent.values().next().value; sent.delete(first); } }
    let q = this._readQ.get(peerId); if (!q) { q = { ids: [], t: null, p: null, res: null }; this._readQ.set(peerId, q); }
    q.ids.push(...fresh);
    if (!q.p) q.p = new Promise((res) => { q.res = res; });
    const flush = async () => { const ids = q.ids; q.ids = []; q.t = null; const p = q.p, res = q.res; q.p = null; q.res = null; let r = null; try { r = await this.sendReceipt(peerId, ids, 'read'); } catch { for (const id of ids) sent.delete(id); } if (res) res(r); return p; };
    if (now || q.ids.length >= 200) { if (q.t) { clearTimeout(q.t); q.t = null; } return flush(); }
    if (!q.t) q.t = setTimeout(() => { flush().catch(() => {}); }, 300);
    return q.p;
  }
  /** Отправить всё накопленное «прочитано» немедленно (уход в фон / выход). */
  async flushReads() { if (!this._readQ) return; for (const [peerId, q] of this._readQ) if (q.ids.length) { if (q.t) { clearTimeout(q.t); q.t = null; } const ids = q.ids; q.ids = []; const res = q.res; q.p = null; q.res = null; try { const r = await this.sendReceipt(peerId, ids, 'read'); if (res) res(r); } catch { if (res) res(null); } } }
  // При получении личного сообщения — авто-квитанция «доставлено в приложение».
  _maybeAck(d) {
    if (!d || d.error || d.roomId || !d.msgId || !d.from || d.from === this.userId) return;
    const wants = d.kind === 'text' || (d.kind === 'attachment' && d.attachment && d.attachment.voice);
    if (!wants) return; // Не-голосовые ФАЙЛЫ квитанцию шлёт приложение (когда блоб ляжет на наш сервер).
    if (this._caughtUp === false) {
      // Догон спящего девайса: НЕ шлём по одной квитанции «доставлено» на каждое из сотен догоняемых
      // сообщений — это лавина на стороне собеседника (пугает народ). Копим и отправим ОДНИМ батчем
      // по пиру, когда догон закончится (_flushAcks в _endCatchup).
      if (!this._ackBuf) this._ackBuf = new Map();
      let s = this._ackBuf.get(d.from); if (!s) { s = new Set(); this._ackBuf.set(d.from, s); } s.add(d.msgId);
      return;
    }
    this.sendReceipt(d.from, [d.msgId], 'received');
  }
  _flushAcks() {
    if (!this._ackBuf || !this._ackBuf.size) return;
    const buf = this._ackBuf; this._ackBuf = new Map();
    for (const [peer, set] of buf) { const ids = [...set]; for (let i = 0; i < ids.length; i += 400) this.sendReceipt(peer, ids.slice(i, i + 400), 'received'); }
  }
  // Догон закончился → выпускаем накопленные квитанции (батчем) и отложенные пересборки сессий (по 1/пир).
  // 2.1.150: журнал синхронизации — хост (десктоп/телефон) подписывается через client.onLog и пишет в своё кольцо
  // логов. Ключевые факты догона (since/ack на коннекте, сколько кадров пришло, сколько добрано по HTTP), чтобы
  // «после включения ни одного сообщения» можно было разобрать по журналу, а не гадать.
  _log(line) { try { if (typeof this.onLog === 'function') this.onLog(String(line)); } catch {} }
  _endCatchup() {
    if (this._caughtUp) return;
    this._caughtUp = true;
    this._log(`[sync] догон завершён: кадров ${this._cuN || 0}, cursor=${this.cursor || 0}, ack=${this.ackSeq == null ? '-' : this.ackSeq}${this._cursorFrozen ? ', курсор заморожен (добор по HTTP)' : ''}`);
    if (this._catchupT) { clearTimeout(this._catchupT); this._catchupT = null; }
    this._flushAcks();
    this._flushReest();
    if (this._svcDefer && this._svcDefer.size) this._scheduleSvcFlush(2000); // служебные сигналы — после догона, по одному
  }
  // Запустить перенос блоба на сервер получателя (фон) + опрос прогресса отправки.
  async federateMedia(mediaId, toDomain) { return this._post('/_prizrak/client/v1/media/federate', { mediaId, toDomain }); }
  async pushStatus(mediaId) { return this._get(`/_prizrak/client/v1/media/push-status?mediaId=${encodeURIComponent(mediaId)}`); }
  // Статус наличия/приёма блоба на НАШЕМ сервере: { present, received, total }.
  async mediaHead(att) { const q = `id=${encodeURIComponent(att.mediaId)}${this._mediaOriginQ(att)}`; try { return await this._get(`/_prizrak/client/v1/media/head?${q}`); } catch { return { present: false }; } }
  // Убедиться, что блоб есть на НАШЕМ сервере (подтянуть с origin, если ещё нет).
  async ensureMedia(att, { delayMs = 1000 } = {}) {
    if (!att || !att.mediaId) return false;
    // Ждём терпеливо — большой файл на медленном канале переносится долго. Масштабируем
    // число попыток от размера (грубо ~100 КБ/с в худшем случае), от 1 мин до 1 часа.
    const tries = Math.min(3600, Math.max(60, att.size ? Math.ceil(att.size / (100 * 1024)) : 60));
    const q = `id=${encodeURIComponent(att.mediaId)}${this._mediaOriginQ(att)}`;
    for (let i = 0; i < tries; i++) {
      try { const r = await this._get(`/_prizrak/client/v1/media/head?${q}`); if (r && r.present) return true; } catch {}
      await new Promise((res) => setTimeout(res, delayMs));
    }
    return false;
  }

  // ── Личные сообщения ─────────────────────────────────────────────────────
  /**
   * Отправить текст. `preview` — карточка ссылки, СОБРАННАЯ ОТПРАВИТЕЛЕМ
   * (см. link-preview.js): едет внутри шифртекста, получатель никуда не ходит.
   */
  // Пере-доставить своё сообщение с ТЕМ ЖЕ msgId. Многодевайс: если у одного из
  // устройств собеседника сорвалась сессия (пришёл hs-пинг), пере-шлём недавние
  // исходящие — устройство, что пропустило, получит их, а где уже есть — гасится по id.
  async resendText(peerId, msgId, body, preview = null, opts = null) {
    const payload = { t: 'text', body: String(body), msgId }; if (preview) payload.preview = preview;
    if (opts && Number(opts.sts) > 0) payload.sts = Number(opts.sts); // 2.1.121: исходное время — повтор встаёт на своё место, а не «сейчас»
    return this._sendWrapped(peerId, payload, 'message', opts);
  }
  // Пере-доставить УЖЕ отправленное вложение с тем же msgId (после пересборки сессии).
  // Блоб не перезаливается — едут только mediaId+key+nonce внутри свежего E2E-конверта.
  async resendAtt(peerId, msgId, att, opts = null) {
    const meta = this._attResendMeta(msgId, att, opts);
    if (!meta) return null;
    return this._sendWrapped(peerId, meta, 'message', opts);
  }
  _attResendMeta(msgId, att, opts = null) {
    if (!att || !att.mediaId) return null;
    const origin = att._origin || att.origin || (this.userId.split(':')[1] || '');
    const meta = { t: 'att', msgId, mediaId: att.mediaId, key: att.key, nonce: att.nonce, filename: att.filename, mime: att.mime, size: att.size, voice: !!att.voice, origin };
    if (att.voice) { if (typeof att.dur === 'number') meta.dur = att.dur; if (Array.isArray(att.wave)) meta.wave = att.wave; }
    if (att.videoNote) { meta.videoNote = true; if (typeof att.dur === 'number') meta.dur = att.dur; }
    for (const k of ['albumId', 'albumCount', 'albumIdx', 'caption', 'w', 'h']) if (att[k] != null) meta[k] = att[k];
    if (!att.voice && !att.videoNote && typeof att.dur === 'number') meta.dur = att.dur;
    if (opts && Number(opts.sts) > 0) meta.sts = Number(opts.sts);
    return meta;
  }
  // 2.1.121: ЛЕЧЕНИЕ В ГРУППАХ. Участник не смог расшифровать моё групповое сообщение (сломалась сессия с его
  // устройством) → после пересборки сессии он просит повторить msgId (hs.want / rekey.want). Пере-доставляем
  // ТОЛЬКО ему (не всей группе) как групповое сообщение: тот же msgId и roomId, исходное время, redeliver —
  // сервер кладёт новой строкой; у остальных участников ничего не меняется.
  async _resendRoomInner(roomId, peerId, inner) {
    if (!roomId || !peerId || peerId === this.userId) return { sent: 0 };
    const { envs } = await this._envelopesFor(peerId, inner, 'room-message');
    for (const e of envs) { e.roomId = roomId; e.redeliver = true; }
    if (!envs.length) return { sent: 0 };
    await this._post('/_prizrak/client/v1/rooms/send', { roomId, envelopes: envs });
    return { sent: envs.length, msgId: inner.msgId };
  }
  async resendRoomText(roomId, peerId, msgId, body, opts = null) {
    const inner = { t: 'text', body: String(body), msgId };
    if (opts && opts.preview) inner.preview = opts.preview;
    if (opts && opts.reply) { const rt0 = replyRef(opts.reply); if (rt0) inner.rt = rt0; }
    const mn = mentionsRef(opts && opts.mentions); if (mn) inner.mn = mn;
    if (opts && Number(opts.sts) > 0) inner.sts = Number(opts.sts);
    return this._resendRoomInner(roomId, peerId, inner);
  }
  async resendRoomAtt(roomId, peerId, msgId, att, opts = null) {
    const meta = this._attResendMeta(msgId, att, opts);
    if (!meta) return { sent: 0 };
    return this._resendRoomInner(roomId, peerId, meta);
  }
  async send(peerId, text, preview = null, opts = null) {
    const payload = { t: 'text', body: text }; if (preview) payload.preview = preview;
    if (opts && opts.silent) payload.silent = true;   // «без звука»: у получателя не звякнет
    const rt = replyRef(opts && opts.reply); if (rt) payload.rt = rt;   // цитата
    { const fw = fwdRef(opts && opts.fwd); if (fw) payload.fw = fw; }   // 2.1.179: «переслано от»
    const r = await this._sendWrapped(peerId, payload);
    if (r.gone) throw PrizrakClient.goneError(r); // 2.1.66
    try { await this._selfSync(peerId, { ...payload, msgId: r.msgId }); } catch {}
    return r;
  }
  // Личное сообщение с ЗАДАННЫМ msgId (для офлайн-очереди/повтора). Если не ушло на
  // сервер (нет сети) — БРОСАЕТ, чтобы приложение оставило его в очереди. Дубли на
  // приёме гасятся по msgId, поэтому повтор безопасен.
  async sendTextWithId(peerId, msgId, text, preview = null, opts = null) {
    const payload = { t: 'text', body: text, msgId }; if (preview) payload.preview = preview;
    if (opts && opts.silent) payload.silent = true;
    const rt = replyRef(opts && opts.reply); if (rt) payload.rt = rt;
    { const fw = fwdRef(opts && opts.fwd); if (fw) payload.fw = fw; }   // 2.1.179
    const r = await this._sendWrapped(peerId, payload);
    if (r.gone) throw PrizrakClient.goneError(r); // 2.1.66: адресата нет / удалён / памятный — не в очередь
    if (!r.delivered && !r.queued) { const e = new Error(r.unreachable ? 'Сервер получателя недоступен' : 'offline'); if (r.unreachable) e.code = 'server-unreachable'; throw e; }
    try { await this._selfSync(peerId, { ...payload, msgId }); } catch {}
    return r;
  }

  // ── Отложенная отправка ──────────────────────────────────────────────────────
  // Шифруем СЕЙЧАС, а готовые конверты оставляем на СВОЁМ сервере — он отправит их в
  // назначенный момент, даже если это устройство выключено. Сервер видит только «кому»
  // и «когда»: текст зашифрован теми же ключами, что и обычное сообщение.
  //
  // Почему это безопасно по порядку: при EK-пути (все устройства собеседника умеют
  // эпох-ключи — сегодня это норма) расшифровка не зависит от очерёдности, поэтому
  // суточной давности конверт читается после сотни более новых. На старом ratchet-пути
  // выручает окно пропущенных ключей, но оно конечно — поэтому долгие отсрочки к
  // легаси-устройствам ненадёжны, о чём приложение предупреждает.
  //
  // mode: 'time' — отправить в момент at; 'online' — когда собеседник появится в сети
  // (at тогда крайний срок, после которого шлём всё равно).
  async scheduleText(peerId, text, { at, mode = 'time', silent = false, preview = null, msgId = null, id = null, reply = null } = {}) {
    const when = Number(at) || 0;
    if (mode === 'time' && !(when > Date.now())) throw new Error('время отправки должно быть в будущем');
    const payload = { t: 'text', body: text };
    if (preview) payload.preview = preview;
    if (silent) payload.silent = true;
    if (msgId) payload.msgId = msgId;
    { const rt = replyRef(reply); if (rt) payload.rt = rt; }   // цитата едет и в отложенном
    // Время сообщения = запланированное: получатель увидит «12:55», а не момент шифрования.
    // Для 'online' момент заранее неизвестен — оставляем пустым, UI возьмёт время приёма.
    if (mode === 'time') payload.sts = when;
    const { msgId: mid, envs } = await this._envelopesFor(peerId, payload, 'message');
    if (!envs.length) throw new Error('не удалось зашифровать (нет устройств собеседника)');
    // Копия себе — тем же отложенным пакетом, чтобы на своих устройствах сообщение
    // появилось ровно тогда же, когда уйдёт получателю.
    const selfKey = this._selfKey();
    if (this.deviceId && selfKey) {
      // sched:1 — метка «это отложенная копия». Без неё устройство, которое ставило
      // сообщение в очередь, отбрасывает конверт как собственное эхо (см. _decodeEnvelope)
      // — и у ОТПРАВИТЕЛЯ сообщение не появлялось в переписке вообще.
      envs.push({
        type: 'message', kind: 'selfsync', sched: 1, msgId: mid, to: this.userId, from: this.userId, fromDevice: this.deviceId,
        ...(peerId && peerId !== this.userId ? { sp: peerId } : {}),
        selfsync: sealJSON(selfKey, { t: 'sync-sent', to: peerId, sched: true, inner: { ...payload, msgId: mid } }),
      });
    }
    // selfBlob — то же самое под ключом аккаунта: список «Отложенные» читается на всех
    // МОИХ устройствах и больше нигде (сервер эту строку расшифровать не может).
    const selfBlob = selfKey ? sealJSON(selfKey, { kind: 'text', text, peer: peerId, at: when, mode, silent: !!silent, msgId: mid }) : '';
    const r = await this._post('/_prizrak/client/v1/schedule', { id: id || undefined, at: when, mode, peer: peerId, msgId: mid, envelopes: envs, selfBlob });
    return { id: r.id, msgId: mid, at: r.at, mode: r.mode };
  }
  // Список отложенных (мои, с расшифрованным текстом). Сервер отдаёт метаданные + selfBlob.
  async listScheduled() {
    const r = await this._get('/_prizrak/client/v1/scheduled');
    const key = this._selfKey();
    return (r.items || []).map((it) => {
      let body = null;
      if (key && it.selfBlob) { try { body = openJSON(key, it.selfBlob); } catch {} }
      return { id: it.id, at: it.at, mode: it.mode, peer: it.peer, roomId: it.roomId, msgId: it.msgId, createdAt: it.createdAt,
               text: (body && body.text) || '', silent: !!(body && body.silent) };
    });
  }
  async cancelScheduled(id) { const r = await this._post('/_prizrak/client/v1/schedule/cancel', { id }); return !!(r && r.ok); }

  // ── ЗАКРЫТЫЕ ОТЛОЖЕННЫЕ СООБЩЕНИЯ (time-lock) ────────────────────────────────
  // Получатель видит сообщение СРАЗУ — размытым, под замком, с таймером обратного отсчёта;
  // прочитать сможет только когда НАШ сервер (по СВОИМ часам) отдаст текст в момент unlockAt.
  // Защита от подделки времени железная: до срока контента физически нет на устройстве
  // получателя (перевод часов на компе/телефоне ничего не даёт). Только ЛИЧНЫЕ чаты.
  //   1) заглушка {t:'text', body:'', tl:{u,c}} — уходит получателю сейчас;
  //   2) настоящий текст {t:'tl-open', ref:msgId, body} — отложенной доставкой на свой сервер
  //      (горизонт до 15 лет, flag timelock), сервер отдаёт его получателю в момент unlockAt.
  async sealTimeLock(peerId, text, unlockAt, opts = null) {
    const when = Number(unlockAt) || 0;
    if (!(when > Date.now() + 30000)) throw new Error('дата открытия должна быть в будущем');
    if (when > Date.now() + 15 * 365 * 24 * 3600 * 1000) throw new Error('максимальный срок — 15 лет');
    const msgId = bytesToHex(randomBytes(8));
    const createdAt = this.nowMs();
    // 1) Заглушка получателю сейчас — замок + таймер, без текста.
    const stub = { t: 'text', body: '', msgId, tl: { u: when, c: createdAt } };
    const r = await this._sendWrapped(peerId, stub);
    if (r.gone) throw PrizrakClient.goneError(r);
    if (!r.delivered && !r.queued) { const e = new Error(r.unreachable ? 'Сервер получателя недоступен' : 'offline'); if (r.unreachable) e.code = 'server-unreachable'; throw e; }
    try { await this._selfSync(peerId, { ...stub }); } catch {}
    // 2) Настоящий текст — отложенной доставкой, сервер отдаст в момент when (его часы = гейт).
    const open = { t: 'tl-open', ref: msgId, body: text };
    if (opts && opts.preview) open.preview = opts.preview;
    const { envs } = await this._envelopesFor(peerId, open, 'message');
    if (!envs.length) throw new Error('не удалось зашифровать (нет устройств собеседника)');
    // Копия себе тем же отложенным пакетом — мои устройства раскроют сообщение ровно в срок.
    const selfKey = this._selfKey();
    if (this.deviceId && selfKey) {
      envs.push({ type: 'message', kind: 'selfsync', sched: 1, msgId, to: this.userId, from: this.userId, fromDevice: this.deviceId,
        ...(peerId && peerId !== this.userId ? { sp: peerId } : {}),
        selfsync: sealJSON(selfKey, { t: 'sync-sent', to: peerId, sched: true, inner: open }) });
    }
    const res = await this._post('/_prizrak/client/v1/schedule', { id: 'tl_' + msgId, at: when, mode: 'time', peer: peerId, msgId, timelock: 1, envelopes: envs, selfBlob: '' });
    return { msgId, unlockAt: when, createdAt, schedId: (res && res.id) || ('tl_' + msgId) };
  }
  // Отправитель отменяет закрытое сообщение до срока (текст на сервере снимается; заглушку у
  // получателя гасим обычным удалением на стороне приложения по msgId).
  async cancelTimeLock(msgId) { try { return await this.cancelScheduled('tl_' + msgId); } catch { return false; } }

  // Стабильный симметричный ключ САМОСИНХРОНИЗАЦИИ: выводится из корневого ключа
  // аккаунта (identityKey.priv) — ОДИНАКОВ на всех устройствах пользователя. Поэтому
  // self-sync не зависит от попарных ратчет-сессий и НИКОГДА не бьётся «замком».
  _selfKey() {
    if (this._selfK) return this._selfK;
    const priv = this.identity && this.identity.identityKey && this.identity.identityKey.priv;
    if (!priv) return null;
    this._selfK = sha256(concatBytes(new TextEncoder().encode('prizrak-self-sync-v1:' + this.userId), priv));
    return this._selfK;
  }
  // MD3/MD4/MD-selfsync: разослать служебный объект на СВОИ ДРУГИЕ устройства.
  // ОДИН конверт, симметрично зашифрованный аккаунт-ключом, БЕЗ toDevice → сервер
  // кладёт его с toDevice=NULL и раздаёт ВСЕМ моим устройствам (inbox-фильтр
  // toDevice IS NULL OR =mine). Любое моё устройство всегда расшифрует общим ключом —
  // синхронизация надёжная, без зависимости от состояния сессий.
  // PURGE 2.0: extra.sp — открытая подсказка «эта selfsync-строка относится к личке с пиром sp» (сервер и так
  // видит, кому я пишу — новой метаданной нет), extra.msgId — msgId сообщения для sync-sent. Без них сервер не
  // мог стереть свои копии при удалении чата (msgId был случайным) — аудит 2026-09-10.
  async _selfBroadcast(obj, extra = null) {
    if (!this.deviceId) return; // одно-девайсный режим — синкать некому
    const key = this._selfKey(); if (!key) return;
    const env = {
      type: 'message', kind: 'selfsync', msgId: (extra && extra.msgId) || obj.msgId || bytesToHex(randomBytes(8)),
      to: this.userId, from: this.userId, fromDevice: this.deviceId,
      selfsync: sealJSON(key, obj),
    };
    if (extra && extra.sp && extra.sp !== this.userId) env.sp = extra.sp;
    try { await this._post('/_prizrak/client/v1/send', env); } catch { /* нет сети — не критично */ }
  }
  _spOf(peer) { return peer && peer !== this.userId ? { sp: peer } : null; }
  // 2.1.150: эфемерный сигнал своим устройствам (сервер ≥ 2.1.71: не хранится, только живым сокетам). Запечатан ключом
  // аккаунта. Старый сервер (404) — молча ничего. Используется для «чат открыт у меня — не уведомляйте» (chat-focus).
  async selfSignal(obj) {
    if (!this.deviceId || this._selfSignalOff) return false;
    const key = this._selfKey(); if (!key) return false;
    try { await this._post('/_prizrak/client/v1/self/signal', { device: this.deviceId, data: sealJSON(key, { ...obj, dev: this.deviceId, at: Date.now() }) }); return true; }
    catch (e) { if (e && e.status === 404) this._selfSignalOff = true; return false; }
  }
  /** «У меня открыт и виден чат peer» (peer=null — закрыл/отвлёкся). Другие мои устройства молчат по этому чату до until. */
  chatFocus(peer, ttlMs = 120000) { return this.selfSignal({ t: 'chat-focus', peer: peer || null, until: peer ? Date.now() + ttlMs : 0 }); }
  _onSelfSignal(m) {
    const key = this._selfKey(); if (!key || !m || typeof m.data !== 'string') return;
    let obj; try { obj = openJSON(key, m.data); } catch { return; }
    if (!obj || typeof obj !== 'object' || obj.dev === this.deviceId) return;
    if (obj.t === 'chat-focus') {
      this._focusElsewhere ||= new Map();
      // Один маркер на устройство: новый чат/«отвлёкся» снимает прежний маркер этого устройства.
      for (const [k, v] of this._focusElsewhere) if (v.dev === obj.dev) this._focusElsewhere.delete(k);
      if (obj.peer && obj.until > Date.now()) this._focusElsewhere.set(obj.peer, { dev: obj.dev, until: Number(obj.until) || 0 });
      this._emit({ kind: 'chat-focus', peer: obj.peer || null, until: Number(obj.until) || 0, device: obj.dev || null });
    }
  }
  /** Чат peer сейчас открыт и виден на ДРУГОМ моём устройстве? (для тишины уведомлений) */
  chatOpenElsewhere(peer) { const v = this._focusElsewhere && this._focusElsewhere.get(peer); return !!(v && v.until > Date.now()); }

  // Досылка своей копии на сервер: сообщение у нас есть, а серверной копии нет (в момент отправки
  // не было сети, или POST не дошёл). Приложение находит такие при сверке истории и зовёт это —
  // тогда сообщение перестаёт существовать в одном экземпляре. Личка и группы.
  async resyncSentCopy(threadId, msg, isRoom = false) {
    if (!msg || !msg.id) return false;
    const inner = msg.kind === 'att' && msg.att
      ? { ...msg.att, t: 'att', msgId: msg.id }
      : { t: 'text', body: String(msg.text || ''), msgId: msg.id, ...(msg.preview ? { preview: msg.preview } : {}), ...(msg.silent ? { silent: true } : {}), ...(msg.reply ? { rt: msg.reply } : {}) };
    try {
      if (isRoom) await this._selfBroadcast({ t: 'sync-sent', roomId: threadId, inner }, { msgId: msg.id });
      else await this._selfSync(threadId, inner);
      return true;
    } catch { return false; }
  }
  // MD3: копия своего исходящего → на свои устройства (показать как «моё»).
  // msgId конверта = msgId сообщения ВСЕГДА (и для Избранного): иначе строку на сервере нельзя удалить по id,
  // а догрузка истории воскрешает удалённое (тумбстон сверяется по msgId).
  async _selfSync(peerId, inner) { return this._selfBroadcast({ t: 'sync-sent', to: peerId, inner }, { ...(peerId && peerId !== this.userId ? { sp: peerId } : {}), msgId: (inner && inner.msgId) || null }); }
  // MD4: пометка «чат прочитан» → на свои устройства (обнулить непрочитанные).
  async markReadSync(convId) { return this._selfBroadcast({ t: 'sync-read', peer: convId }, this._spOf(convId)); }
  async syncCmSeen(seen) { return this._selfBroadcast({ t: 'cmseen', seen: seen || {}, at: Date.now() }); } // 18.10: разослать карту прочитанных комментариев своим устройствам
  // Многодевайсность квитанций: пришедшую от собеседника квитанцию (received/read)
  // дублируем на СВОИ другие устройства через self-sync. Серверная очередь квитанций
  // одноразовая (drainReceipts) — её выгребает первое опросившее устройство, поэтому
  // офлайн-девайс иначе НИКОГДА не узнает, что сообщение доставлено/прочитано.
  async _fanoutReceipt(peer, msgIds, status, at) {
    try {
      if (!peer || !Array.isArray(msgIds) || !msgIds.length) return;
      // ТОЛЬКО 'read' (синие галки). 'received'/'server' НЕ рассылаем: 'received' прилетает
      // на КАЖДОЕ доставленное сообщение — при разгребании очереди это сотни self-broadcast'ов
      // разом (флуд/зависание). 'server' — ack своего же отправления.
      if (status !== 'read') return;
      if (peer === this.userId) return; // «Избранное» (чат с собой) — квитанции бессмысленны
      // Дедуп: не рассылаем повторно одну и ту же (peer|msgId|read). LRU на ~500 записей.
      this._rcptFan = this._rcptFan || new Set();
      const fresh = [];
      for (const id of msgIds) { const k = peer + '|' + id; if (!this._rcptFan.has(k)) { this._rcptFan.add(k); fresh.push(id); } }
      if (!fresh.length) return;
      if (this._rcptFan.size > 500) { const it = this._rcptFan.values(); for (let i = 0; i < 200; i++) this._rcptFan.delete(it.next().value); }
      await this._selfBroadcast({ t: 'sync-receipt', peer, msgIds: fresh, status: 'read', at: at || Date.now() }, this._spOf(peer));
    } catch {}
  }
  // Черновик (несохранённый ввод) → на свои устройства, как в Telegram. peer — id чата
  // (userId собеседника или roomId группы); пустой text снимает черновик.
  async syncDraft(peer, text, roomId = null) { return this._selfBroadcast({ t: 'draft', peer, roomId: roomId || null, text: String(text || ''), at: Date.now() }, roomId ? null : this._spOf(peer)); }
  // Локальный псевдоним контакта («жена», «сын») — приватный, синхронизируется
  // ТОЛЬКО между устройствами владельца (self-broadcast), собеседник его не видит.
  async setContactAlias(peer, name) { return this._selfBroadcast({ t: 'alias', peer, name: name || '' }, this._spOf(peer)); }
  // Локальный аватар контакта (подмена «только у меня») — синхронизируется между
  // своими устройствами, как псевдоним. uri = {mime,data} (base64) или null (снять).
  async setContactAvatar(peer, uri) { return this._selfBroadcast({ t: 'avatar', peer, uri: uri || null }, this._spOf(peer)); }
  // Срок автоочистки ЛИЧНОГО чата — синхронизация между своими устройствами (как псевдоним).
  // Хранится только у нас (E2E), на сервере в открытом виде НЕ лежит. '' = выключено.
  async setContactRetention(peer, ttl) { return this._selfBroadcast({ t: 'retention', peer, ttl: ttl || '' }, this._spOf(peer)); }
  // ── АВТОУДАЛЕНИЕ ЛИЧКИ 2.0: общий срок для обоих участников ────────────────────────────────────
  // 1) сервер: запись владельца (403, если срок уже включил собеседник) + перенос на сервер пира;
  // 2) E2E системное сообщение собеседнику (все его устройства видят «X установил автоудаление через N»)
  //    + selfsync-копия на свои устройства. ttl '' — выключить (снимает владельца, дальше может любой).
  async setDmRetention(peer, ttl) {
    if (!peer || peer === this.userId) return { error: 'нет пира' };
    let r; try { r = await this._post('/_prizrak/client/v1/conversation/retention', { peer, ttl: ttl || '' }); }
    catch (e) { const msg = (e && e.message) || String(e); return { error: msg, denied: /403|собеседник/i.test(msg) }; }
    const rec = { ttl: r.ttl || '', owner: r.owner || null, at: r.at || Date.now() };
    this.dmRetention[peer] = rec;
    const payload = { t: 'sys', sys: 'retention', ttl: rec.ttl, by: this.userId, at: rec.at };
    let sent = null; try { sent = await this._sendWrapped(peer, payload); } catch {}
    try { await this._selfSync(peer, { ...payload, msgId: (sent && sent.msgId) || bytesToHex(randomBytes(8)) }); } catch {}
    this._track({ p: Promise.resolve() }); this.commit({ force: true }).catch(() => {});
    return { ok: true, peer, ...rec, msgId: sent && sent.msgId };
  }
  getDmRetention(peer) { return (this.dmRetention && this.dmRetention[peer]) || null; }
  // Могу ли я менять срок: никто не включал, или включил я.
  canSetDmRetention(peer) { const r = this.getDmRetention(peer); return !(r && r.ttl && r.owner && r.owner !== this.userId); }
  _noteDmRetention(peer, ev) {
    if (!peer || peer === this.userId) return;
    const cur = this.dmRetention[peer]; const at = ev.at || 0;
    if (cur && cur.at && at && at < cur.at) return; // старее известного — игнор
    this.dmRetention[peer] = { ttl: ev.ttl || '', owner: ev.ttl ? (ev.by || peer) : null, at: at || Date.now() };
  }
  // Сервер — источник истины (новое устройство / проспали): подтягиваем и отдаём хосту как retention-state.
  async loadDmRetention() {
    try {
      const d = await this._get('/_prizrak/client/v1/dm-retention');
      for (const m of (d && d.retention) || []) if (m && m.peer) {
        const cur = this.dmRetention[m.peer];
        if (cur && cur.at > (m.at || 0)) continue;
        this.dmRetention[m.peer] = { ttl: m.ttl || '', owner: m.owner || null, at: m.at || 0 };
        try { this._emit({ kind: 'retention-state', peer: m.peer, ttl: m.ttl || '', owner: m.owner || null, at: m.at || 0, _self: true }); } catch {}
      }
      return true;
    } catch { return false; }
  }
  // Истёкшие по сроку сообщения: стереть на СВОЁМ сервере (строки по msgId + журнал purged, чтобы не
  // воскресли), медиа — у себя и у собеседника (media-purge), drive-чанки. Собеседник делает то же у себя
  // по тому же сроку; сервера дополнительно чистят историю сами (pruneHistory по dm_retention).
  async expireMessages(peer, { msgIds = [], mediaIds = [], driveChunks = [] } = {}) {
    const ids = [...new Set((msgIds || []).filter((x) => typeof x === 'string' && x))].slice(0, 20000);
    const media = [...new Set((mediaIds || []).filter((x) => typeof x === 'string' && x))].slice(0, 5000);
    if (!peer || peer === this.userId || (!ids.length && !media.length)) return { ok: true, removed: 0 }; // Избранное не истекает
    let r = null; try { r = await this._post('/_prizrak/client/v1/conversation/delete', { peer, msgIds: ids, mediaIds: media, more: true }); } catch (e) { return { error: (e && e.message) || String(e) }; }
    if (driveChunks && driveChunks.length) { try { await this.driveForget(driveChunks.slice(0, 5000)); } catch {} }
    return r || { ok: true };
  }
  // Подпапки «Избранного» и перемещение сообщений между ними — самосинхрон на свои устройства.
  async setFavFolders(folders) { return this._selfBroadcast({ t: 'fav-folders', folders: Array.isArray(folders) ? folders : [] }); }
  // ── 2.1.86 (Fox 04.10): фон чата — на все свои устройства ──────────────────────────────────────────────────────────
  // scope: 'global' (общий фон из настроек) или id чата. bg: null («как общий»/снять) | {type:'none'} | {type:'preset', id}
  // | {type:'img', ref, dim, media:{mediaId,key,nonce,mime,size}}. Своя картинка: imgBytes (JPEG ≤1920 px) — зашифрованная
  // загрузка себе (как вложение), в синке — только ссылка и ключ; у кого media уже есть — не перезаливаем.
  static cleanChatBg(b) {
    if (!b || typeof b !== 'object' || !b.type) return null;
    if (b.type === 'none') return { type: 'none' };
    if (b.type === 'preset') return typeof b.id === 'string' && b.id.length < 40 ? { type: 'preset', id: b.id } : null;
    if (b.type === 'img') { const m = b.media; if (!m || !m.mediaId || !m.key || !m.nonce) return null; return { type: 'img', ref: String(b.ref || m.mediaId).slice(0, 80), dim: Math.max(0, Math.min(0.8, Number(b.dim) || 0)), media: { mediaId: String(m.mediaId), key: String(m.key), nonce: String(m.nonce), mime: String(m.mime || 'image/jpeg'), size: Number(m.size) || 0, ...(m.enc ? { enc: m.enc } : {}), ...(m.origin ? { origin: m.origin } : {}) } }; }
    return null;
  }
  async setChatBg(scope, bg, imgBytes = null) {
    let b = bg && typeof bg === 'object' ? { ...bg } : null;
    if (b && b.type === 'img' && !b.media && imgBytes) { const up = await this.uploadBlob(imgBytes, 'image/jpeg'); b.media = { ...up, mime: 'image/jpeg', size: imgBytes.length }; }
    b = PrizrakClient.cleanChatBg(b);
    const at = Date.now();
    await this._selfBroadcast({ t: 'chat-bg', scope: scope === 'global' ? 'global' : String(scope || ''), bg: b, at });
    return { bg: b, at };
  }
  // ── 2.1.86: общий фон группы/канала (владелец или админ с правом «Изменение профиля группы»). Картинка грузится
  // зашифрованно, её ключ запечатывается ключом группы (gk) / канала — сервер хранит только ссылку и запечатанный ключ.
  // Старая группа без общего ключа — ключ открыто (как аватар группы). Все участники видят фон; открыть картинку
  // может только тот, у кого есть ключ группы.
  async setRoomBg(roomId, bg, imgBytes = null) {
    const room = await this.getRoom(roomId);
    let b = bg && typeof bg === 'object' && bg.type ? { ...bg } : null;
    if (b && b.type === 'img' && !b.media && imgBytes) {
      const up = await this.uploadBlob(imgBytes, 'image/jpeg');
      let media = { mediaId: up.mediaId, nonce: up.nonce, mime: 'image/jpeg', size: imgBytes.length };
      let k = null; try { k = room.type === 'channel' ? await this._commentKey(room) : (this._isGk(room) ? await this._gkKeyFor(room) : null); } catch { k = null; }
      if (k && k.hex) { const { nonce, ciphertext } = encryptBlob(hexToBytes(up.key), hexToBytes(k.hex)); media.ek = { epoch: k.epoch, ct: bytesToHex(ciphertext), nonce: bytesToHex(nonce) }; }
      else media.key = up.key;
      b.media = media;
    }
    if (b && b.type === 'img' && !b.media) throw new Error('Нет картинки фона');
    const r = await this.setRoomProfile(roomId, { bg: b ? (b.type === 'img' ? { type: 'img', dim: b.dim || 0, media: b.media } : { type: 'preset', id: b.id }) : null });
    try { this._noteSecRoom && this._noteSecRoom(r); } catch {}
    return r;
  }
  /** Ключ картинки фона группы (hex) — открытый или распечатанный ключом группы/канала; null — нет. */
  async roomBgKey(room, bg = null) {
    const b = bg || (room && room.bg); const m = b && b.type === 'img' && b.media; if (!m) return null;
    if (m.key) return m.key;
    if (!m.ek) return null;
    let k = null;
    try { await this.ensureChannelKeys(room.id); k = this.channelKeys[room.id]?.[m.ek.epoch] || null; } catch {}
    if (!k) { try { k = (room.type === 'channel' ? await this._commentKey(room) : await this._gkKeyFor(room)).hex; } catch {} }
    if (!k) return null;
    try { return bytesToHex(decryptBlob(hexToBytes(k), hexToBytes(m.ek.nonce), hexToBytes(m.ek.ct))); } catch { return null; }
  }
  /** Фон группы → байты картинки (расшифровав её ключ ключом группы/канала). null — нет фона/ключа. */
  async fetchRoomBgImage(room, bg = null) {
    const b = bg || (room && room.bg); const m = b && b.type === 'img' && b.media; if (!m) return null;
    let key = m.key || null;
    if (!key && m.ek) {
      let k = null;
      try { await this.ensureChannelKeys(room.id); k = this.channelKeys[room.id]?.[m.ek.epoch] || null; } catch {}
      if (!k) { try { k = (room.type === 'channel' ? await this._commentKey(room) : await this._gkKeyFor(room)).hex; } catch {} }
      if (!k) return null;
      try { key = bytesToHex(decryptBlob(hexToBytes(k), hexToBytes(m.ek.nonce), hexToBytes(m.ek.ct))); } catch { return null; }
    }
    if (!key) return null;
    return this.fetchAttachment({ mediaId: m.mediaId, key, nonce: m.nonce, mime: m.mime, size: m.size, enc: m.enc, origin: m.origin, filename: 'bg.jpg' });
  }
  /** Картинка фона с другого устройства → байты (JPEG). */
  async fetchChatBgImage(bg) { const m = bg && bg.media; if (!m) return null; return this.fetchAttachment({ ...m, filename: 'bg.jpg' }); }
  // 2.1.119: «Архив чатов» (как в Telegram) — между СВОИМИ устройствами, E2E (конверт запечатан ключом аккаунта,
  // сервер не видит, какие чаты в архиве). Шлём снимок целиком: { chatId: { at, keep } } + at снимка; кто новее — тот прав.
  // 2.1.123: прогресс доставки сообщения по устройствам получателя (ответ delivery-gaps) — для счётчика «N/M📱».
  // done = устройства, которые ПОДТВЕРДИЛИ, что записали сообщение (а не «копия лежит на сервере» — так выключенный
  // телефон считался получившим). gap = устройствам не хватает копии (их добивает переотправка). legacy = устройства
  // старых версий: подтверждений не присылают, забрали ли — неизвестно. complete — наблюдать дальше незачем.
  static devProgress(res, msgId) {
    if (!res || !msgId) return null;
    const devs = Array.isArray(res.devices) ? res.devices : [];
    const total = devs.length;
    if (Array.isArray(res.purged) && res.purged.includes(msgId)) return { total, done: total, gap: [], legacy: 0, complete: true, purged: true };
    const gap = res.gaps && Array.isArray(res.gaps[msgId]) ? res.gaps[msgId] : null;
    if (!gap) return null; // сервер не ответил про это сообщение — не выдумываем
    const acked = res.acked && Array.isArray(res.acked[msgId]) ? res.acked[msgId] : null;
    const legacyIds = res.v >= 2 && Array.isArray(res.legacy) ? res.legacy.filter((d) => !gap.includes(d) && !(acked && acked.includes(d))) : [];
    const done = acked ? acked.length : Math.max(0, total - gap.length); // старый сервер без acked — как раньше
    const complete = gap.length === 0 && done + legacyIds.length >= total;
    const out = { total, done, gap, legacy: legacyIds.length, complete, confirmed: !!acked };
    // Получатель разрешил показывать свои устройства (Конфиденциальность) → список с отметкой «забрало / нет».
    if (res.devList && typeof res.devList === 'object') {
      out.list = devs.map((d) => { const x = res.devList[d] || {}; return { label: String(x.label || '').slice(0, 60) || '—', sub: String(x.sub || '').slice(0, 60), kind: x.kind === 'phone' ? 'phone' : x.kind === 'laptop' ? 'laptop' : 'computer', state: acked && acked.includes(d) ? 'ok' : gap.includes(d) ? 'missing' : legacyIds.includes(d) ? 'legacy' : 'wait' }; });
    }
    return out;
  }
  static cleanArchive(map) {
    const out = {}; if (!map || typeof map !== 'object') return out;
    for (const [id, v] of Object.entries(map).slice(0, 5000)) { if (!id || typeof id !== 'string' || id.length > 300) continue; out[id] = { at: Number(v && v.at) || 0, keep: !!(v && v.keep) }; }
    return out;
  }
  async syncArchive(map, at = Date.now()) { return this._selfBroadcast({ t: 'archive', map: PrizrakClient.cleanArchive(map), at: Number(at) || Date.now() }); }
  // Новое/переустановленное устройство: «пришлите свой архив» — ответит любое своё устройство, где он есть.
  async requestArchive() { return this._selfBroadcast({ t: 'archive-req', at: Date.now() }); }
  async moveFav(msgId, folderId) { return this._selfBroadcast({ t: 'fav-move', msgId, folderId: folderId || null }); }

  // ── Реакции в личных чатах ────────────────────────────────────────────────
  // Реакция едет тем же E2E-каналом, что и сообщения (служебный тип 'reaction').
  // Сервер её не читает — только пересылает шифртекст. Поэтому доработок сервера
  // не нужно, а офлайн-реакции доставляются из очереди как обычные сообщения.
  async reactDirect(peerId, targetMsgId, emoji, on) { return this._sendWrapped(peerId, { t: 'reaction', target: targetMsgId, emoji, on: !!on }); }
  // 2.1.172/2.1.135 (Fox 26.09): закрепы в ЛИЧНЫХ чатах. Сервера/комнаты нет — закреп едет собеседнику E2E-событием
  // {t:'pin'} (как реакция) и копией на свои устройства (sync-pin); каждая сторона хранит список у себя в чате.
  // from — автор закреплённого сообщения (чтобы показать «кто написал» даже если копии текста уже нет).
  async pinDirect(peerId, targetMsgId, { unpin = false, from = null } = {}) {
    const at = Date.now();
    const r = await this._sendWrapped(peerId, { t: 'pin', target: targetMsgId, on: !unpin, from: from || null, at });
    try { await this._selfBroadcast({ t: 'sync-pin', to: peerId, inner: { target: targetMsgId, on: !unpin, from: from || null, at } }, this._spOf(peerId)); } catch {}
    return { ...r, at };
  }
  // Платная реакция в личке = донат призраков собеседнику + пометка платной реакции.
  async reactPaidDirect(peerId, targetMsgId, amount) {
    const amt = Math.floor(Number(amount)); if (!(amt > 0)) throw new Error('bad amount');
    const g = await this.sendGhosts(peerId, amt);
    try { await this._sendWrapped(peerId, { t: 'reaction', target: targetMsgId, paid: amt }); } catch {}
    return g;
  }

  // Удаление сообщения (для всех), назначение ролей, передача владельца.
  async deleteMessage(msgId, peer, roomId = null) { const rid = roomId || (PrizrakClient.isRoomId(peer) ? peer : null); return this._post('/_prizrak/client/v1/messages/delete', { msgId, ...(peer && !PrizrakClient.isRoomId(peer) ? { peer } : {}), ...(rid ? { roomId: rid } : {}) }); } // 2.1.165/2.1.203: roomId группы отдельно — без него пост группы на общем ключе / канала не находился («Сообщение не найдено») // 00G: пост группы на общем ключе удаляется по roomId

  // ── Редактирование сообщений «у всех» (правит только автор; окно 48ч — на сервере) ──
  // Правка = новый E2E-конверт с ТЕМ ЖЕ msgId. Сервер тела не читает; обновляет запись по msgId
  // и шлёт всем событие 'edit'. editedAt едет ВНУТРИ шифртекста → клиент рисует «изменено HH:MM».
  async editText(peerId, msgId, newText, preview = null) {
    const payload = { t: 'text', body: String(newText), msgId, edit: true, editedAt: Date.now() };
    if (preview) payload.preview = preview;
    const { envs } = await this._envelopesFor(peerId, payload, 'message');
    if (envs.length || peerId !== this.userId) await this._post('/_prizrak/client/v1/edit', { msgId, envelopes: envs }); // «Избранное» с одного устройства — только self-sync
    try { await this._selfBroadcast({ t: 'sync-edit', to: peerId, inner: { msgId, body: String(newText), editedAt: payload.editedAt, preview: preview || null } }, this._spOf(peerId)); } catch {}
    return { msgId, editedAt: payload.editedAt };
  }
  async editRoom(roomId, msgId, newText, preview = null, opts = null) {
    const room = await this.getRoom(roomId);
    if (room.type === 'channel') return this.editChannel(roomId, msgId, newText, preview, opts);
    if (this._isGk(room)) { // 00G: правка = новый подписанный шифртекст с тем же msgId в журнале комнаты
      // 2.1.80: сообщение в закрытой подпапке правится её ключом (сервер хранит пост с меткой sk)
      const sec = opts && opts.sec ? String(opts.sec) : null; const closed = !!(sec && _secById(room, sec) && !_secOpen(room, sec));
      const { epoch, hex } = closed ? await this._secKeyFor(room, sec) : await this._gkKeyFor(room); const ak = await this._authorKey(); const editedAt = Date.now();
      const o = { t: 'text', body: String(newText), msgId, editedAt, from: this.userId, a: { pub: ak.pub, cert: ak.cert } }; if (preview) o.preview = preview; if (sec) o.sec = sec;
      o.s = bytesToHex(ed25519.sign(PrizrakClient._gkSigMsg(roomId, epoch, o), hexToBytes(ak.priv)));
      const { nonce, ciphertext } = encryptBlob(new TextEncoder().encode(JSON.stringify(o)), hexToBytes(hex));
      await this._post('/_prizrak/client/v1/rooms/edit', { roomId, msgId, epoch, ct: bytesToHex(ciphertext), nonce: bytesToHex(nonce), editedAt, ...(sec ? { sk: closed ? 1 : 0 } : {}) });
      try { await this._selfBroadcast({ t: 'sync-edit', roomId, inner: { msgId, body: String(newText), editedAt, preview: preview || null, ...(sec ? { sec } : {}) } }); } catch {}
      return { roomId, msgId, editedAt };
    }
    const recipients = [...new Set([...room.members, ...room.subscribers, ...room.admins])].filter((u) => u !== this.userId);
    const editedAt = Date.now();
    const inner = { t: 'text', body: String(newText), msgId, edit: true, editedAt }; if (preview) inner.preview = preview;
    const envelopes = [];
    for (const peer of recipients) { const { envs } = await this._envelopesFor(peer, inner, 'room-message'); for (const e of envs) { e.roomId = roomId; envelopes.push(e); } }
    await this._post('/_prizrak/client/v1/edit', { msgId, envelopes });
    try { await this._selfBroadcast({ t: 'sync-edit', roomId, inner: { msgId, body: String(newText), editedAt, preview: preview || null } }); } catch {}
    return { roomId, msgId, editedAt };
  }
  async editChannel(roomId, msgId, newText, preview = null, opts = null) {
    await this.ensureChannelKeys(roomId);
    const room = await this.getRoom(roomId); let epoch = room.keyEpoch || 1;
    let hex = this.channelKeys[roomId]?.[epoch];
    const sec = opts && opts.sec ? String(opts.sec) : null; const closed = !!(sec && _secById(room, sec) && !_secOpen(room, sec)); // 2.1.80
    if (closed) { const k = await this._secKeyFor(room, sec); epoch = k.epoch; hex = k.hex; }
    if (!hex) throw new Error('Нет ключа этого канала');
    const editedAt = Date.now();
    const chInner = { t: 'text', body: String(newText), msgId, editedAt }; if (preview) chInner.preview = preview; if (sec) chInner.sec = sec;
    const pt = new TextEncoder().encode(JSON.stringify(chInner));
    const { nonce, ciphertext } = encryptBlob(pt, hexToBytes(hex));
    await this._post('/_prizrak/client/v1/rooms/edit', { roomId, msgId, epoch, ct: bytesToHex(ciphertext), nonce: bytesToHex(nonce), editedAt, ...(sec ? { sk: closed ? 1 : 0 } : {}) });
    return { roomId, msgId, editedAt };
  }
  // Универсальная правка: сам выбирает ЛС/группу/канал по чату.
  async editMessage(chat, msgId, newText, preview = null, opts = null) {
    if (chat && (chat.kind === 'dm' || chat.type === 'dm')) return this.editText(chat.id, msgId, newText, preview);
    return this.editRoom(chat.id, msgId, newText, preview, opts);
  }
  async deleteMedia(mediaId) { return this._post('/_prizrak/client/v1/media/delete', { mediaId }); }
  async setRoomRole(roomId, userId, role) { return this._post('/_prizrak/client/v1/rooms/role', { roomId, userId, role }); }
  async transferRoom(roomId, newOwner) { return this._post('/_prizrak/client/v1/rooms/transfer', { roomId, newOwner }); }
  async kickMember(roomId, userId) { const res = await this._post('/_prizrak/client/v1/rooms/kick', { roomId, userId }); if (res && res.gk) { try { await this.rotateGk(roomId); } catch {} } return res; } // 00G: удалённый не читает новое
  async banMember(roomId, userId) {
    const res = await this._post('/_prizrak/client/v1/rooms/ban', { roomId, userId });
    if (res.type === 'channel') { try { await this.rotateChannel(roomId); } catch {} } // сменить ключ → забаненный не читает будущее
    else if (res.gk) { try { await this.rotateGk(roomId); } catch {} } // 00G: то же для группы на общем ключе
    return res;
  }
  async unbanMember(roomId, userId) { return this._post('/_prizrak/client/v1/rooms/unban', { roomId, userId }); }
  async setRoomReadOnly(roomId, readOnly) { return this._post('/_prizrak/client/v1/rooms/readonly', { roomId, readOnly }); }
  /** 2.1.63: «свой тег» участника (подпись у имени). Себе — при праве «Смена своего тега», другим — владелец/админ. '' — убрать. */
  async setMemberTag(roomId, userId, tag) { return this._post('/_prizrak/client/v1/rooms/tag', { roomId, userId: userId || this.userId, tag: tag == null ? '' : String(tag) }); }
  /** 2.1.63: личные права ОДНОГО участника (null — вернуть общие права группы). Не трогает исключения других. */
  async setMemberPerms(roomId, userId, perms) { return this.setRoomSettings(roomId, { permException: { userId, perms: perms || null } }); }

  // ── Комнаты ────────────────────────────────────────────────────────────────
  // 00G: новые группы — сразу на общем ключе (gk). Ключ эпохи 1 создаёт владелец и выдаёт себе обёрткой; серверу
  // ключ группы открытым не уходит никогда. largeGroups:false — по-старому (попарно), напр. для тестов совместимости.
  async createGroup(name, { gk = this.largeGroups === true } = {}) { // 00G: пока клиенты обновляются — по умолчанию попарная; большая — по запросу или переводом владельцем
    const room = await this._post('/_prizrak/client/v1/rooms/create', { type: 'group', name, gk: !!gk });
    if (room && room.gk) {
      const key = randomBytes(32); const epoch = room.keyEpoch || 1;
      (this.channelKeys[room.id] ||= {})[epoch] = bytesToHex(key); this._gkRooms.add(room.id);
      try { const wrapped = this._wrapKeyX1(bytesToHex(this.identity.identityKey.pub), key); await this._post('/_prizrak/client/v1/rooms/channel/grant', { roomId: room.id, grants: [{ userId: this.userId, epoch, wrapped }] }); } catch {}
    }
    return room;
  }
  async createChannel(name) {
    const room = await this._post('/_prizrak/client/v1/rooms/create', { type: 'channel', name });
    const key = randomBytes(32); const epoch = room.keyEpoch || 1;
    (this.channelKeys[room.id] ||= {})[epoch] = bytesToHex(key);
    // Ключ канала кладём на домашний сервер канала — любой подписчик заберёт его сам,
    // даже когда владелец офлайн. Плюс wrapped-грант себе (совместимость).
    try { await this._setChannelSecret(room.id, epoch, bytesToHex(key)); } catch {}
    try { const wrapped = await this._wrapFor(this.userId, key); await this._post('/_prizrak/client/v1/rooms/channel/grant', { roomId: room.id, grants: [{ userId: this.userId, epoch, wrapped }] }); } catch {}
    return room;
  }
  async _setChannelSecret(roomId, epoch, keyHex) { return this._post('/_prizrak/client/v1/rooms/channel/set-secret', { roomId, secrets: { [epoch]: keyHex } }); }
  async listRooms() { return (await this._get('/_prizrak/client/v1/rooms')).rooms; }
  /** Список личных собеседников (восстановление чатов на новом устройстве).
   *  Сервер отдаёт только метаданные (peer, lastAt, count) — содержимое E2E. */
  async listChats() { return (await this._get('/_prizrak/client/v1/chats')).chats; }
  async pinRoomMessage(roomId, msgId, { unpin = false, from = null } = {}) { return this._post('/_prizrak/client/v1/rooms/pin', { roomId, msgId, unpin: !!unpin, from }); } // 2.1.68
  /** 2.1.292 (Fox): «не удалять автоматически» — владелец/админы; возвращает свежий publicView комнаты. */
  async keepRoomMessage(roomId, msgId, { off = false } = {}) { return this._post('/_prizrak/client/v1/rooms/keep', { roomId, msgId, off: !!off }); }
  /** 2.1.292 (Fox): личная отписка от подпапки — сервер перестаёт присылать мне её сообщения. → {ok, secOff:[secId]} */
  async setSecOff(roomId, secId, off = true) { return this._post('/_prizrak/client/v1/rooms/sec-off', { roomId, secId, off: !!off }); }
  async getRoom(roomId) { const r = await this._get(`/_prizrak/client/v1/rooms/get?roomId=${encodeURIComponent(roomId)}`); try { if (r && r.id) { if (r.gk) this._gkRooms.add(r.id); else this._gkRooms.delete(r.id); this._noteSecRoom(r); } } catch {} return r; }
  async presence(userId) { return this._get(`/_prizrak/client/v1/presence?userId=${encodeURIComponent(userId)}`); }
  // «Я активен / ушёл» — присутствие по РЕАЛЬНОЙ активности приложения (передний план), а не по
  // тому, что висит фоновый сокет 24/7. Клиент шлёт 'active' периодически на переднем плане и 'away'
  // при сворачивании. Сервер держит lastActive и считает online только если активность свежая.
  // 2.1.58: с deviceId — «в сети», если активно ЛЮБОЕ устройство (свёрнутый телефон не гасит компьютер).
  async setPresence(state) { try { return await this._post('/_prizrak/client/v1/presence', { state: state === 'away' ? 'away' : 'active', device: this.deviceId || undefined }); } catch { return null; } }
  async invite(roomId, userId) {
    const res = await this._post('/_prizrak/client/v1/rooms/invite', { roomId, userId });
    if (res.gk) { try { res._keysGranted = await this.grantKeysTo(roomId, userId, res); } catch { res._keysGranted = 0; } return res; } // 00G: ключ новичку — обёрткой
    if (res.type === 'channel') { // выдать новому участнику все эпохи ключа → он увидит историю
      await this.ensureChannelKeys(roomId);
      let bundle = null; try { bundle = await this.fetchBundle(userId); } catch { bundle = null; }
      const pub = bundle && (bundle.identityKey || bundle.pgpPublicKey);
      const grants = [];
      if (pub) {
        for (const [epoch, hex] of Object.entries(this.channelKeys[roomId] || {})) {
          try { grants.push({ userId, epoch: Number(epoch), wrapped: await this._wrapFor(userId, hexToBytes(hex), bundle) }); } catch { /* пропускаем сбойную эпоху */ }
        }
      }
      if (grants.length) { try { await this._post('/_prizrak/client/v1/rooms/channel/grant', { roomId, grants }); } catch {} }
      // Не роняем инвайт, если ключ выдать не удалось: пользователь уже добавлен,
      // а ключ ему до-раздастся при следующем открытии канала владельцем (resync).
      res._keysGranted = grants.length;
    }
    return res;
  }
  /**
   * До-раздать ключ ТЕКУЩЕЙ эпохи всем участникам, у кого его может не быть
   * (например, инвайт не смог зашифровать на их ключ). Идемпотентно и терпимо
   * к сбоям. Запускает только владелец/админ канала. Без ротации эпохи.
   */
  async resyncChannelKeys(roomId) {
    let room; try { room = await this.getRoom(roomId); } catch { return { ok: false, reason: 'no-room', granted: 0 }; }
    if (!room || room.type !== 'channel') return { ok: false, reason: 'not-channel', granted: 0 };
    const iManage = room.owner === this.userId || (room.admins || []).includes(this.userId);
    if (!iManage) return { ok: false, reason: 'no-rights', granted: 0 };
    await this.ensureChannelKeys(roomId);
    const epoch = room.keyEpoch || 1;
    const hex = this.channelKeys[roomId]?.[epoch];
    if (!hex) {
      // У самого нет ключа текущей эпохи — перевыпускаем канал (rotateChannel сам
      // раздаёт свежий ключ всем участникам). Так «Раздать ключи заново» сработает
      // даже если владелец потерял ключ.
      const r = await this.rotateChannel(roomId);
      return { ok: true, rotated: true, granted: r.granted || 0 };
    }
    try { await this._setChannelSecret(roomId, epoch, hex); } catch {} // ключ на сервер канала (основной механизм)
    const n = await this._grantEpochToAll(roomId, room, epoch, hex);
    return { ok: true, rotated: false, granted: n };
  }

  // ── Каналы: общий ключ + история ──────────────────────────────────────────
  async _wrapKey(pgpPub, keyBytes) { return pgpEncrypt(pgpPub, bytesToHex(keyBytes)); }
  // 2.1.164/2.1.202: ключ группы/канала для участника — X25519-обёртка (x1) на ключ его личности; OpenPGP — только если
  // у участника нет identityKey в bundle (очень старый аккаунт). OpenPGP на Android не расшифровывает (Hermes: «undefined
  // is not a function») — журнал Fox 30.09.
  async _wrapFor(userId, keyBytes, bundle = null) {
    if (userId === this.userId) return this._wrapKeyX1(bytesToHex(this.identity.identityKey.pub), keyBytes);
    const b = bundle || await this.fetchBundle(userId);
    if (b && b.identityKey) return this._wrapKeyX1(b.identityKey, keyBytes);
    if (b && b.pgpPublicKey) return this._wrapKey(b.pgpPublicKey, keyBytes);
    throw new Error('нет ключа личности');
  }
  // 2.1.163/2.1.201 (Fox 30.09: ключ группы выдан, а телефоны его так и не открыли): ключ группы на общем ключе
  // заворачиваем НЕ через OpenPGP, а тем же X25519 + ChaCha20-Poly1305, что и эпох-ключи лички (ekSeal) — на X25519-ключ
  // личности получателя из его bundle. Работает одинаково в Electron, Node и Hermes (Android), без WebCrypto.
  _wrapKeyX1(recipientIkPubHex, keyBytes) {
    const idk = this.identity.identityKey;
    return JSON.stringify({ x1: 1, s: bytesToHex(idk.pub), box: ekSeal(idk.priv, idk.pub, recipientIkPubHex, { k: bytesToHex(keyBytes) }) });
  }
  async _unwrapKey(armored) {
    if (typeof armored === 'string' && armored[0] === '{') {
      const o = JSON.parse(armored); const idk = this.identity.identityKey;
      if (!o || o.x1 !== 1 || !o.box) throw new Error('неизвестный формат обёртки');
      return hexToBytes(ekOpen(idk.priv, idk.pub, o.s, o.box).k);
    }
    return hexToBytes(await pgpDecrypt(this.identity.pgp.privateKey, armored));
  }
  async ensureChannelKeys(roomId) {
    this.channelKeys[roomId] ||= {};
    // 1) Серверный общий ключ канала — надёжно, без владельца-онлайн (основной путь).
    try {
      const { secrets } = await this._get(`/_prizrak/client/v1/rooms/channel/secret?roomId=${encodeURIComponent(roomId)}`);
      for (const [epoch, hex] of Object.entries(secrets || {})) if (hex && !this.channelKeys[roomId][epoch]) this.channelKeys[roomId][epoch] = hex;
    } catch {}
    // 2) Старые wrapped-гранты на свой pgp-ключ (совместимость со старыми каналами).
    try {
      const { keys } = await this._get(`/_prizrak/client/v1/rooms/channel/keys?roomId=${encodeURIComponent(roomId)}`);
      let bad = 0;
      for (const [epoch, wrapped] of Object.entries(keys || {})) if (!this.channelKeys[roomId][epoch]) { try { this.channelKeys[roomId][epoch] = bytesToHex(await this._unwrapKey(wrapped)); } catch (e) { bad++; this._keyErr ||= {}; this._keyErr[roomId] = String((e && e.message) || e); try { this._log && this._log(`[gk] ключ ${roomId} эп.${epoch}: не открыть обёртку — ${(e && e.message) || e}`); } catch {} } }
      if (bad) { this.requestChannelKeys(roomId).catch(() => {}); this._askOwnDevicesForKey(roomId); } // обёртка есть, но не открывается — попросим выдать заново (новым форматом) + свои устройства
    } catch {}
    return this.channelKeys[roomId];
  }
  async postChannel(roomId, text, preview = null, opts = null, _retry = 0) {
    await this.ensureChannelKeys(roomId);
    const room = await this.getRoom(roomId); let epoch = room.keyEpoch || 1;
    // 2.1.80: пост в подпапку канала (закрытая — ключом подпапки)
    const sec = opts && opts.sec ? String(opts.sec) : null;
    if (sec) {
      this._secAssertPost(room, sec);
      const closed = !!(_secById(room, sec) && !_secOpen(room, sec));
      let k = closed ? await this._secKeyFor(room, sec) : null;
      if (!closed) { epoch = room.keyEpoch || 1; const h0 = this.channelKeys[roomId]?.[epoch]; if (!h0) throw new Error('Нет ключа этого канала — попросите администратора выдать доступ заново'); k = { epoch, hex: h0 }; }
      const msgId = (opts && opts.msgId) || bytesToHex(randomBytes(8));
      const inner = { t: 'text', body: text, msgId, sec }; if (preview) inner.preview = preview; if (opts && opts.reply) { const rt0 = replyRef(opts.reply); if (rt0) inner.rt = rt0; } { const fw = fwdRef(opts && opts.fwd); if (fw) inner.fw = fw; }
      const { nonce, ciphertext } = encryptBlob(new TextEncoder().encode(JSON.stringify(inner)), hexToBytes(k.hex));
      try { await this._post('/_prizrak/client/v1/rooms/channel/post', { roomId, msgId, epoch: k.epoch, ct: bytesToHex(ciphertext), nonce: bytesToHex(nonce), sec, sk: closed ? 1 : 0 }); }
      catch (e) { if (_retry < 2 && e && e.status === 409) return this.postChannel(roomId, text, preview, { ...(opts || {}), msgId }, _retry + 1); throw e; }
      return { roomId, msgId, sec };
    }
    let hex = this.channelKeys[roomId]?.[epoch];
    if (!hex) {
      // Ключа текущей эпохи нет (например, он был выдан на прежнюю личность и больше
      // не расшифровывается). Владелец/админ может перевыпустить ключ канала —
      // сгенерировать новую эпоху и раздать участникам — и постить уже свежим ключом.
      const iManage = room.owner === this.userId || (room.admins || []).includes(this.userId);
      if (!iManage) throw new Error('Нет ключа этого канала — попросите администратора выдать доступ заново');
      const r = await this.rotateChannel(roomId);
      epoch = r.epoch; hex = this.channelKeys[roomId]?.[epoch];
      if (!hex) throw new Error('Не удалось перевыпустить ключ канала');
    }
    // Ключ канала — на домашний сервер канала: любой подписчик заберёт его сам,
    // даже когда владелец офлайн. (+ старая раздача wrapped-грантами для совместимости.)
    try { await this._setChannelSecret(roomId, epoch, hex); } catch {}
    try { await this._grantEpochToAll(roomId, room, epoch, hex); } catch {}
    const msgId = (opts && opts.msgId) || bytesToHex(randomBytes(8));
    const chInner = { t: 'text', body: text, msgId }; if (preview) chInner.preview = preview; if (opts && opts.reply) { const rt0 = replyRef(opts.reply); if (rt0) chInner.rt = rt0; } { const fw = fwdRef(opts && opts.fwd); if (fw) chInner.fw = fw; } // 2.1.179: цитата и «переслано от» и без подпапки
    const pt = new TextEncoder().encode(JSON.stringify(chInner));
    const { nonce, ciphertext } = encryptBlob(pt, hexToBytes(hex));
    await this._post('/_prizrak/client/v1/rooms/channel/post', { roomId, msgId, epoch, ct: bytesToHex(ciphertext), nonce: bytesToHex(nonce) });
    return { roomId, msgId };
  }
  /** Раздать ключ эпохи всем участникам (терпимо к сбоям). Общий помощник. */
  async _grantEpochToAll(roomId, room, epoch, hex) {
    const key = hexToBytes(hex);
    const members = [...new Set([room.owner, ...(room.admins || []), ...(room.subscribers || []), ...(room.members || [])])].filter((u) => u && u !== this.userId && !(room.banned || []).includes(u));
    const grants = [];
    for (const u of members) {
      try { const b = await this.fetchBundle(u); if (b && (b.identityKey || b.pgpPublicKey)) grants.push({ userId: u, epoch, wrapped: await this._wrapFor(u, key, b) }); } catch { /* участник недоступен — пропускаем */ }
    }
    if (grants.length) await this._post('/_prizrak/client/v1/rooms/channel/grant', { roomId, grants });
    return grants.length;
  }
  _decryptChannelPost(roomId, p) {
    const hex = this.channelKeys[p && p.sk && p.sec ? PrizrakClient.secKeyRoom(roomId, p.sec) : roomId]?.[p.epoch];
    if (!hex) return { from: p.from, roomId, seq: p.seq, at: p.at || null, error: 'нет ключа эпохи' };
    try { const o = JSON.parse(new TextDecoder().decode(decryptBlob(hexToBytes(hex), hexToBytes(p.nonce), hexToBytes(p.ct)))); return { kind: 'text', from: p.from, roomId, seq: p.seq, at: p.at || null, msgId: o.msgId, text: o.body, preview: o.preview || null, editedAt: o.editedAt || null, mentions: mentionsRef(o.mn) }; } // 2.1.150: at — время поста по часам сервера (догон каналов после офлайна)
    catch { return { from: p.from, roomId, seq: p.seq, at: p.at || null, error: 'не расшифровать' }; }
  }
  // 00G: пост канала ИЛИ группы на общем ключе. Во втором случае — проверка подписи автора и разбор как обычного
  // сообщения группы (текст, вложение, подарок; ответы, упоминания, «без звука»).
  // 2.1.82: заглушки журнала (удалённый пост / пост закрытой подпапки) и номер поста в комнате (rseq) — в каждом событии.
  async _openChannelPost(roomId, p) {
    if (p && p.del) return { kind: 'gk-del', roomId, msgId: p.msgId || null, from: p.from || null, rseq: p.rseq || 0, seq: p.seq || 0, at: p.at || null, del: true, _ignore: true };
    if (p && p.hidden) return { kind: 'gk-hidden', roomId, rseq: p.rseq || 0, seq: p.seq || 0, at: p.at || null, hidden: true, _ignore: true };
    const r = await this._openChannelPost0(roomId, p);
    if (r && p && p.rseq) r.rseq = p.rseq;
    return r;
  }
  async _openChannelPost0(roomId, p) {
    // 2.1.80: пост раздела — метка sec (сервер её видит, чтобы не отдавать закрытое недопущенным); sk — зашифрован ключом раздела.
    const sec = (p && p.sec) || null; // метка подпапки — ТОЛЬКО из журнала сервера (перенос в основной чат оставляет старую метку внутри шифра)
    const hex = this.channelKeys[p && p.sk && sec ? PrizrakClient.secKeyRoom(roomId, sec) : roomId]?.[p.epoch];
    if (!hex) return { from: p.from, roomId, seq: p.seq, at: p.at || null, sec, msgId: p.msgId || null, error: 'нет ключа эпохи' };
    let o; try { o = JSON.parse(new TextDecoder().decode(decryptBlob(hexToBytes(hex), hexToBytes(p.nonce), hexToBytes(p.ct)))); } catch { return { from: p.from, roomId, seq: p.seq, at: p.at || null, sec, error: 'не расшифровать' }; }
    if ((o && o.a) || this.isGkRoom(roomId)) {
      // подпись автора привязана к эпохе, в которой он писал: перенесённое админом в другой раздел несёт её в sigEp
      if (!(await this._gkVerify(roomId, p.sigEp != null ? p.sigEp : p.epoch, o, p.from))) { this._log && this._log(`[gk] подпись автора не сходится: ${roomId} ${p.from} ${o && o.msgId} — ${this._gkVerifyWhy || '?'}`); return { from: p.from, roomId, seq: p.seq, at: p.at || null, sec, msgId: o && o.msgId, error: 'подпись автора не сходится' }; }
      const ev = this._objToEvent(o, { from: p.from, roomId, msgId: o.msgId });
      if (!ev || ev._ignore || !['text', 'attachment', 'gift'].includes(ev.kind)) return { from: p.from, roomId, seq: p.seq, msgId: o.msgId, kind: 'gk-other', _ignore: true };
      return { ...ev, seq: p.seq, at: p.at || null, editedAt: o.editedAt || ev.editedAt || null, gk: true, sec };
    }
    return { kind: 'text', from: p.from, roomId, seq: p.seq, at: p.at || null, msgId: o.msgId, text: o.body, preview: o.preview || null, editedAt: o.editedAt || null, mentions: mentionsRef(o.mn), sec, ...(o.rt ? { reply: o.rt } : {}), ...fwdOut(o.fw) };
  }
  async getChannelHistory(roomId, since = 0, { limit = 0 } = {}) {
    await this.ensureChannelKeys(roomId);
    const { posts, more, next } = await this._get(`/_prizrak/client/v1/rooms/channel/history?roomId=${encodeURIComponent(roomId)}&since=${since}${limit ? '&limit=' + limit : ''}`);
    return this._openChannelPage(roomId, posts, more, next);
  }
  /**
   * 2.1.81 (G2): страница журнала НАЗАД — посты с seq < before (0 — от самого нового), не больше limit, по возрастанию.
   * → массив постов + .more (есть старее), .prev (seq, с которого просить следующую страницу), .legacy (старый сервер:
   * отдал всю историю целиком, страниц нет).
   */
  async getChannelHistoryBefore(roomId, before = 0, limit = 150) {
    await this.ensureChannelKeys(roomId);
    const r = await this._get(`/_prizrak/client/v1/rooms/channel/history?roomId=${encodeURIComponent(roomId)}&before=${Math.max(0, Number(before) || 0)}&limit=${Math.max(1, Math.min(1000, Number(limit) || 150))}`);
    if (!r || !r.back) { // сервер комнаты ещё не умеет страниц назад — как раньше, всё сразу
      if (Number(before) > 0) { const out = []; out.more = false; out.prev = 0; out.legacy = true; return out; }
      const all = await this.getChannelHistory(roomId, 0); all.more = false; all.prev = 0; all.legacy = true; return all;
    }
    const out = await this._openChannelPage(roomId, r.posts || [], false, r.next);
    out.more = !!r.more; out.prev = Number(r.prev) || 0;
    return out;
  }
  // ── 2.1.82 (Fox 03.10: «потеря сообщений недопустима»): журнал комнаты по НОМЕРАМ (rseq 1, 2, 3…) ─────────────────────
  // afterR — вперёд (посты с номером больше), иначе назад от beforeR (0 — самые новые). Ответ — по возрастанию, без дыр:
  // удалённый пост приходит заглушкой {del:true, msgId}, пост закрытой подпапки — {hidden:true}. headR — последний номер
  // журнала, minR — самый старый, что есть (ниже — удалено сроком комнаты или скрыто для новичка). Сервер старше 2.1.82 →
  // { legacy: true } (клиент работает по-старому).
  async getJournal(roomId, { afterR = null, beforeR = 0, limit = 150 } = {}) {
    await this.ensureChannelKeys(roomId);
    const q = afterR != null ? `&afterR=${Math.max(0, Number(afterR) || 0)}` : `&beforeR=${Math.max(0, Number(beforeR) || 0)}`;
    const r = await this._get(`/_prizrak/client/v1/rooms/channel/history?roomId=${encodeURIComponent(roomId)}&r=1${q}&limit=${Math.max(1, Math.min(1000, Number(limit) || 150))}`);
    if (!r || !r.r) return { legacy: true, posts: [], more: false, headR: 0, minR: 0 };
    const posts = await this._openChannelPage(roomId, r.posts || [], false, null);
    return { posts: [...posts], more: !!r.more, headR: Number(r.headR) || 0, minR: Number(r.minR) || 0 };
  }
  /** Только номера и msgId журнала (без содержимого) начиная с afterR, до limit (≤ 5000) — для сверки «всё ли есть». */
  async getJournalIds(roomId, { afterR = 0, limit = 2000, sinceAt = 0 } = {}) {
    const r = await this._get(`/_prizrak/client/v1/rooms/channel/history?roomId=${encodeURIComponent(roomId)}&r=1&ids=1&afterR=${Math.max(0, Number(afterR) || 0)}&limit=${Math.max(1, Math.min(5000, Number(limit) || 2000))}${sinceAt ? '&sinceAt=' + Math.max(0, Math.floor(Number(sinceAt) || 0)) : ''}`);
    if (!r || !r.r || !Array.isArray(r.ids)) return { legacy: true, items: [], more: false, headR: 0, minR: 0 };
    return { items: r.ids.map((x) => ({ rseq: Number(x.r) || 0, msgId: x.id || null, del: !!x.d, hidden: !!x.h })), more: !!r.more, headR: Number(r.headR) || 0, minR: Number(r.minR) || 0 };
  }
  /** Последние номера журналов своих комнат одним запросом → { roomId: headR } (комнаты других серверов — нет в ответе). */
  async journalHeads(roomIds) {
    try { const r = await this._post('/_prizrak/client/v1/rooms/channel/heads', { roomIds: (roomIds || []).slice(0, 500) }); return (r && r.heads) || {}; }
    catch { return {}; }
  }
  // ── 2.1.83 (Fox 03.10: «комментарии к постам в каналах и группах, как в телеге») ───────────────────────────────
  // Обсуждение поста (thread = msgId поста) канала или группы на общем ключе. Комментарий шифруется ключом комнаты
  // текущей эпохи и подписывается ключом автора (как пост группы на общем ключе) — сервер видит только, к какому посту.
  async _commentKey(room) {
    if (this._isGk(room)) return this._gkKeyFor(room);
    await this.ensureChannelKeys(room.id);
    const epoch = room.keyEpoch || 1; let hex = this.channelKeys[room.id]?.[epoch];
    if (!hex) { await this.ensureChannelKeys(room.id); hex = this.channelKeys[room.id]?.[epoch]; }
    if (!hex) { this.requestChannelKeys(room.id).catch(() => {}); const e = new Error('Нет ключа этого канала — попросите администратора выдать доступ заново'); e.code = 'no-key'; throw e; }
    return { epoch, hex };
  }
  async _sealComment(room, inner, sec = null) {
    // 2.1.84: пост в закрытой подпапке — комментарий её ключом (как сам пост), открытая/корень — ключом комнаты
    const closed = !!(sec && _secById(room, sec) && !_secOpen(room, sec));
    const { epoch, hex } = closed ? await this._secKeyFor(room, sec) : await this._commentKey(room);
    const ak = await this._authorKey();
    const o = { ...inner, from: this.userId, a: { pub: ak.pub, cert: ak.cert } };
    o.s = bytesToHex(ed25519.sign(PrizrakClient._gkSigMsg(room.id, epoch, o), hexToBytes(ak.priv)));
    const { nonce, ciphertext } = encryptBlob(new TextEncoder().encode(JSON.stringify(o)), hexToBytes(hex));
    return { epoch, ct: bytesToHex(ciphertext), nonce: bytesToHex(nonce), ...(closed ? { sk: 1 } : {}) };
  }
  /** Комментарий к посту. opts: { msgId, reply, mentions, preview } → { ok, id, at, count, msgId } */
  async postComment(roomId, thread, text, opts = {}) {
    const room = await this.getRoom(roomId);
    const msgId = opts.msgId || bytesToHex(randomBytes(8));
    const inner = { t: 'text', body: String(text || ''), msgId, sts: this.nowMs ? this.nowMs() : Date.now() };
    if (opts.preview) inner.preview = opts.preview;
    if (opts.reply) { const rt0 = replyRef(opts.reply); if (rt0) inner.rt = rt0; }
    { const mn = mentionsRef(opts.mentions); if (mn && mn.length) inner.mn = mn; }
    const r = await this._commentSend(room, '/_prizrak/client/v1/rooms/comments/post', { roomId, thread, msgId }, inner, opts.sec || null);
    return { ...r, msgId };
  }
  /** 2.1.84: запечатать и отправить комментарий; пост в закрытой подпапке — её ключом. Сервер ответил «нужен ключ
   *  подпапки» (не знали, где пост, или сменилась эпоха) — берём подпапку из ответа и свежий снимок, повторяем. */
  async _commentSend(room, path, body, inner, sec = null) {
    for (let i = 0; ; i++) {
      const env = await this._sealComment(room, inner, sec);
      try { return await this._post(path, { ...body, ...env }); }
      catch (e) {
        if (i < 2 && e && e.status === 409 && e.code === 'sec-epoch') { sec = e.sec || sec; room = await this.getRoom(room.id); continue; }
        throw e;
      }
    }
  }
  /** Комментарий-вложение (фото, файл, голосовое). opts — как у sendRoomAttachment (+ reply). */
  async postCommentAttachment(roomId, thread, bytes, opts = {}) {
    const room = await this.getRoom(roomId);
    const size = bytes.length; const group = { roomId, dd: room.mediaDriveDays || 7 };
    const thumb = await this._uploadThumbIfAny(opts, group);
    const up = size >= PrizrakClient.V2_MIN
      ? await this.uploadBlobChunked(bytes, opts.mime, { onProgress: opts.onProgress, isCancelled: opts.isCancelled, group })
      : await this.uploadBlob(bytes, opts.mime, group);
    const inner = this._attMeta(up, size, { ...opts, thumb });
    inner.origin = this.userId.split(':')[1] || '';
    inner.msgId = opts.msgId || bytesToHex(randomBytes(8)); inner.sts = this.nowMs ? this.nowMs() : Date.now();
    if (opts.reply) { const rt0 = replyRef(opts.reply); if (rt0) inner.rt = rt0; }
    const r = await this._commentSend(room, '/_prizrak/client/v1/rooms/comments/post', { roomId, thread, msgId: inner.msgId }, inner, opts.sec || null);
    return { ...r, msgId: inner.msgId, attachment: inner };
  }
  async editComment(roomId, msgId, text, opts = {}) {
    const room = await this.getRoom(roomId);
    const inner = { t: 'text', body: String(text || ''), msgId, editedAt: Date.now() };
    if (opts.preview) inner.preview = opts.preview;
    if (opts.reply) { const rt0 = replyRef(opts.reply); if (rt0) inner.rt = rt0; }
    { const mn = mentionsRef(opts.mentions); if (mn && mn.length) inner.mn = mn; }
    return this._commentSend(room, '/_prizrak/client/v1/rooms/comments/edit', { roomId, msgId }, inner, opts.sec || null);
  }
  async deleteComment(roomId, msgId) { return this._post('/_prizrak/client/v1/rooms/comments/delete', { roomId, msgId }); }
  async commentCounts(roomId, threads) { try { const r = await this._post('/_prizrak/client/v1/rooms/comments/counts', { roomId, threads: (threads || []).slice(0, 500) }); return { counts: (r && r.counts) || {}, comments: !!(r && r.comments) }; } catch (e) { if (e && e.status === 404) return { counts: {}, comments: false, legacy: true }; throw e; } }
  /** Расшифровать запись комментария → событие { kind: 'text'|'attachment'|…, thread, cid, msgId, from, at, text|attachment, reply, … } */
  async _openComment(roomId, thread, row) {
    if (!row) return null;
    if (row.del) return { kind: 'comment-del', roomId, thread, cid: row.id, msgId: row.msgId, at: row.at, del: true };
    if (row.sk && row.sec && !(this.channelKeys[PrizrakClient.secKeyRoom(roomId, row.sec)] || {})[row.epoch]) await this.ensureSecKeys(roomId, row.sec).catch(() => {}); // 2.1.84: комментарий в закрытой подпапке — её ключом
    const d = await this._openChannelPost0(roomId, { from: row.from, epoch: row.epoch, ct: row.ct, nonce: row.nonce, msgId: row.msgId, at: row.at, seq: 0, ...(row.sk ? { sec: row.sec, sk: 1 } : {}) });
    if (!d) return null;
    return { ...d, roomId, thread, cid: row.id, msgId: d.msgId || row.msgId, at: row.at, ...(row.editedAt ? { editedAt: row.editedAt } : {}) };
  }
  /** Страница комментариев: { after } — новее id, иначе { before } (0 — последние). → { items, more, count, comments } */
  async getComments(roomId, thread, { after = null, before = 0, limit = 100 } = {}) {
    await this.ensureChannelKeys(roomId);
    const q = `roomId=${encodeURIComponent(roomId)}&thread=${encodeURIComponent(thread)}&limit=${Math.max(1, Math.min(500, Number(limit) || 100))}` + (after != null ? `&after=${Math.max(0, Number(after) || 0)}` : `&before=${Math.max(0, Number(before) || 0)}`);
    const r = await this._get(`/_prizrak/client/v1/rooms/comments?${q}`);
    const items = []; let nokey = false;
    for (const row of (r && r.items) || []) { const d = await this._openComment(roomId, thread, row); if (d) { if (d.error === 'нет ключа эпохи') nokey = true; items.push(d); } }
    if (nokey) this.requestChannelKeys(roomId).catch(() => {});
    return { items, more: !!(r && r.more), count: Number(r && r.count) || 0, comments: !!(r && r.comments), postGone: !!(r && r.postGone) };
  }
  // ── 2.1.82: АРХИВ аккаунта на сервере — вся личка (и старые группы без общего ключа). Запись — объект сообщения,
  // запечатанный ключом аккаунта (тем же, что у selfsync; сервер не читает). chat на сервере — HMAC(ключ аккаунта, id чата),
  // сервер не знает, с кем переписка. Одна запись на (чат, msgId); правка — запись с большей версией; удаление — заглушка. ──
  archiveTag(chatId) { const k = this._selfKey(); if (!k) return null; return bytesToHex(sha256(concatBytes(k, new TextEncoder().encode('prizrak-archive-chat-v1:' + String(chatId))))).slice(0, 32); }
  /** items: [{ chat, msgId, at, ver?, rec }] → загружает порциями по 200. → сколько записано. */
  async archivePut(items) {
    const key = this._selfKey(); if (!key || !items || !items.length) return 0;
    let stored = 0;
    for (let i = 0; i < items.length; i += 200) {
      const batch = [];
      for (const it of items.slice(i, i + 200)) {
        if (!it || !it.chat || !it.msgId || !it.rec) continue;
        const tag = this.archiveTag(it.chat); if (!tag) continue;
        let blob; try { blob = sealJSON(key, { chat: String(it.chat), rec: it.rec }); } catch { continue; }
        if (blob.length > 256 * 1024) continue; // запись вложения — только метаданные; огромный текст не архивируем
        batch.push({ chat: tag, msgId: String(it.msgId).slice(0, 128).replace(/[^A-Za-z0-9_.:!@-]/g, '_'), at: Math.max(0, Math.floor(Number(it.at) || 0)), ver: Math.max(1, Math.floor(Number(it.ver) || 1)), blob });
      }
      if (!batch.length) continue;
      const r = await this._post('/_prizrak/client/v1/archive/put', { items: batch });
      stored += Number(r && r.stored) || 0;
    }
    return stored;
  }
  /** Удалить из архива сообщения чата (msgIds) или весь чат (msgIds = null) — заглушкой, она уйдёт на все свои устройства. */
  async archiveForget(chatId, msgIds = null) {
    const tag = this.archiveTag(chatId); if (!tag) return 0;
    const ids = Array.isArray(msgIds) ? msgIds.map((x) => String(x).slice(0, 128).replace(/[^A-Za-z0-9_.:!@-]/g, '_')) : null;
    if (ids && !ids.length) return 0;
    const r = await this._post('/_prizrak/client/v1/archive/forget', { chat: tag, ...(ids ? { msgIds: ids } : {}) });
    return Number(r && r.forgotten) || 0;
  }
  _archOpen(row) {
    if (!row) return null;
    if (row.del) return { del: true, msgId: row.msgId, useq: row.useq, at: row.at, tag: row.chat || null };
    try { const o = openJSON(this._selfKey(), row.blob); if (!o || !o.rec || !o.chat) return null; return { chat: o.chat, rec: o.rec, msgId: row.msgId, at: row.at, ver: row.ver, useq: row.useq }; } catch { return null; }
  }
  /** Изменения архива после курсора after (useq): новые/изменённые записи и заглушки удалений. → { items, head, more } */
  async archiveChanges(after = 0, limit = 500) {
    const r = await this._get(`/_prizrak/client/v1/archive/changes?after=${Math.max(0, Number(after) || 0)}&limit=${Math.max(1, Math.min(2000, Number(limit) || 500))}`);
    const items = []; let last = Number(after) || 0;
    for (const row of (r && r.items) || []) { last = Math.max(last, Number(row.useq) || 0); const o = this._archOpen(row); if (o) items.push(o); }
    return { items, head: Number(r && r.head) || 0, more: !!(r && r.more), next: last };
  }
  /** Страница архива одного чата назад по времени (before — время, 0 — самые новые). → { items (новые первыми), more } */
  async archivePage(chatId, before = 0, limit = 100) {
    const tag = this.archiveTag(chatId); if (!tag) return { items: [], more: false };
    const r = await this._get(`/_prizrak/client/v1/archive/page?chat=${tag}&before=${Math.max(0, Number(before) || 0)}&limit=${Math.max(1, Math.min(1000, Number(limit) || 100))}`);
    const items = []; for (const row of (r && r.items) || []) { const o = this._archOpen(row); if (o && !o.del) items.push(o); }
    return { items, more: !!(r && r.more) };
  }
  async archiveStats() { try { return await this._get('/_prizrak/client/v1/archive/stats'); } catch { return null; } }
  async _openChannelPage(roomId, posts, more, next) {
    posts = Array.isArray(posts) ? posts : [];
    for (const sid of new Set(posts.filter((p) => p && p.sk && p.sec).map((p) => p.sec))) { // 2.1.80: ключи закрытых подпапок — если какой-то эпохи нет, спрашиваем без паузы
      const have = this.channelKeys[PrizrakClient.secKeyRoom(roomId, sid)] || {};
      const lacks = posts.some((p) => p && p.sk && p.sec === sid && !have[p.epoch]);
      try { await this.ensureSecKeys(roomId, sid, lacks); } catch {}
    }
    const out = []; for (const p of posts) out.push(await this._openChannelPost(roomId, p));
    if (more) out.more = true;
    if (next != null) out.next = Number(next) || 0; // 2.1.80: страница могла целиком отфильтроваться (закрытые подпапки) — куда идти дальше
    // Если каких-то постов не расшифровать (нет ключа эпохи) — просим владельца выдать ключ.
    if (out.some((d) => d.error === 'нет ключа эпохи')) this.requestChannelKeys(roomId).catch(() => {});
    return out;
  }
  /** Попросить владельца/админов канала выдать нам ключ (если поста не расшифровать). */
  async requestChannelKeys(roomId) {
    const now = Date.now(); this._keyReq ||= {};
    if (this._keyReq[roomId] && now - this._keyReq[roomId] < 8000) return;
    this._keyReq[roomId] = now;
    try { await this._post('/_prizrak/client/v1/rooms/channel/request-keys', { roomId }); } catch {}
  }
  /**
   * Приём поста канала с самолечением ключа: если эпохи-ключа ещё нет — просим
   * владельца выдать и повторяем расшифровку пару раз, прежде чем показать ошибку.
   */
  async _handleChannelPost(roomId, post, onEvent, tries = 0) {
    try { await this.ensureChannelKeys(roomId); } catch {}
    if (post && post.sk && post.sec) { try { await this.ensureSecKeys(roomId, post.sec, tries > 0); } catch {} } // 2.1.80: ключ закрытой подпапки
    const d = await this._openChannelPost(roomId, post);
    if (d && d._ignore) return;
    if (d.error === 'нет ключа эпохи' && tries < 3) {
      if (tries === 0) this.requestChannelKeys(roomId).catch(() => {});
      setTimeout(() => this._handleChannelPost(roomId, post, onEvent, tries + 1), 1500);
      return;
    }
    onEvent(d);
  }
  // ── Реакции на посты канала ────────────────────────────────────────────────
  /** Настройки реакций канала (владелец/админ). */
  async setRoomReactions(roomId, opts) { return this._post('/_prizrak/client/v1/rooms/reactions/settings', { roomId, ...opts }); }
  /** Переключить бесплатную реакцию. Возвращает сводку {counts, mine, paid, myPaid}. */
  async reactChannel(roomId, msgId, emoji) { return this._post('/_prizrak/client/v1/rooms/channel/react', { roomId, msgId, emoji }); }
  /**
   * Платная реакция: сначала переводим 👻 автору через Банк Призраков,
   * затем фиксируем реакцию на сервере канала. ownerId — кому летят призраки.
   */
  async reactPaidChannel(roomId, msgId, amount, ownerId) {
    const amt = Math.floor(Number(amount)); if (!(amt > 0)) throw new Error('Некорректная сумма');
    if (ownerId && ownerId !== this.userId) await this.sendGhosts(ownerId, amt); // донат автору (банк)
    return this._post('/_prizrak/client/v1/rooms/channel/react-paid', { roomId, msgId, amount: amt });
  }
  /** Сводка реакций по всем постам канала (для текущего пользователя). */
  async channelReactions(roomId) { const d = await this._get(`/_prizrak/client/v1/rooms/channel/reactions?roomId=${encodeURIComponent(roomId)}`); return d.reactions || {}; }
  async rotateChannel(roomId) {
    const { epoch } = await this._post('/_prizrak/client/v1/rooms/channel/rotate', { roomId });
    const key = randomBytes(32); (this.channelKeys[roomId] ||= {})[epoch] = bytesToHex(key);
    try { await this._setChannelSecret(roomId, epoch, bytesToHex(key)); } catch {} // новый ключ — на сервер канала
    const room = await this.getRoom(roomId);
    const members = [...new Set([room.owner, ...room.admins, ...room.subscribers, ...room.members])].filter((u) => !(room.banned || []).includes(u));
    const grants = [];
    for (const u of members) {
      try { grants.push({ userId: u, epoch, wrapped: await this._wrapFor(u, key) }); }
      catch { /* участник недоступен (офлайн/чужой сервер) — получит ключ позже, при следующем invite/ensure */ }
    }
    if (grants.length) await this._post('/_prizrak/client/v1/rooms/channel/grant', { roomId, grants });
    return { epoch, granted: grants.filter((g) => g.userId !== this.userId).length };
  }
  // ── 00G: группы на ОБЩЕМ ключе ─────────────────────────────────────────────────────────────────────────────
  // Сообщение группы шифруется ОДИН раз ключом эпохи комнаты (как пост канала) и ложится одной строкой в журнал
  // комнаты на сервере. Ключ раздаётся только обёрнутым на PGP-ключ каждого участника. Раз ключ общий — автор
  // подписывает сообщение своим «ключом автора» (Ed25519), удостоверенным его PGP-паспортом: подделать авторство не
  // может ни другой участник, ни сервер.
  _isGk(room) { return !!(room && room.type === 'group' && room.gk); }
  isGkRoom(roomId) { return !!(this._gkRooms && this._gkRooms.has(roomId)); }
  async _authorKey() {
    if (this._ak && this._ak.priv && this._ak.cert) return this._ak;
    const priv = randomBytes(32); const pub = bytesToHex(ed25519.getPublicKey(priv));
    const cert = await pgpSign(this.identity.pgp.privateKey, new TextEncoder().encode(`prizrak/author-key|v1|${this.userId}|${pub}`));
    this._ak = { priv: bytesToHex(priv), pub, cert }; return this._ak;
  }
  static _gkSigMsg(roomId, epoch, o) {
    const body = { ...o }; delete body.s;
    const h = bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(body))));
    return new TextEncoder().encode(`prizrak/gk|v1|${roomId}|${epoch}|${o.msgId || ''}|${o.from || ''}|${h}`);
  }
  async _gkKeyFor(room) {
    const roomId = room.id;
    await this.ensureChannelKeys(roomId);
    let epoch = room.keyEpoch || 1;
    if (room.keyStale) { try { const r = await this.rotateGk(roomId, epoch); epoch = r.epoch; } catch { /* нет прав/гонка — пишем текущей */ } }
    let hex = this.channelKeys[roomId]?.[epoch];
    if (!hex) { await this.ensureChannelKeys(roomId); hex = this.channelKeys[roomId]?.[epoch]; }
    if (!hex) { this.requestChannelKeys(roomId).catch(() => {}); this._askOwnDevicesForKey(roomId); const e = new Error('Ждём ключ группы от участников — попробуйте через минуту'); e.code = 'gk-nokey'; throw e; }
    return { epoch, hex };
  }
  async _postGk(room, inner, _retry = 0) {
    // 2.1.80: в подпапку — метка sec; закрытая подпапка — СВОЙ ключ (эпоха подпапки), открытая — ключ группы.
    const sec = inner && inner.sec ? String(inner.sec) : null;
    if (sec) this._secAssertPost(room, sec);
    const closed = !!(sec && _secById(room, sec) && !_secOpen(room, sec));
    const { epoch, hex } = closed ? await this._secKeyFor(room, sec) : await this._gkKeyFor(room);
    const ak = await this._authorKey();
    const o = { ...inner, from: this.userId, a: { pub: ak.pub, cert: ak.cert } };
    o.s = bytesToHex(ed25519.sign(PrizrakClient._gkSigMsg(room.id, epoch, o), hexToBytes(ak.priv)));
    const { nonce, ciphertext } = encryptBlob(new TextEncoder().encode(JSON.stringify(o)), hexToBytes(hex));
    try {
      return await this._post('/_prizrak/client/v1/rooms/channel/post', { roomId: room.id, msgId: inner.msgId, epoch, ct: bytesToHex(ciphertext), nonce: bytesToHex(nonce), ...(sec ? { sec, sk: closed ? 1 : 0 } : {}) });
    } catch (e) {
      // подпапку закрыли/сменили ей ключ между снимком и отправкой — берём свежий снимок и повторяем один раз
      if (_retry < 2 && e && e.status === 409) { const fresh = await this.getRoom(room.id); return this._postGk(fresh, inner, _retry + 1); }
      throw e;
    }
  }
  // Проверка автора: подпись ключом автора + удостоверение этого ключа PGP-паспортом отправителя (кэш на пару).
  // 2.1.188 (Fox 04.10: krasivaya перерегистрировалась на другом сервере, первая проверка её ключа автора не сошлась —
  // и клиент ЗАПОМНИЛ «плохой» на всю сессию, отбрасывая все её сообщения до перезапуска). Теперь: «хороший» помним,
  // «плохой» — не дольше AK_RETRY_MS и перед тем, как сдаться, один раз перечитываем паспорт заново (bundle могла
  // быть устаревшей/чужой в первые секунды после регистрации). Причина отказа — в журнал (_gkVerifyWhy).
  static get AK_RETRY_MS() { return 60 * 1000; }
  async _gkVerify(roomId, epoch, o, from) {
    this._gkVerifyWhy = '';
    if (!o || !o.a || !o.s) { this._gkVerifyWhy = 'нет ключа автора/подписи в сообщении'; return false; }
    if (o.from !== from) { this._gkVerifyWhy = `автор внутри (${o.from}) ≠ отправитель (${from})`; return false; }
    const ck = from + '|' + o.a.pub;
    const cached = this._akOk.get(ck);
    let ok = cached === true ? true : (cached && cached.bad && Date.now() - cached.at < PrizrakClient.AK_RETRY_MS ? false : null);
    if (cached && cached.bad && ok === false) { this._gkVerifyWhy = 'сертификат ключа автора не сходится (повтор проверки через минуту)'; return false; }
    if (ok == null) {
      const msg = new TextEncoder().encode(`prizrak/author-key|v1|${from}|${o.a.pub}`);
      const check = async (pgp) => { try { return await pgpVerify(pgp, msg, o.a.cert); } catch { return false; } };
      let pgp = null, fetchErr = '';
      if (from === this.userId) pgp = this.identity.pgp.publicKey;
      else { try { const b = await this.fetchBundle(from); pgp = b && b.pgpPublicKey; } catch (e) { fetchErr = (e && e.message) || String(e); } }
      if (!pgp) { this._gkVerifyWhy = 'паспорт автора не получен' + (fetchErr ? ': ' + fetchErr : ''); return false; } // не кэшируем — повторим
      ok = await check(pgp);
      if (!ok && from !== this.userId) { // паспорт мог быть устаревшим — перечитать свежий и проверить ещё раз
        try { const b2 = await this.fetchBundle(from); if (b2 && b2.pgpPublicKey && b2.pgpPublicKey !== pgp) ok = await check(b2.pgpPublicKey); } catch {}
      }
      if (ok) this._akOk.set(ck, true); else { this._akOk.set(ck, { bad: true, at: Date.now() }); this._gkVerifyWhy = 'сертификат ключа автора не подписан паспортом ' + from; return false; }
    }
    try { if (ed25519.verify(hexToBytes(o.s), PrizrakClient._gkSigMsg(roomId, epoch, o), hexToBytes(o.a.pub))) return true; } catch {}
    this._gkVerifyWhy = `подпись сообщения не сходится (эпоха ${epoch})`;
    return false;
  }
  // Новая эпоха (состав уменьшился / админ удалил участника): ключ → обёртки всем текущим участникам (порциями).
  async rotateGk(roomId, expect = null) {
    const r = await this._post('/_prizrak/client/v1/rooms/channel/rotate', { roomId, ...(expect != null ? { expect } : {}) });
    const epoch = r.epoch;
    if (r.already) { await this.ensureChannelKeys(roomId); if (!this.channelKeys[roomId]?.[epoch]) this.requestChannelKeys(roomId).catch(() => {}); return { epoch, already: true }; }
    const rep = await this._gkIssueKey(roomId, epoch);
    return { epoch, granted: rep.granted, total: rep.total, failed: rep.failed };
  }
  // Ключ эпохи → обёртки участникам (пачками по 500). keyHex — уже существующий ключ (до-раздача), иначе новый.
  // only — только этим (кому не хватает). 2.1.77: итог с причинами отказов (раньше ошибки глотались молча — Fox 30.09:
  // группу перевели, а на сервере не оказалось НИ ОДНОЙ обёртки, и никто этого не видел).
  async _gkIssueKey(roomId, epoch, keyHex = null, only = null) {
    const key = keyHex ? hexToBytes(keyHex) : randomBytes(32);
    if (!keyHex) (this.channelKeys[roomId] ||= {})[epoch] = bytesToHex(key);
    const room = await this.getRoom(roomId);
    let members = [...new Set([room.owner, ...(room.admins || []), ...(room.members || [])])].filter((u) => u && !(room.banned || []).includes(u));
    if (Array.isArray(only)) { const want = new Set(only); members = members.filter((u) => want.has(u)); }
    const rep = { epoch, total: members.length, granted: 0, failed: [] };
    const fail = (u, why) => { rep.failed.push({ userId: u, why: String(why || 'ошибка') }); try { this._log && this._log(`[gk] ключ ${roomId} эп.${epoch} → ${u}: НЕ выдан — ${why}`); } catch {} };
    let grants = [];
    const flush = async () => {
      if (!grants.length) return;
      const batch = grants; grants = [];
      try {
        const r = await this._post('/_prizrak/client/v1/rooms/channel/grant', { roomId, grants: batch });
        const stored = r && typeof r.stored === 'number' ? r.stored : batch.length; // старый сервер не считает
        rep.granted += stored;
        if (stored < batch.length) for (const g of batch.slice(stored)) fail(g.userId, 'сервер не принял');
      } catch (e) { for (const g of batch) fail(g.userId, 'сервер: ' + ((e && e.message) || e)); }
    };
    for (const u of members) {
      try {
        let ik = null;
        if (u === this.userId) ik = this.identity && this.identity.identityKey && bytesToHex(this.identity.identityKey.pub);
        else { const b = await this.fetchBundle(u); ik = b && b.identityKey; }
        if (!ik) { fail(u, 'нет ключа личности'); continue; }
        grants.push({ userId: u, epoch, wrapped: this._wrapKeyX1(ik, key) });
      } catch (e) { fail(u, (e && e.message) || e); continue; }
      if (grants.length >= 500) await flush();
    }
    await flush();
    try { this._log && this._log(`[gk] ключ ${roomId} эп.${epoch}: выдан ${rep.granted} из ${rep.total}${rep.failed.length ? ', не выдан ' + rep.failed.length : ''}`); } catch {}
    return rep;
  }
  // 2.1.164/2.1.202 (Fox 30.09: «кнопка Запросить ничего не решает»): запрос ключа от ВЛАДЕЛЬЦА сервер не шлёт его же
  // устройствам. Свои устройства делятся ключами группы/канала напрямую — запечатанным self-sync (ключ аккаунта, E2E).
  _askOwnDevicesForKey(roomId) {
    this._ownAskAt ||= {}; const now = Date.now(); if (this._ownAskAt[roomId] && now - this._ownAskAt[roomId] < 20000) return; this._ownAskAt[roomId] = now;
    this._selfBroadcast({ t: 'gk-keyreq', roomId, dev: this.deviceId || null }).catch(() => {});
  }
  async _onOwnKeyReq(obj) {
    const roomId = obj && obj.roomId; if (!roomId || (obj.dev && obj.dev === this.deviceId)) return;
    const keys = this.channelKeys[roomId]; if (!keys || !Object.keys(keys).length) return;
    this._ownGiveAt ||= {}; const now = Date.now(); if (this._ownGiveAt[roomId] && now - this._ownGiveAt[roomId] < 15000) return; this._ownGiveAt[roomId] = now;
    await this._selfBroadcast({ t: 'gk-key', roomId, keys: { ...keys } });
    try { this._log && this._log(`[gk] ключ ${roomId} → своему устройству ${obj.dev || '?'} (эпох ${Object.keys(keys).length})`); } catch {}
    try { await this.grantKeysTo(roomId, this.userId); } catch {} // и на сервер — новым форматом, для будущих устройств
  }
  _onOwnKey(obj) {
    const roomId = obj && obj.roomId; if (!roomId || !obj.keys || typeof obj.keys !== 'object') return false;
    this.channelKeys[roomId] ||= {}; let n = 0;
    for (const [ep, hex] of Object.entries(obj.keys)) if (typeof hex === 'string' && /^[0-9a-f]{64}$/i.test(hex) && !this.channelKeys[roomId][ep]) { this.channelKeys[roomId][ep] = hex; n++; }
    if (n) { try { this._log && this._log(`[gk] ключ ${roomId}: получен от своего устройства (эпох ${n})`); } catch {} }
    return n > 0;
  }
  /** 2.1.77: до-раздать ключ текущей эпохи тем, у кого его нет (сервер знает, у кого нет). Делает любой, у кого ключ есть. */
  async gkHeal(roomId, { all = false } = {}) {
    await this.ensureChannelKeys(roomId);
    const room = await this.getRoom(roomId);
    if (!room || !room.gk) return { notGk: true, granted: 0, total: 0, failed: [] };
    const epoch = room.keyEpoch || 1; const hex = this.channelKeys[roomId]?.[epoch];
    if (!hex) { this.requestChannelKeys(roomId).catch(() => {}); return { noKey: true, epoch, granted: 0, total: 0, failed: [] }; }
    if (all) return this._gkIssueKey(roomId, epoch, hex, null); // «Раздать ключ заново» вручную — всем, новым форматом
    const m = await this._get(`/_prizrak/client/v1/rooms/gk-missing?roomId=${encodeURIComponent(roomId)}`);
    const missing = (m && m.missing) || [];
    if (!missing.length) return { epoch, granted: 0, total: 0, failed: [], allHave: true, members: (m && m.total) || 0 };
    return this._gkIssueKey(roomId, epoch, hex, missing);
  }
  /** Фоновая до-раздача по всем моим группам на общем ключе (не чаще раза в 10 мин на группу). */
  async gkHealAll() {
    this._gkHealAt ||= {};
    for (const roomId of [...(this._gkRooms || [])]) {
      const now = Date.now(); if (this._gkHealAt[roomId] && now - this._gkHealAt[roomId] < 600000) continue; this._gkHealAt[roomId] = now;
      try { await this.gkHeal(roomId); } catch (e) { try { this._log && this._log(`[gk] до-раздача ${roomId}: ${(e && e.message) || e}`); } catch {} }
    }
    for (const roomId of [...(this._secRooms || [])]) { // 2.1.80: ключи закрытых подпапок (группы и каналы)
      const k = 'sec:' + roomId; const now = Date.now(); if (this._gkHealAt[k] && now - this._gkHealAt[k] < 600000) continue; this._gkHealAt[k] = now;
      try { await this.secHeal(roomId); } catch {}
    }
  }
  // ── 2.1.80: ПОДПАПКИ (разделы) в группах и каналах ───────────────────────────────────────────────────────────
  // Раздел — ветка журнала комнаты (пост с меткой sec). Открытый — ключ группы/канала; закрытый — свой ключ с эпохами
  // в «ключ-комнате» <roomId>/<secId> (те же обёртки x1, что у группы на общем ключе). Имя раздела шифруется ключом
  // группы (meta) — сервер видит только id, родителя и правило доступа.
  static secKeyRoom(roomId, secId) { return `${roomId}/${secId}`; }
  _noteSecRoom(room) {
    this._secRooms ||= new Set();
    const closed = _secList(room).some((s) => s && (!_secOpen(room, s.id) || (s.keyEpoch || 1) >= 2));
    if (room && room.id) { if (closed) this._secRooms.add(room.id); else this._secRooms.delete(room.id); }
  }
  /** 2.1.80: подпапка, открытая в приложении, — для отправок без явного opts.sec (голосовые, файлы, видео…). */
  setSendSection(roomId, sec) { this._sendSec ||= {}; if (sec) this._sendSec[roomId] = String(sec); else delete this._sendSec[roomId]; }
  _secFor(roomId, opts) { if (opts && Object.prototype.hasOwnProperty.call(opts, 'sec')) return opts.sec ? String(opts.sec) : null; return (this._sendSec && this._sendSec[roomId]) || null; }
  _secAssertPost(room, sec) {
    if (!room || !room.sectionsOn || !_secById(room, sec)) { const e = new Error('Подпапка не найдена (удалена или подпапки выключены)'); e.code = 'sec-gone'; throw e; }
    if (!_canReadSec(room, sec, this.userId)) { const e = new Error('Нет доступа к подпапке'); e.code = 'sec-denied'; throw e; }
    if (_secPostAllowed(room, sec, this.userId) === false) { const e = new Error('В этой подпапке пишут только её владельцы'); e.code = 'sec-owners'; throw e; } // 2.1.84
  }
  async _secOp(roomId, op, body = {}) { return this._post('/_prizrak/client/v1/rooms/sec', { op, roomId, ...body }); }
  // Ключ группы/канала текущей эпохи — для шифрования имён разделов.
  async _rootKeyNow(room) {
    await this.ensureChannelKeys(room.id);
    if (this._isGk(room)) return this._gkKeyFor(room);
    const epoch = room.keyEpoch || 1; const hex = this.channelKeys[room.id]?.[epoch];
    if (!hex) throw new Error('Нет ключа канала — имя подпапки не зашифровать');
    return { epoch, hex };
  }
  async _encSecMeta(room, meta) {
    const { epoch, hex } = await this._rootKeyNow(room);
    const pt = new TextEncoder().encode(JSON.stringify({ n: String(meta.name || '').trim().slice(0, 64), ...(meta.icon ? { i: String(meta.icon).slice(0, 8) } : {}) }));
    const { nonce, ciphertext } = encryptBlob(pt, hexToBytes(hex));
    return { ct: bytesToHex(ciphertext), nonce: bytesToHex(nonce), epoch };
  }
  /** Имя раздела (расшифровка ключом группы; null — ключа нет). Синхронно: ключи уже в памяти после ensureChannelKeys. */
  secMeta(roomId, s) {
    if (!s || !s.meta || !s.meta.ct) return null;
    this._secMetaCache ||= new Map();
    const ck = s.meta.ct; if (this._secMetaCache.has(ck)) return this._secMetaCache.get(ck);
    const hex = this.channelKeys[roomId]?.[s.meta.epoch]; if (!hex) return null;
    try { const o = JSON.parse(new TextDecoder().decode(decryptBlob(hexToBytes(hex), hexToBytes(s.meta.nonce), hexToBytes(s.meta.ct)))); const v = { name: String(o.n || ''), icon: o.i || null }; this._secMetaCache.set(ck, v); return v; } catch { return null; }
  }
  secName(roomId, s) { const m = this.secMeta(roomId, s); return m ? m.name : null; }
  /** Разделы комнаты с расшифрованными именами (для интерфейса). */
  async sectionsOf(roomId, room = null) {
    room = room || await this.getRoom(roomId);
    try { await this.ensureChannelKeys(roomId); } catch {}
    return _secList(room).map((s) => ({ ...s, name: this.secName(roomId, s) }));
  }
  async secCreate(roomId, { name, parentId = null, rule = null, icon = null, owners = null, comments = false, write = undefined } = {}) {
    const room = await this.getRoom(roomId);
    const meta = await this._encSecMeta(room, { name, icon });
    const r = await this._secOp(roomId, 'sec-create', { parentId, meta, rule: rule || { minRole: 'member', allow: [] }, ...(Array.isArray(owners) && owners.length ? { owners } : {}), ...(comments ? { comments: true } : {}), ...(write === 'owners' || write === 'all' ? { write } : {}) }); // 2.1.84: владельцы, комментарии; 2.1.85: кто пишет
    if (r && r.room) this._noteSecRoom(r.room);
    // закрытая — сразу выпускаем её ключ (иначе первый, кто пишет, ждал бы)
    if (r && r.id && r.room && !_secOpen(r.room, r.id)) { try { await this._secKeyFor(r.room, r.id); } catch (e) { try { this._log && this._log(`[sec] ключ новой подпапки: ${(e && e.message) || e}`); } catch {} } }
    return r;
  }
  async secUpdate(roomId, id, { name, icon, rule, parentId, order, owners, comments, write } = {}) {
    const body = { id };
    if (write === 'owners' || write === 'all') body.write = write; // 2.1.85
    if (owners !== undefined) body.owners = Array.isArray(owners) ? owners : []; // 2.1.84
    if (comments !== undefined) body.comments = !!comments;
    if (name !== undefined) { const room = await this.getRoom(roomId); body.meta = await this._encSecMeta(room, { name, icon }); }
    if (rule !== undefined) body.rule = rule;
    if (parentId !== undefined) body.parentId = parentId;
    if (order !== undefined) body.order = order;
    const r = await this._secOp(roomId, 'sec-update', body);
    try { const room = await this.getRoom(roomId); const s = _secById(room, id); if (s && !_secOpen(room, id) && _canReadSec(room, id, this.userId)) await this._secKeyFor(room, id); else if (s) await this.secHeal(roomId, room); } catch {}
    return r;
  }
  async secDelete(roomId, id) { return this._secOp(roomId, 'sec-delete', { id }); }
  async secDeleteAll(roomId) { return this._secOp(roomId, 'sec-delete-all'); }
  async setSectionsOn(roomId, on) { return this.setRoomSettings(roomId, { sectionsOn: !!on }); }
  /** Мои ключи закрытого раздела (все эпохи, что мне выданы). */
  async ensureSecKeys(roomId, secId, force = false) {
    const kr = PrizrakClient.secKeyRoom(roomId, secId); this.channelKeys[kr] ||= {};
    this._secKeysAt ||= {}; const now = Date.now();
    if (!force && this._secKeysAt[kr] && now - this._secKeysAt[kr] < 4000) return this.channelKeys[kr];
    this._secKeysAt[kr] = now;
    let res = null; try { res = await this._secOp(roomId, 'sec-keys', { id: secId }); } catch { return this.channelKeys[kr]; }
    for (const [ep, wrapped] of Object.entries((res && res.keys) || {})) {
      if (this.channelKeys[kr][ep]) continue;
      try { this.channelKeys[kr][ep] = bytesToHex(await this._unwrapKey(wrapped)); } catch (e) { try { this._log && this._log(`[sec] ключ ${kr} эп.${ep}: не открыть — ${(e && e.message) || e}`); } catch {} }
    }
    return this.channelKeys[kr];
  }
  /** Ключ закрытого раздела для отправки: свежая эпоха (если раздел помечен — сменить), иначе ждём выдачи. */
  async _secKeyFor(room, secId) {
    const roomId = room.id; const kr = PrizrakClient.secKeyRoom(roomId, secId);
    const s = _secById(room, secId); if (!s) { const e = new Error('Подпапка удалена'); e.code = 'sec-gone'; throw e; }
    let epoch = s.keyEpoch || 1;
    if (s.keyStale) { const r = await this.secRotate(roomId, secId, epoch); epoch = r.epoch; }
    let hex = (this.channelKeys[kr] || {})[epoch];
    if (!hex) { await this.ensureSecKeys(roomId, secId, true); hex = (this.channelKeys[kr] || {})[epoch]; }
    if (!hex) { this._askOwnDevicesForKey(kr); const e = new Error('Ждём ключ подпапки от участников — попробуйте через минуту'); e.code = 'sec-nokey'; throw e; }
    return { epoch, hex };
  }
  /** Новая эпоха ключа раздела (атомарно на сервере; гонку выигрывает один — он и выпускает ключ). */
  async secRotate(roomId, secId, expect = null) {
    const r = await this._secOp(roomId, 'sec-rotate', { id: secId, ...(expect != null ? { expect } : {}) });
    const epoch = r.epoch;
    if (r.already) { await this.ensureSecKeys(roomId, secId, true); return { epoch, already: true }; }
    const rep = await this._secIssueKey(roomId, secId, epoch);
    return { epoch, ...rep };
  }
  // Выдать ключ(и) раздела допущенным, у кого их нет. keyHex — уже есть (до-раздача), иначе новый ключ этой эпохи.
  // Новичку — ВСЕ эпохи, что есть у меня (решение Fox: новый допущенный видит всю историю раздела).
  async _secIssueKey(roomId, secId, epoch, keyHex = null) {
    const kr = PrizrakClient.secKeyRoom(roomId, secId); this.channelKeys[kr] ||= {};
    if (!keyHex) this.channelKeys[kr][epoch] = bytesToHex(randomBytes(32));
    const m = await this._secOp(roomId, 'sec-missing', { id: secId });
    const missing = (m && m.missing) || [];
    const rep = { epoch, total: missing.length, granted: 0, failed: [] };
    let grants = [];
    const flush = async () => { if (!grants.length) return; const b = grants; grants = []; try { const r = await this._secOp(roomId, 'sec-grant', { id: secId, grants: b }); rep.granted += (r && r.stored) || 0; } catch (e) { rep.failed.push({ why: String((e && e.message) || e) }); } };
    for (const u of missing) {
      let ik = null;
      try { if (u === this.userId) ik = bytesToHex(this.identity.identityKey.pub); else { const b = await this.fetchBundle(u); ik = b && b.identityKey; } } catch { ik = null; }
      if (!ik) { rep.failed.push({ userId: u, why: 'нет ключа личности' }); continue; }
      for (const [ep, hex] of Object.entries(this.channelKeys[kr])) { try { grants.push({ userId: u, epoch: Number(ep), wrapped: this._wrapKeyX1(ik, hexToBytes(hex)) }); } catch {} }
      if (grants.length >= 400) await flush();
    }
    await flush();
    try { this._log && this._log(`[sec] ключ ${kr} эп.${epoch}: выдан ${rep.granted} обёрток ${missing.length} допущенным${rep.failed.length ? ', не выдан ' + rep.failed.length : ''}`); } catch {}
    return rep;
  }
  /** До-раздать ключи закрытых разделов тем допущенным, у кого их нет (новые участники, повышенные роли). */
  async secHeal(roomId, room = null) {
    room = room || await this.getRoom(roomId);
    const out = [];
    for (const s of _secList(room)) {
      // закрытые — всегда; открытые — если когда-то были закрытыми (эпоха ≥ 2: у старых постов свой ключ, новым читателям он тоже нужен)
      if ((_secOpen(room, s.id) && (s.keyEpoch || 1) < 2) || !_canReadSec(room, s.id, this.userId) || s.keyStale) continue;
      const ep = s.keyEpoch || 1; const kr = PrizrakClient.secKeyRoom(roomId, s.id);
      await this.ensureSecKeys(roomId, s.id);
      const hex = (this.channelKeys[kr] || {})[ep]; if (!hex) continue;
      try { out.push({ sec: s.id, ...(await this._secIssueKey(roomId, s.id, ep, hex)) }); } catch {}
    }
    return out;
  }
  _secHealSoon(roomId) {
    this._secHealT ||= {}; clearTimeout(this._secHealT[roomId]);
    this._secHealT[roomId] = setTimeout(() => { this.secHeal(roomId).catch(() => {}); }, 4000 + Math.floor(Math.random() * 4000));
    if (this._secHealT[roomId] && this._secHealT[roomId].unref) this._secHealT[roomId].unref();
  }
  /** Перенести сообщение в другой раздел (владелец/админ). seq — его позиция в журнале. toSec=null — в основной чат. */
  async moveToSection(roomId, msgId, seq, toSec = null) {
    const room = await this.getRoom(roomId);
    const res = await this._get(`/_prizrak/client/v1/rooms/channel/history?roomId=${encodeURIComponent(roomId)}&since=${Math.max(0, Number(seq) - 1)}&limit=1`);
    const p = (res && res.posts || []).find((x) => x && x.msgId === msgId); if (!p) throw new Error('Сообщение не найдено');
    if (p.sk && p.sec) await this.ensureSecKeys(roomId, p.sec);
    await this.ensureChannelKeys(roomId);
    const fromHex = this.channelKeys[p.sk && p.sec ? PrizrakClient.secKeyRoom(roomId, p.sec) : roomId]?.[p.epoch];
    if (!fromHex) throw new Error('Нет ключа, чтобы перенести это сообщение');
    const o = JSON.parse(new TextDecoder().decode(decryptBlob(hexToBytes(fromHex), hexToBytes(p.nonce), hexToBytes(p.ct))));
    const closed = !!(toSec && _secById(room, toSec) && !_secOpen(room, toSec));
    const k = closed ? await this._secKeyFor(room, toSec) : (room.type === 'channel' ? { epoch: room.keyEpoch || 1, hex: this.channelKeys[roomId]?.[room.keyEpoch || 1] } : await this._gkKeyFor(room));
    if (!k || !k.hex) throw new Error('Нет ключа подпапки');
    // подпись автора не трогаем (её нельзя переподписать за автора) — она проверяется по эпохе, в которой он писал (sigEp)
    const { nonce, ciphertext } = encryptBlob(new TextEncoder().encode(JSON.stringify(o)), hexToBytes(k.hex));
    const sigEp = o && o.a ? (p.sigEp != null ? p.sigEp : p.epoch) : undefined;
    return this._secOp(roomId, 'channel-move', { msgId, sec: toSec || null, epoch: k.epoch, ct: bytesToHex(ciphertext), nonce: bytesToHex(nonce), sk: closed ? 1 : 0, ...(sigEp != null ? { sigEp } : {}) });
  }
  // ── 2.1.80: «Закрыть группу паролем» — сервер знает только флаг и счётчик сбросов ─────────────────────────────
  async lockRequestReset(roomId, appPw = false) { return this._secOp(roomId, 'lock-req', { appPw: !!appPw }); }
  async lockResetMember(roomId, userId) { return this._secOp(roomId, 'lock-reset', { userId }); }
  async lockDismissRequest(roomId, userId) { return this._secOp(roomId, 'lock-req-dismiss', { userId }); }
  /** Проверочный хеш пароля группы — на все свои устройства (зашифровано ключом аккаунта, как остальная самосинхронизация). */
  static groupLockRecord(password) { return groupLockRecord(password); }
  static groupLockCheck(password, rec) { return groupLockCheck(password, rec); }
  async syncGroupLock(roomId, rec) { return this._selfBroadcast({ t: 'gk-lock', roomId, rec: rec || null }); }
  // 2.1.92 (Fox): «Заблокировать Призрак» на одном устройстве → запереть приложение на ВСЕХ своих устройствах.
  // Разблокировка персональна (каждое устройство разблокируют отдельно) — её не рассылаем. Приходит как событие
  // kind:'app-lock' (через общий self-sync; see _decodeSelfObj fallback). Устройство без пин-кода событие игнорирует.
  async syncAppLock() { return this._selfBroadcast({ t: 'app-lock', at: Date.now() }); }
  // 2.1.93 (Fox): UnifiedPush (без Google/FCM). Хост (нативный Android) получает endpoint от выбранного
  // дистрибьютора и регистрирует его на домашнем сервере. endpoint='' (или null) — отписка. Контент в push
  // НЕ уходит — только сигнал «wake», по которому спящий клиент сам идёт за историей (см. wakeFetch на хосте).
  async registerPush(opts) {
    if (!this.token) return { ok: false };
    // Мульти-метод: строка = старый endpoint (ntfy); объект = {method, token, endpoint, gateway}.
    const o = (opts && typeof opts === 'object') ? opts : { endpoint: opts || '' };
    return this._post('/_prizrak/client/v1/push/register', {
      deviceId: this.deviceId || '',
      method: o.method || (o.endpoint ? 'ntfy' : 'fcm'),
      endpoint: o.endpoint || '',
      token: o.token || '',
      gateway: o.gateway || '',
    });
  }
  async unregisterPush() { return this._post('/_prizrak/client/v1/push/register', { deviceId: this.deviceId || '', method: 'fcm', endpoint: '', token: '' }); }
  /** 00G: перед переводом — кто из участников на старых версиях (ни одно устройство не читает общий ключ) и у кого часть устройств старые. */
  async gkReadiness(roomId) {
    const room = await this.getRoom(roomId);
    const users = [...new Set([room.owner, ...(room.admins || []), ...(room.members || [])])].filter(Boolean).slice(0, 2000);
    const out = { total: users.length, ready: 0, partial: 0, old: 0, unknown: 0, oldUsers: [] };
    let i = 0;
    const worker = async () => {
      while (i < users.length) {
        const u = users[i++];
        let devs = null; try { devs = await this.deviceList(u, { maxAgeMs: 60000 }); } catch { devs = null; }
        if (!Array.isArray(devs) || !devs.length) { out.unknown++; continue; }
        const n = devs.filter((d) => d && d.bundle && Array.isArray(d.bundle.caps) && d.bundle.caps.includes('gk1')).length;
        if (n === devs.length) out.ready++; else if (n) out.partial++; else { out.old++; if (out.oldUsers.length < 50) out.oldUsers.push(u); }
      }
    };
    await Promise.all(Array.from({ length: 8 }, worker));
    return out;
  }
  /** 00G: владелец переводит старую (попарную) группу на общий ключ. Старые сообщения остаются как были. */
  async convertToGk(roomId) {
    const r = await this._post('/_prizrak/client/v1/rooms/gk-convert', { roomId });
    this._gkRooms.add(roomId);
    if (r.already) { const h = await this.gkHeal(roomId).catch(() => null); return { epoch: r.epoch, already: true, ...(h || {}) }; }
    const rep = await this._gkIssueKey(roomId, r.epoch || 1);
    return { epoch: r.epoch || 1, granted: rep.granted, total: rep.total, failed: rep.failed };
  }
  // Выдать участнику ключи группы (по его запросу / после вступления). historyVisible — все эпохи, иначе только текущую.
  async grantKeysTo(roomId, userId, room = null) {
    room = room || await this.getRoom(roomId);
    if (!room || !(room.type === 'channel' || room.gk)) return 0;
    if (!isParticipantView(room, userId) || (room.banned || []).includes(userId)) return 0;
    await this.ensureChannelKeys(roomId);
    const L = (why) => { try { this._log && this._log(`[gk] ключ ${roomId} → ${userId}: ${why}`); } catch {} };
    let pub = null, ik = null;
    try {
      if (userId === this.userId) { pub = this.identity.pgp.publicKey; ik = bytesToHex(this.identity.identityKey.pub); }
      else { const b = await this.fetchBundle(userId); pub = b && b.pgpPublicKey; ik = b && b.identityKey; }
    } catch (e) { L('нет ключа собеседника — ' + ((e && e.message) || e)); }
    if (!ik && !pub) return 0;
    const cur = String(room.keyEpoch || 1); const grants = [];
    for (const [epoch, hex] of Object.entries(this.channelKeys[roomId] || {})) {
      if (room.gk && room.historyVisible === false && epoch !== cur) continue;
      try { grants.push({ userId, epoch: Number(epoch), wrapped: ik ? this._wrapKeyX1(ik, hexToBytes(hex)) : await this._wrapKey(pub, hexToBytes(hex)) }); } catch (e) { L('не зашифровать — ' + ((e && e.message) || e)); }
    }
    if (!grants.length) { L('у меня нет ключа ни одной эпохи'); return 0; }
    try { await this._post('/_prizrak/client/v1/rooms/channel/grant', { roomId, grants }); } catch (e) { L('сервер: ' + ((e && e.message) || e)); throw e; }
    L('выдан (эпохи ' + grants.map((g) => g.epoch).join(',') + ')');
    return grants.length;
  }
  async join(roomId) { return this._post('/_prizrak/client/v1/rooms/join', { roomId }); }
  async leave(roomId) { return this._post('/_prizrak/client/v1/rooms/leave', { roomId }); }
  async _roomRecipients(roomId) {
    const room = await this.getRoom(roomId);
    return [...new Set([...room.members, ...room.subscribers, ...room.admins])].filter((u) => u !== this.userId);
  }
  // 2.1.57: конверты группы на всех участников — ПАРАЛЛЕЛЬНО (по 6), реестр устройств участников берём из
  // кеша до минуты. Раньше на каждое сообщение шло по запросу /devices + проверке подписей на КАЖДОГО
  // участника строго по очереди: в группе на 30 человек отправка «думала» секунды.
  async _roomEnvelopes(roomId, recipients, inner) {
    if (!inner.msgId) inner.msgId = bytesToHex(randomBytes(8));
    if (!inner.sts && !inner.edit) inner.sts = this.nowMs(); // ставим ДО параллельной раздачи — одно значение на всех
    try { await this._ekEnsure(); } catch {}
    const out = new Array(recipients.length); let i = 0;
    const worker = async () => {
      while (i < recipients.length) {
        const k = i++; const peer = recipients[k];
        try { const { envs } = await this._envelopesFor(peer, inner, 'room-message', { devMaxAgeMs: 60000 }); for (const e of envs) e.roomId = roomId; out[k] = envs; } catch { out[k] = []; }
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, recipients.length) }, worker));
    return out.flat().filter(Boolean);
  }
  async sendToRoom(roomId, text, preview = null, opts = null) {
    const room = await this.getRoom(roomId);
    const _sec0 = this._secFor(roomId, opts);
    if (room.type === 'channel') return this.postChannel(roomId, text, preview, { ...(_sec0 ? { sec: _sec0 } : {}), reply: opts && opts.reply, fwd: opts && opts.fwd }); // канал: единый ключ + история
    const recipients = [...new Set([...room.members, ...room.subscribers, ...room.admins])].filter((u) => u !== this.userId);
    const msgId = bytesToHex(randomBytes(8));
    const inner = { t: 'text', body: text, msgId }; if (preview) inner.preview = preview;
    if (_sec0 && this._isGk(room)) inner.sec = _sec0; // 2.1.80: в подпапку
    const mn = mentionsRef(opts && opts.mentions); if (mn) inner.mn = mn;   // @упоминания — полные userId, внутри шифра
    { const fw = fwdRef(opts && opts.fwd); if (fw) inner.fw = fw; } // 2.1.179: «переслано от»
    if (this._isGk(room)) { if (opts && opts.silent) inner.silent = true; if (opts && opts.reply) { const rt0 = replyRef(opts.reply); if (rt0) inner.rt = rt0; } return this._sendRoomInner(room, inner); } // 00G
    // MD2: на каждого участника — fan-out по его устройствам (или один легаси-конверт).
    const envelopes = await this._roomEnvelopes(roomId, recipients, inner);
    await this._post('/_prizrak/client/v1/rooms/send', { roomId, envelopes });
    // Синхронизация групповых исходящих между СВОИМИ устройствами (как MD3 для личек):
    // rooms/send не доставляет отправителю, поэтому шлём копию self-broadcast'ом.
    try { await this._selfBroadcast({ t: 'sync-sent', roomId, inner }); } catch {}
    return { roomId, recipients: recipients.length, msgId };
  }
  // Групповое сообщение с ЗАДАННЫМ msgId (офлайн-очередь/повтор). _post бросает при
  // отсутствии сети → приложение оставит в очереди; на приёме дубли гасятся по msgId.
  async sendRoomWithId(roomId, msgId, text, preview = null, opts = null) {
    const room = await this.getRoom(roomId);
    const _sec1 = this._secFor(roomId, opts);
    if (room.type === 'channel') return this.postChannel(roomId, text, preview, { msgId, ...(_sec1 ? { sec: _sec1 } : {}), reply: opts && opts.reply, fwd: opts && opts.fwd });
    const recipients = [...new Set([...room.members, ...room.subscribers, ...room.admins])].filter((u) => u !== this.userId);
    const inner = { t: 'text', body: text, msgId }; if (preview) inner.preview = preview;
    if (_sec1 && this._isGk(room)) inner.sec = _sec1; // 2.1.80: в подпапку
    const mn = mentionsRef(opts && opts.mentions); if (mn) inner.mn = mn;
    { const fw = fwdRef(opts && opts.fwd); if (fw) inner.fw = fw; } // 2.1.179
    if (this._isGk(room)) { if (opts && opts.silent) inner.silent = true; if (opts && opts.reply) { const rt0 = replyRef(opts.reply); if (rt0) inner.rt = rt0; } return this._sendRoomInner(room, inner); } // 00G
    const envelopes = await this._roomEnvelopes(roomId, recipients, inner);
    await this._post('/_prizrak/client/v1/rooms/send', { roomId, envelopes });
    try { await this._selfBroadcast({ t: 'sync-sent', roomId, inner }); } catch {}
    return { roomId, recipients: recipients.length, msgId, delivered: true };
  }

  // ── Вложения и голосовые (E2E-блобы) ──────────────────────────────────────
  async uploadBlob(bytes, mime, group = null) {
    const { key, nonce, ciphertext } = encryptBlob(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
    const d = await this._post('/_prizrak/client/v1/media/upload', { ciphertext: bytesToHex(ciphertext), nonce: bytesToHex(nonce), mime, size: bytes.length, ...PrizrakClient._mediaTagBody(group) }, true, trafficCatOfMime(mime));
    return { mediaId: d.mediaId, key: bytesToHex(key), nonce: bytesToHex(nonce) };
  }
  async _postRaw(path, u8, cat = 'file') {
    const res = await this._fx(cat)(`${this.baseUrl}${path}`, { method: 'POST', headers: { 'content-type': 'application/octet-stream', authorization: `Bearer ${this.token}` }, body: u8 });
    if (!res.ok) { const d = await res.json().catch(() => ({})); const e = new Error(d.error || `${path}: ${res.status}`); e.status = res.status; throw e; }
    return res.json().catch(() => ({}));
  }
  /** Чанковая загрузка большого блоба с прогрессом и возможностью отмены.
   *  Волна 2 (26.09): файлы от V2_MIN — сегментное AEAD (blob v2, enc:2): плеер и просмотрщик читают диапазоны, не весь
   *  файл. Части идут параллельно по смещению (mode=at) с адаптивным числом соединений; старый сервер (<2.1.70) не знает
   *  mode=at — тогда по одной части подряд, как раньше. Ключ/nonce — те же поля, формат помечен enc. */
  static get V2_MIN() { return 1024 * 1024; }
  static get BLOB_SEG() { return BLOB_SEG; }
  // ── 2.1.82 (Fox 03.10): «во время звонка заливаешь фото — пинг шакалит, звук как зажёванная пластинка» ─────────────
  // Загрузка шла 6 соединениями сразу и забивала исходящий канал: пакеты звонка вставали в очередь за кусками фото
  // (на Wi-Fi так же — буфер роутера). Пока идёт звонок, хост ставит callShaping = { video, rtt(), base() }: вложения
  // грузятся ОДНИМ соединением кусками по 64 КБ с паузами — скорость подстраивается по задержке звонка
  // (выросла на 120+ мс от лучшей → ×0.6; спокойно → +16 КБ/с), без данных о задержке — постоянные 128 КБ/с (видео — 64).
  setCallShaping(o) { this.callShaping = o && o.active !== false ? { video: !!o.video, rtt: typeof o.rtt === 'function' ? o.rtt : null, base: typeof o.base === 'function' ? o.base : null } : null; }
  _shaping() { return this.callShaping || null; }
  static get SHAPE_PART() { return 64 * 1024; }
  /** Пауза после отправленного куска (len байт за dtMs), чтобы средняя скорость не превышала текущий темп звонка. */
  async _shapePause(len, dtMs) {
    const s = this._shaping(); if (!s) return;
    const st = this._shapeSt || (this._shapeSt = { rate: 0 });
    const start = s.video ? 64 * 1024 : 128 * 1024, cap = s.video ? 256 * 1024 : 512 * 1024, floor = 24 * 1024;
    if (!st.rate || st.s !== s) { st.rate = start; st.s = s; }
    let r = 0, b = 0; try { r = s.rtt ? Number(s.rtt()) || 0 : 0; b = s.base ? Number(s.base()) || 0 : 0; } catch {}
    if (r > 0 && b > 0) { if (r > b + 120) st.rate = Math.max(floor, st.rate * 0.6); else if (r < b + 50) st.rate = Math.min(cap, st.rate + 16 * 1024); }
    const want = (len / st.rate) * 1000 - dtMs;
    if (want > 0) await new Promise((res) => setTimeout(res, Math.min(4000, want)));
  }
  async uploadBlobChunked(bytes, mime, { onProgress, isCancelled, group = null, enc = null } = {}) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const useV2 = enc === 2 || (enc == null && u8.length >= PrizrakClient.V2_MIN);
    const { key, nonce, ciphertext } = useV2 ? await encryptBlobV2Async(u8) : encryptBlob(u8); // 2.1.82: шифрование не держит поток (звук звонка)
    const uploadId = bytesToHex(randomBytes(12));
    const total = ciphertext.length; const cat = trafficCatOfMime(mime);
    const parts = splitParts(total, this._shaping() ? PrizrakClient.SHAPE_PART : Math.max(256 * 1024, partSizeFor(total))); // 2.1.82: в звонке — по 64 КБ с первой части
    let sent = 0;
    try {
      if (this._chunkAtOk === false) { // старый сервер: подряд, дописыванием
        for (const p of parts) {
          if (isCancelled && isCancelled()) throw Object.assign(new Error('Загрузка отменена'), { cancelled: true });
          await this._postRaw(`/_prizrak/client/v1/media/chunk?uploadId=${uploadId}&off=${p.off}`, ciphertext.subarray(p.off, p.off + p.len), cat);
          sent += p.len; if (onProgress) onProgress(Math.min(99, Math.round((sent / total) * 100)));
        }
      } else {
        // первая часть — одна (по ней узнаём, умеет ли сервер mode=at), остальные — насосом
        const first = parts[0];
        try { await this._postRaw(`/_prizrak/client/v1/media/chunk?uploadId=${uploadId}&off=${first.off}&mode=at`, ciphertext.subarray(first.off, first.off + first.len), cat); this._chunkAtOk = true; }
        catch (e) { if (e && e.status === 404) { this._chunkAtOk = false; try { await this._post('/_prizrak/client/v1/media/abort', { uploadId }); } catch {} return this.uploadBlobChunked(bytes, mime, { onProgress, isCancelled, group, enc }); } throw e; }
        sent += first.len; if (onProgress) onProgress(Math.min(99, Math.round((sent / total) * 100)));
        if (this._shaping()) await this._shapePause(first.len, 0);
        // 2.1.82: идёт звонок — одним соединением, кусками по 64 КБ с паузами (звонок кончился — остаток обычным насосом)
        let rest = parts.slice(1);
        if (this._shaping() && rest.length) {
          const small = []; for (const p of rest) for (let o = 0; o < p.len; o += PrizrakClient.SHAPE_PART) small.push({ off: p.off + o, len: Math.min(PrizrakClient.SHAPE_PART, p.len - o) });
          let i = 0;
          for (; i < small.length && this._shaping(); i++) {
            if (isCancelled && isCancelled()) throw Object.assign(new Error('Загрузка отменена'), { cancelled: true });
            const p = small[i]; const t0 = Date.now(); let tries = 0;
            for (;;) {
              try { await this._postRaw(`/_prizrak/client/v1/media/chunk?uploadId=${uploadId}&off=${p.off}&mode=at`, ciphertext.subarray(p.off, p.off + p.len), cat); break; }
              catch (e) { if ((e && e.status && e.status >= 400 && e.status < 500) || ++tries > 3) throw e; await new Promise((res) => setTimeout(res, 500 * 2 ** (tries - 1))); }
            }
            sent += p.len; if (onProgress) onProgress(Math.min(99, Math.round((sent / total) * 100)));
            await this._shapePause(p.len, Date.now() - t0);
          }
          rest = small.slice(i);
        }
        if (rest.length) await runPump(rest, async (p) => {
          try { await this._postRaw(`/_prizrak/client/v1/media/chunk?uploadId=${uploadId}&off=${p.off}&mode=at`, ciphertext.subarray(p.off, p.off + p.len), cat); }
          catch (e) { if (e && e.status && e.status >= 400 && e.status < 500) e.fatal = true; throw e; }
        }, { maxConc: 6, isCancelled, onDone: (n, all, p) => { sent += p.len; if (onProgress) onProgress(Math.min(99, Math.round((sent / total) * 100))); } });
      }
      const d = await this._post('/_prizrak/client/v1/media/finish', { uploadId, nonce: bytesToHex(nonce), mime, size: total, ...PrizrakClient._mediaTagBody(group) });
      if (onProgress) onProgress(100);
      return { mediaId: d.mediaId, key: bytesToHex(key), nonce: bytesToHex(nonce), ...(useV2 ? { enc: 2 } : {}) };
    } catch (e) {
      if (e && e.cancelled) { /* отменено — как раньше */ } else if (!(e && e.cancelled)) { /* сетевая ошибка — abort ниже */ }
      try { await this._post('/_prizrak/client/v1/media/abort', { uploadId }); } catch {}
      throw e;
    }
  }
  /** Волна 2: метка группы для нативной загрузки в комнату ({roomId, dd}) или null для лички. */
  /** Метка блоба для сервера: группа {roomId, dd} или (2.1.154) личка {peer} — сервер чистит файл по сроку автоудаления пары. */
  static _mediaTagBody(group) { if (!group) return {}; if (group.roomId) return { roomId: group.roomId, dd: group.dd }; if (group.peer) return { peer: group.peer }; return {}; }
  /** 2.1.154: метка лички для загрузки (Избранное — без метки: оно не истекает). */
  _dmTag(peerId) { return peerId && peerId !== this.userId && !PrizrakClient.isRoomId(peerId) ? { peer: peerId } : null; }
  async mediaGroupFor(peerId) { if (!PrizrakClient.isRoomId(peerId)) return this._dmTag(peerId); const room = await this.getRoom(peerId); if (room.type === 'channel') throw new Error('Вложения в каналах — в следующем обновлении'); return { roomId: peerId, dd: room.mediaDriveDays || 7 }; }
  /** Волна 2: превью 320 px (JPEG, готовит хост) — отдельным маленьким блобом v1; ошибка превью не ломает отправку. */
  async _uploadThumbIfAny(opts, group) {
    const tb = opts && opts.thumbBytes; if (!(tb && tb.length && tb.length < 400 * 1024)) return null;
    try { const t = await this.uploadBlob(tb, 'image/jpeg', group); return { ...t, size: tb.length, w: opts.thumbW || 0, h: opts.thumbH || 0 }; } catch { return null; }
  }
  /** Отправить вложение (файл) или голосовое (voice:true) собеседнику. Большие — чанками с прогрессом. */
  static get GONE_CODES() { return ['no-such-user', 'user-deleted', 'user-memorial']; }
  static isRoomId(id) { return typeof id === 'string' && id[0] === '!' && id.includes(':'); }
  _attMeta(up, size, { filename, mime, voice = false, videoNote = false, dur, wave, albumId, albumCount, albumIdx, caption, thumb = null, tiny = null, w = 0, h = 0 } = {}) {
    // Для голосовых/видео-заметок передаём длительность (сек) и «волну» (амплитуды) —
    // они едут ВНУТРИ E2E-конверта, сервер их не видит.
    const meta = { t: 'att', mediaId: up.mediaId, key: up.key, nonce: up.nonce, filename, mime, size, voice };
    if (up.enc === 2) meta.enc = 2; // волна 2: сегментный блоб — читается диапазонами
    // Волна 2: лестница превью — крошечная миниатюра ПРЯМО в конверте (tiny: base64 JPEG ≤ ~1.5 КБ, рисуется размытой без сети),
    // превью 320 px отдельным маленьким блобом (thumb: {mediaId,key,nonce,size}), размеры кадра (w,h) для раскладки до загрузки.
    if (thumb && thumb.mediaId) meta.thumb = { mediaId: thumb.mediaId, key: thumb.key, nonce: thumb.nonce, size: thumb.size || 0, ...(thumb.w ? { w: thumb.w, h: thumb.h } : {}) };
    if (tiny && typeof tiny === 'string' && tiny.length <= 2400) meta.tiny = tiny;
    if (w > 0 && h > 0) { meta.w = Math.round(w); meta.h = Math.round(h); }
    if (!voice && !videoNote && typeof dur === 'number' && dur > 0) meta.dur = dur; // длительность обычного видео/аудио
    if (voice) { if (typeof dur === 'number') meta.dur = dur; if (Array.isArray(wave)) meta.wave = wave; }
    if (videoNote) { meta.videoNote = true; if (typeof dur === 'number') meta.dur = dur; }
    // Альбом (несколько картинок вместе) и подпись — как в Telegram. Едут внутри E2E-конверта.
    if (albumId) { meta.albumId = String(albumId); if (albumCount) meta.albumCount = Number(albumCount) || 0; if (albumIdx != null) meta.albumIdx = Number(albumIdx) || 0; }
    if (caption) meta.caption = String(caption).slice(0, 4096);
    return meta;
  }
  /** 2.1.57: вложение в ГРУППУ — как в личке: блоб один (на нашем сервере, с меткой группы — через N дней
   *  он уедет на Prizrak-Drive), ключ файла — внутри E2E-конверта каждому участнику. Участники с других
   *  серверов дотягивают блоб по origin (как пересланное вложение). */
  async sendRoomAttachment(roomId, bytes, opts = {}) {
    const room = await this.getRoom(roomId);
    if (room.type === 'channel') throw new Error('Вложения в каналах — в следующем обновлении');
    const size = bytes.length;
    const group = { roomId, dd: room.mediaDriveDays || 7 };
    const thumb = await this._uploadThumbIfAny(opts, group);
    const up = (size >= PrizrakClient.V2_MIN || (this._shaping() && size >= 96 * 1024)) // 2.1.82: в звонке — кусками с паузами, без hex/JSON всего файла
      ? await this.uploadBlobChunked(bytes, opts.mime, { onProgress: opts.onProgress, isCancelled: opts.isCancelled, group, ...(size < PrizrakClient.V2_MIN ? { enc: 2 } : {}) })
      : await this.uploadBlob(bytes, opts.mime, group);
    const inner = this._attMeta(up, size, { ...opts, thumb });
    if (opts.msgId) inner.msgId = String(opts.msgId).slice(0, 64); // 2.1.86 (Fox 04.10): id заранее и в группе — иначе эхо своего поста дублировало вложение (бесконечная загрузка, краш)
    inner.origin = this.userId.split(':')[1] || ''; // участники с других серверов берут файл у нас
    if (opts.reply) { const rt0 = replyRef(opts.reply); if (rt0) inner.rt = rt0; }
    { const _s = this._secFor(roomId, opts); if (_s && this._isGk(room)) inner.sec = _s; } // 2.1.80: в подпапку
    return this._sendRoomInner(room, inner, { ...up, meta: inner });
  }
  async _sendRoomInner(room, inner, extra = {}) {
    const roomId = room.id;
    const recipients = [...new Set([...room.members, ...room.subscribers, ...room.admins])].filter((u) => u !== this.userId);
    if (!inner.msgId) inner.msgId = bytesToHex(randomBytes(8));
    if (this._isGk(room)) { // 00G: группа на общем ключе — ОДИН шифртекст в журнал комнаты вместо конверта на каждого
      if (!inner.sts) inner.sts = this.nowMs ? this.nowMs() : Date.now();
      await this._postGk(room, inner);
      try { await this._selfBroadcast({ t: 'sync-sent', roomId, inner }); } catch {}
      return { ...extra, roomId, msgId: inner.msgId, recipients: recipients.length, delivered: true, queued: false, gk: true };
    }
    const envelopes = await this._roomEnvelopes(roomId, recipients, inner);
    await this._post('/_prizrak/client/v1/rooms/send', { roomId, envelopes });
    try { await this._selfBroadcast({ t: 'sync-sent', roomId, inner }); } catch {}
    return { ...extra, roomId, msgId: inner.msgId, recipients: recipients.length, delivered: true, queued: false };
  }
  async sendAttachment(peerId, bytes, opts0 = {}) {
    const { filename, mime, voice = false, videoNote = false, dur, wave, albumId, albumCount, albumIdx, caption, onProgress, isCancelled } = opts0;
    if (PrizrakClient.isRoomId(peerId)) return this.sendRoomAttachment(peerId, bytes, opts0);
    if (peerId !== this.userId) { const ps = await this.peerState(peerId).catch(() => null); if (ps && PrizrakClient.GONE_CODES.includes(ps.state)) throw PrizrakClient.goneError({ gone: ps.state, ...ps }); } // 2.1.66: не грузим файл «никому»
    if (peerId !== this.userId) await this.assertMediaAllowed(peerId, { mime, voice, videoNote }); // 2.1.65: ДО загрузки — не гоняем файл впустую
    const size = bytes instanceof Uint8Array ? bytes.length : bytes.length;
    const dmTag = this._dmTag(peerId); // 2.1.154: файл лички помечен собеседником — сервер удалит его по сроку автоудаления сам
    const thumb = await this._uploadThumbIfAny(opts0, dmTag);
    const up = (size >= PrizrakClient.V2_MIN || (this._shaping() && size >= 96 * 1024)) // 2.1.82: в звонке — кусками с паузами, без hex/JSON всего файла
      ? await this.uploadBlobChunked(bytes, mime, { onProgress, isCancelled, group: dmTag, ...(size < PrizrakClient.V2_MIN ? { enc: 2 } : {}) })
      : await this.uploadBlob(bytes, mime, dmTag);
    return this.sendUploadedAttachment(peerId, up, size, { ...opts0, thumb });
  }
  /** Волна 2: блоб уже загружен (нативным модулем телефона или заранее) — только E2E-сообщение с метаданными.
   *  up = {mediaId, key, nonce, enc?}; size — байт открытого текста; opts — как у sendAttachment (+ thumb: {mediaId,key,nonce,size,w,h}). */
  async sendUploadedAttachment(peerId, up, size, opts0 = {}) {
    const { filename, mime, voice = false, videoNote = false, dur, wave, albumId, albumCount, albumIdx, caption } = opts0;
    if (PrizrakClient.isRoomId(peerId)) { const room = await this.getRoom(peerId); const thumb = opts0.thumb || await this._uploadThumbIfAny(opts0, { roomId: peerId, dd: room.mediaDriveDays || 7 }); const inner = this._attMeta(up, size, { ...opts0, thumb }); inner.origin = this.userId.split(':')[1] || ''; if (opts0.msgId) inner.msgId = String(opts0.msgId).slice(0, 64); /* 2.1.179: id заранее — заглушка в ленте сразу с ним, эхо не дублирует */ if (opts0.reply) { const rt0 = replyRef(opts0.reply); if (rt0) inner.rt = rt0; } { const _s = this._secFor(peerId, opts0); if (_s && this._isGk(room)) inner.sec = _s; } return this._sendRoomInner(room, inner, { ...up, meta: inner }); }
    if (peerId !== this.userId) { const ps = await this.peerState(peerId).catch(() => null); if (ps && PrizrakClient.GONE_CODES.includes(ps.state)) throw PrizrakClient.goneError({ gone: ps.state, ...ps }); }
    if (peerId !== this.userId) await this.assertMediaAllowed(peerId, { mime, voice, videoNote });
    const thumb = opts0.thumb || await this._uploadThumbIfAny(opts0, this._dmTag(peerId));
    const meta = this._attMeta(up, size, { filename, mime, voice, videoNote, dur, wave, albumId, albumCount, albumIdx, caption, thumb, tiny: opts0.tiny, w: opts0.w, h: opts0.h });
    if (opts0.msgId) meta.msgId = String(opts0.msgId).slice(0, 64); // 2.1.179: id заранее (без дублей «заглушка + эхо»)
    if (peerId === this.userId) meta.favOwn = true; // Избранное: свежий блоб только для него (см. copyMedia) — копировать не нужно
    // Кросс-сервер: отправку НЕ блокируем переносом 80 МБ. Файл на сервер получателя
    // переносит сам получатель — его клиент по гейту ensureMedia дотянет блоб с нашего
    // сервера ОДИН раз и только тогда покажет сообщение и подтвердит доставку/прочтение.
    // (Так нет ни зависания у отправителя, ни гонки двух одновременных записей блоба.)
    const sent = await this._sendWrapped(peerId, meta);
    if (sent.gone) throw PrizrakClient.goneError(sent); // 2.1.66
    try { await this._selfSync(peerId, { ...meta, msgId: sent.msgId }); } catch {} // MD3: показать вложение на своих устройствах
    return { ...up, msgId: sent.msgId, meta, delivered: sent.delivered, queued: sent.queued, ...(sent.stale ? { stale: true } : {}), ...(sent.unreachable ? { unreachable: true } : {}) };
  }
  /**
   * Переслать УЖЕ полученное вложение другому пользователю — без повторной загрузки.
   * Метаданные (mediaId+key+nonce) едут внутри нового E2E-конверта; блоб остаётся на
   * сервере-владельце (origin), новый получатель дотянет его по mediaId+origin.
   */
  async forwardAttachment(peerId, att, opts = null) {
    const origin = att._origin || att.origin || (this.userId.split(':')[1] || '');
    const meta = { t: 'att', mediaId: att.mediaId, key: att.key, nonce: att.nonce, filename: att.filename, mime: att.mime, size: att.size, voice: !!att.voice, origin };
    { const fw = fwdRef(opts && opts.fwd); if (fw) meta.fw = fw; } // 2.1.179: «переслано от»
    if (att.caption) meta.caption = String(att.caption).slice(0, 4096);
    if (att.albumId) { meta.albumId = String(att.albumId).slice(0, 64); if (att.albumCount) meta.albumCount = att.albumCount; if (att.albumIdx != null) meta.albumIdx = att.albumIdx; } // 2.1.179: пачка фото альбома — альбомом и у получателя
    if (att.enc === 2) meta.enc = 2; if (att.thumb) meta.thumb = att.thumb; if (att.tiny) meta.tiny = att.tiny; if (att.w) { meta.w = att.w; meta.h = att.h; } if (typeof att.dur === 'number' && !att.voice) meta.dur = att.dur; // волна 2
    if (att.voice) { if (typeof att.dur === 'number') meta.dur = att.dur; if (Array.isArray(att.wave)) meta.wave = att.wave; }
    if (att.videoNote) { meta.videoNote = true; if (typeof att.dur === 'number') meta.dur = att.dur; }
    this.mediaKeep([att.mediaId, att.thumb && att.thumb.mediaId]).catch(() => {}); // 2.1.154: переслали (в личку, группу, Избранное) — сроком исходной лички блоб не чистить
    // 2.1.57: переслать в группу — раньше roomId принимался за собеседника и сообщение молча терялось.
    if (PrizrakClient.isRoomId(peerId)) { const room = await this.getRoom(peerId); if (room.type === 'channel') throw new Error('Вложения в каналах — в следующем обновлении'); { const _s = this._secFor(peerId, opts); if (_s && this._isGk(room)) meta.sec = _s; } return this._sendRoomInner(room, meta); } // 2.1.202: пересылка в подпапку
    if (peerId !== this.userId) await this.assertMediaAllowed(peerId, meta); // 2.1.65
    const sent = await this._sendWrapped(peerId, meta);
    if (sent.gone) throw PrizrakClient.goneError(sent); // 2.1.66
    try { await this._selfSync(peerId, { ...meta, msgId: sent.msgId }); } catch {}
    return { msgId: sent.msgId, delivered: sent.delivered, queued: sent.queued, ...(sent.stale ? { stale: true } : {}) };
  }
  /** 2.1.154: файл переслан/нужен вне исходной лички — сервер больше не чистит его сроком автоудаления той лички.
   *  Действует на блоб на НАШЕМ сервере (старый сервер без маршрута — молча ничего). */
  async mediaKeep(ids) { const list = [...new Set((ids || []).filter((x) => typeof x === 'string' && x))]; if (!list.length) return { ok: true, kept: 0 }; try { return await this._post('/_prizrak/client/v1/media/keep', { mediaIds: list }); } catch { return { ok: false }; } }
  /** ИЗБРАННОЕ: собственная копия блоба вложения на homeserver (новый mediaId, ключ тот же). Без неё сохранённое
      в Избранное вложение делит блоб с сообщением чата, и удаление чата (своё или собеседника) стирает его.
      Возвращает новое описание вложения (favOwn:true) либо null, если сервер не умеет/медиа нет. */
  async copyMedia(att) {
    if (!att || !att.mediaId || att.favOwn) return null;
    const origin = att._origin || att.origin || null;
    try {
      const r = await this._post('/_prizrak/client/v1/media/copy', { id: att.mediaId, origin: origin && origin !== (this.userId.split(':')[1] || '') ? origin : undefined });
      if (!r || !r.mediaId) return null;
      const a = { ...att, mediaId: r.mediaId, favOwn: true, favSrc: att.mediaId }; delete a._origin; delete a.origin; delete a.driveMiss; delete a.driveTries; // att.drive (копия на флоте) остаётся — она от mediaId не зависит
      return a;
    } catch (e) { const msg = String((e && e.message) || e); if (/Медиа не найдено/i.test(msg)) return { missing: true }; return null; } // null = сервер ещё не умеет (Неизвестный маршрут) / сеть
  }
  /** Есть ли блоб вложения на homeserver (GET media/has; на сервере до 2.1.38 → null = неизвестно). */
  async mediaExists(att) {
    if (!att || !att.mediaId) return false;
    try { const r = await this._get(`/_prizrak/client/v1/media/has?id=${encodeURIComponent(att.mediaId)}${this._mediaOriginQ(att)}`); if (r.unknown) return null; return typeof r.has === 'boolean' ? r.has : null; }
    catch { return null; } // старый сервер (нет маршрута) / сеть → неизвестно, НЕ «нет»
  }
  /** Доступно ли вложение хоть где-то: блоб на homeserver ИЛИ все чанки на флоте. {ok, server, drive} */
  async attachmentAvailable(att) {
    const server = await this.mediaExists(att);
    let drive = null;
    if (att && att.drive && Array.isArray(att.drive.chunks) && att.drive.chunks.length) {
      try { const v = await this.driveVerifyManifests([{ id: 'x', drive: att.drive }]); drive = v && !v.unavailable ? v.ok.includes('x') : null; } catch { drive = null; }
    } else drive = false;
    return { ok: server === true || drive === true || (server === null && drive === null), server, drive };
  }
  /** Скачать вложение потоково с прогрессом и отменой, вернуть расшифрованные байты. */
  _mediaOriginQ(att) { return att && att._origin ? `&origin=${encodeURIComponent(att._origin)}` : ''; }
  async fetchAttachmentProgress(att, { onProgress, isCancelled } = {}) {
    const tcat = trafficCatOfAtt(att);
    const res = await this._fx(tcat)(`${this.baseUrl}/_prizrak/client/v1/media/raw?id=${encodeURIComponent(att.mediaId)}${this._mediaOriginQ(att)}`, { headers: this._headers() });
    if (!res.ok || !res.body) return this.fetchAttachment(att); // фолбэк (старые блобы)
    const total = Number(res.headers.get('content-length')) || 0;
    // Волна 2: большой файл + сервер умеет Range → рвём поток и качаем частями в несколько соединений
    if (total > 4 * 1024 * 1024 && res.headers.get('accept-ranges') === 'bytes') {
      try { await res.body.cancel(); } catch {}
      const ct = await this._fetchCipherParallel(att, total, { onProgress, isCancelled });
      const out = await this._blobOpen(att, ct); if (onProgress) onProgress(100); return out;
    }
    const reader = res.body.getReader();
    const chunks = []; let received = 0;
    for (;;) {
      if (isCancelled && isCancelled()) { try { await reader.cancel(); } catch {} throw Object.assign(new Error('Скачивание отменено'), { cancelled: true }); }
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value); received += value.length;
      if (onProgress && total) onProgress(Math.min(99, Math.round((received / total) * 100)));
    }
    if (!total) this.traffic.add(tcat, received, 0); // без Content-Length обёртка fetch посчитать не могла — считаем прочитанное
    const ct = new Uint8Array(received); let off = 0; for (const c of chunks) { ct.set(c, off); off += c.length; }
    const out = await this._blobOpen(att, ct);
    if (onProgress) onProgress(100);
    return out;
  }
  // Расшифровка вложения: хост может подставить нативную (мобилка: ChaCha20-Poly1305 в своём потоке —
  // чистый JS в Hermes морозил интерфейс на секунды на каждой картинке). Сбой натива → JS как раньше.
  async _blobOpen(att, ct) {
    if (att && att.enc === 2) { // волна 2: сегментный блоб
      if (typeof this.blobDecryptV2 === 'function') { try { const r = await this.blobDecryptV2(hexToBytes(att.key), hexToBytes(att.nonce), ct, att.size); if (r && r.length) return r; } catch {} }
      return decryptBlobV2Async(hexToBytes(att.key), hexToBytes(att.nonce), ct, typeof att.size === 'number' ? att.size : null); // 2.1.82: не держит поток
    }
    if (typeof this.blobDecrypt === 'function') { try { const r = await this.blobDecrypt(hexToBytes(att.key), hexToBytes(att.nonce), ct); if (r && r.length) return r; } catch {} }
    return decryptBlob(hexToBytes(att.key), hexToBytes(att.nonce), ct);
  }
  /** Волна 2: открытый текст [start, end) вложения v2 — скачиваем только нужные сегменты (HTTP Range). Для v1 — весь файл. */
  async fetchRange(att, start, end, { cat = null } = {}) {
    const tcat = cat || trafficCatOfAtt(att);
    if (!(att && att.enc === 2 && typeof att.size === 'number')) { const all = await this.fetchAttachment(att); return all.subarray(Math.max(0, start), Math.min(all.length, end)); }
    const r = v2Range(att.size, start, end);
    const res = await this._fx(tcat)(this.mediaRawUrl(att), { headers: { ...this._headers(), range: `bytes=${r.ctStart}-${r.ctEnd - 1}` } });
    if (res.status === 200) { const all = await this._blobOpen(att, new Uint8Array(await res.arrayBuffer())); return all.subarray(Math.max(0, start), Math.min(all.length, end)); } // сервер без Range — весь файл
    if (res.status !== 206) { const d = await res.json().catch(() => ({})); const e = new Error(d.error || `range: ${res.status}`); e.status = res.status; throw e; }
    const ct = new Uint8Array(await res.arrayBuffer());
    const pt = decryptSegments(hexToBytes(att.key), hexToBytes(att.nonce), ct, r.i0, segCount(att.size));
    return pt.subarray(Math.max(0, start) - r.ptStart, Math.min(att.size, end) - r.ptStart);
  }
  /** Волна 2: параллельное скачивание шифртекста диапазонами (для больших файлов, когда сервер умеет Range). */
  async _fetchCipherParallel(att, total, { onProgress, isCancelled } = {}) {
    const tcat = trafficCatOfAtt(att); const url = this.mediaRawUrl(att);
    const out = new Uint8Array(total); let got = 0;
    await runPump(splitParts(total, partSizeFor(total)), async (p) => {
      const res = await this._fx(tcat)(url, { headers: { ...this._headers(), range: `bytes=${p.off}-${p.off + p.len - 1}` } });
      if (res.status !== 206) { const e = new Error(`range: ${res.status}`); e.fatal = res.status !== 0; throw e; }
      const b = new Uint8Array(await res.arrayBuffer()); if (b.length !== p.len) throw new Error('range: не тот размер');
      out.set(b, p.off);
    }, { maxConc: this._shaping() ? 1 : 6, isCancelled, onDone: (n, all, p) => { got += p.len; if (onProgress) onProgress(Math.min(99, Math.round((got / total) * 100))); } }); // 2.1.82: в звонке — одно соединение
    return out;
  }
  /** Адрес сырого шифртекста вложения (для нативной загрузки на мобилке). */
  mediaRawUrl(att) { return `${this.baseUrl}/_prizrak/client/v1/media/raw?id=${encodeURIComponent(att.mediaId)}${this._mediaOriginQ(att)}`; }
  /** Скачать и расшифровать вложение по метаданным из сообщения. */
  async fetchAttachment(att) {
    // Сначала пробуем сырой поток (большие файлы), потом старый hex-эндпоинт.
    try {
      const res = await this._fx(trafficCatOfAtt(att))(this.mediaRawUrl(att), { headers: this._headers() });
      if (res.ok) { const buf = new Uint8Array(await res.arrayBuffer()); return await this._blobOpen(att, buf); }
    } catch {}
    try {
      const m = await this._get(`/_prizrak/client/v1/media/get?id=${encodeURIComponent(att.mediaId)}${this._mediaOriginQ(att)}`, trafficCatOfAtt(att));
      return await this._blobOpen(att, hexToBytes(m.ciphertext));
    } catch (e) {
      // Ф1: media недоступен (новое устройство / GC на сервере-транзите) → читаем файл С ФЛОТА
      // Prizrak-Drive по манифесту, вшитому в сообщение Избранного.
      if (att && att.drive && Array.isArray(att.drive.chunks) && att.drive.chunks.length) {
        try { return await this.driveFetchFile(att.drive); } catch {}
      }
      throw e;
    }
  }

  // ── Кошелёк 👻 ──────────────────────────────────────────────────────────
  // Баланс/покупка/подарки — через ЦЕНТРАЛЬНЫЙ Банк Призраков, а не homeserver.
  // Homeserver'у нельзя доверять учёт покупной валюты (любой админ намайнил бы).
  // Ghost-key (Ed25519) детерминированно выводится из личности → одинаков на всех
  // устройствах (после восстановления личности), TOFU-привязка не ломается.
  _ghostKey() {
    if (this._gk) return this._gk;
    const seed = sha256(concatBytes(this.identity.identityKey.priv, new TextEncoder().encode('prizrak/ghost-key')));
    this._gk = { priv: seed, pub: ed25519.getPublicKey(seed) };
    return this._gk;
  }
  ghostPubHex() { return bytesToHex(this._ghostKey().pub); }

  // ── Ghost Drive (F2): E2E-бэкап/восстановление истории в сети хранителей ──────
  // Ключ бэкапа выводится из корня аккаунта (восстановим сид-фразой). Чанки шифруются
  // и льются НАПРЯМУЮ в drive-узлы (homeserver отдаёт их список), минуя сам homeserver.
  _driveKey() { return deriveBackupKey(this.identity.identityKey.priv); }
  /** Ф2.5 «личный диск»: Storage node ID собственного Prizrak-Drive владельца. Если задан —
      одна копия Избранного гарантированно кладётся на ЭТОТ узел (см. homeserver-прокси + coordinate). */
  setMyDriveNodeId(id) { this.myDriveNodeId = String(id || '').trim().toLowerCase(); return this.myDriveNodeId; }
  /** Ф2.5 самопроверка «личного диска»: узел резолвится? и ложится ли РЕАЛЬНО личная копия?
      Кладём крошечный пробный чанк со своим pin, читаем ответ узла (pinned/stored) и сразу освобождаем его.
      Отвечает на «пометил диск основным, а чанки не появляются». */
  async drivePinCheck() {
    const pin = this.myDriveNodeId || '';
    if (!pin) return { error: 'личный диск не задан' };
    let res = null; try { res = await this._get(`/_prizrak/client/v1/drive/pin-check?pin=${encodeURIComponent(pin)}`); } catch (e) { res = { error: (e && e.message) || String(e) }; }
    if (res && res.error) return { error: res.error, pin };
    if (res && !res.resolved) return { pin, resolved: false, held: res.held || null, reason: 'диск с таким ID сейчас не виден во флоте — проверьте, что приложение Prizrak-Drive запущено и делится местом (ID берётся из строки «ID этого диска»)' };
    const urls = await this.driveNodes(); if (!urls.length) return { pin, resolved: true, error: 'нет доступных drive-узлов' };
    let stat = null;
    const { putChunk } = nodeTransport(urls, this._fx('drive'), this.userId, pin, (j) => { stat = j; });
    let id = null; try { id = await putChunk(randomBytes(192)); } catch {}
    if (!id) return { pin, resolved: true, error: 'пробный чанк не залился' };
    try { await this.driveForgetQueued([id]); } catch {}
    return { pin, resolved: true, kind: res.kind, endpoint: res.endpoint, drives: res.drives, nodeChunks: res.chunks, held: res.held || null,
      pinned: !!(stat && stat.pinned), stored: (stat && stat.stored) || 0, placed: (stat && stat.placed) || 0, onMyDrive: !!(stat && Array.isArray(stat.workers) && stat.workers.includes(pin)) };
  }
  async driveNodes() {
    try { const c = await this._get('/_prizrak/client/v1/config'); return Array.isArray(c.driveNodes) ? c.driveNodes : []; } catch { return []; }
  }
  /** obj → указатель {id,nonce} (кладётся в Избранное). nodeUrls — опц. override списка узлов. */
  async driveBackup(obj, nodeUrls) {
    const urls = (nodeUrls && nodeUrls.length) ? nodeUrls : await this.driveNodes();
    if (!urls.length) throw new Error('нет доступных drive-узлов');
    return backupJSONToNodes(obj, this._driveKey(), urls, this._fx('drive'), this.userId, this.myDriveNodeId);
  }
  /** указатель {id,nonce} → obj. */
  async driveRestore(pointer, nodeUrls) {
    const urls = (nodeUrls && nodeUrls.length) ? nodeUrls : await this.driveNodes();
    if (!urls.length) throw new Error('нет доступных drive-узлов');
    return restoreJSONFromNodes(pointer, this._driveKey(), urls, this._fx('drive'));
  }
  /** Бэкап истории: obj → чанки в сеть → указатель сохраняется в слоте аккаунта на сервере
   *  (новое устройство по сид-фразе его заберёт). Возвращает указатель. */
  async driveBackupHistory(history) {
    const pointer = await this.driveBackup(history);
    await this._post('/_prizrak/client/v1/drive/manifest', { pointer });
    return pointer;
  }
  /** Бэкап ТОЛЬКО «Избранного» (сообщения + подпапки) в отдельный слот 'fav'. E2E, ключ из
      seed — восстановимо на новом устройстве. Владелец никогда не теряет Избранное. */
  // ИЗБРАННОЕ 2.0: указатель зеркалится соседним homeserver'ам (снимает единую точку отказа). Токен доступа к
  // зеркалу — capability из ключа Drive (есть только у владельца сида); сервер его лишь сравнивает.
  _mirrorToken() { try { return bytesToHex(sha256(concatBytes(this._driveKey(), new TextEncoder().encode('prizrak/mirror-token/v1')))); } catch { return null; } }
  static get MIRRORS() { return PrizrakClient._mirrors || ['https://prizrak.im', 'https://prizrak.paymoney.online']; } // публичные зеркала по умолчанию (+ свой homeserver)
  static setMirrors(list) { PrizrakClient._mirrors = Array.isArray(list) && list.length ? list.slice() : null; } // волна 3: из подписанного bootstrap-конфига
  async driveBackupFav(favObj) {
    const pointer = await this.driveBackup(favObj);
    await this._post('/_prizrak/client/v1/drive/manifest', { pointer, slot: 'fav', mirrorToken: this._mirrorToken() });
    return pointer;
  }
  // Указатель: сначала домашний сервер; если его нет (умер/база откатилась) — зеркала соседей по токену.
  async driveFavPointer() {
    let pointer = null;
    try { pointer = (await this._get('/_prizrak/client/v1/drive/manifest?slot=fav')).pointer; } catch {}
    if (pointer && pointer.id) return pointer;
    const token = this._mirrorToken(); if (!token) return null;
    const bases = [...new Set([this.baseUrl, ...PrizrakClient.MIRRORS, ...(this.mirrors || [])].map((u) => String(u || '').replace(/\/+$/, '')).filter(Boolean))];
    let best = null;
    for (const b of bases) {
      try { const r = await this._fx('drive')(`${b}/_prizrak/federation/v1/drive-manifest-mirror?user=${encodeURIComponent(this.userId)}&slot=fav&token=${token}`, { signal: timeoutSignal(8000) }); if (!r.ok) continue; const d = await r.json(); if (d && d.pointer && d.pointer.id && (!best || (d.at || 0) > (best.at || 0))) best = d; } catch {}
    }
    if (best) { try { await this._post('/_prizrak/client/v1/drive/manifest', { pointer: best.pointer, slot: 'fav', mirrorToken: token }); } catch {} } // вернуть домой
    return best ? best.pointer : null;
  }
  async driveRestoreFav() {
    const pointer = await this.driveFavPointer();
    if (!pointer || !pointer.id) return null;
    const obj = await this.driveRestore(pointer);
    if (obj && pointer.chunkIds) obj._chunkIds = pointer.chunkIds;
    return obj;
  }
  // ── ИЗБРАННОЕ 2.0: канонический формат бэкапа + слияние между устройствами (аудит 2026-09-10) ──
  // Слот 'fav' общий для всех устройств и платформ. Раньше — «последний писавший побеждает» (обрезки,
  // воскрешение удалённого, разные формы мобилы/десктопа). Теперь: канонический формат v2
  // {id, dir, text, att, ts, folderId, gift, preview, editedAt, from} + тумбстоны удалений (id → at,
  // 180 дней) + слияние: перед записью читаем текущий блоб и объединяем по id. Восстановление —
  // всегда слияние (не только при пустом локальном).
  static favNorm(m0) {
    if (!m0 || typeof m0 !== 'object') return null;
    const id = m0.id || m0.msgId; if (!id) return null;
    const att = m0.att || m0.attachment || null;
    const m = { id, dir: m0.dir || (m0.mine === false ? 'in' : 'out'), ts: m0.ts || m0.at || 0 };
    if (m0.text != null) m.text = m0.text;
    if (att) { const a = { ...att }; delete a.data; delete a.uri; delete a._b64; m.att = a; m.kind = 'att'; }
    if (m0.gift) { m.gift = m0.gift; m.kind = 'gift'; }
    if (m0.folderId) m.folderId = m0.folderId;
    if (m0.preview) m.preview = m0.preview;
    if (m0.editedAt) m.editedAt = m0.editedAt;
    if (m0.from) m.from = m0.from;
    if (m0.fwdFrom) m.fwdFrom = m0.fwdFrom;
    if (m0.kind && !m.kind) m.kind = m0.kind;
    if (m0.del) m.del = m0.del; // 2.1.259: метка удаления хранится в бэкапе — контент не теряется
    return m;
  }
  static get FAV_TOMB_MS() { return 180 * 86400e3; }
  // local/remote: { msgs:[], favFolders:[], deleted:{id:at}, deletedFolders:{id:at} } (любая форма сообщений).
  static favMerge(local, remote) {
    const now = Date.now(); const cut = now - PrizrakClient.FAV_TOMB_MS;
    const L = local || {}, R = remote || {};
    const deleted = {}; for (const src of [L.deleted, R.deleted]) for (const [id, at] of Object.entries(src || {})) if (id && Number(at) > cut) deleted[id] = Math.max(deleted[id] || 0, Number(at) || now);
    const deletedFolders = {}; for (const src of [L.deletedFolders, R.deletedFolders]) for (const [id, at] of Object.entries(src || {})) if (id && Number(at) > cut) deletedFolders[id] = Math.max(deletedFolders[id] || 0, Number(at) || now);
    const _undel = new Set([...(L.undelete || []), ...(R.undelete || [])].filter(Boolean).map(String)); for (const _id of _undel) delete deleted[_id]; // 2.1.259: явное восстановление — снять тумбстон
    const byId = new Map();
    const take = (m0) => { const m = PrizrakClient.favNorm(m0); if (!m) return; const t = deleted[m.id]; if (t && (m.ts || 0) > t) delete deleted[m.id]; const _del = (deleted[m.id] && (m.ts || 0) <= deleted[m.id]) ? deleted[m.id] : 0; if (_del) m.del = _del; else delete m.del; const cur = byId.get(m.id); if (!cur) { byId.set(m.id, m); return; }
      // конфликт: новее правка → она; иначе объединяем поля (drive-манифест не терять)
      const pick = (m.editedAt || 0) > (cur.editedAt || 0) ? { ...cur, ...m } : { ...m, ...cur };
      if (cur.att && m.att) { pick.att = { ...m.att, ...cur.att, ...(m.att.drive && !cur.att.drive ? { drive: m.att.drive } : {}) };
        if (m.att.favOwn && !cur.att.favOwn) { pick.att = { ...cur.att, ...m.att, ...(cur.att.drive && !m.att.drive ? { drive: cur.att.drive } : {}) }; delete pick.att._origin; delete pick.att.origin; } } // своя копия блоба (favOwn) важнее общей ссылки
      if (!pick.folderId && (m.folderId || cur.folderId)) pick.folderId = m.folderId || cur.folderId;
      if (_del) pick.del = _del; else delete pick.del; // 2.1.259: удалённое остаётся в бэкапе помеченным
      byId.set(m.id, pick); };
    for (const m of (R.msgs || [])) take(m);
    for (const m of (L.msgs || [])) take(m);
    const _undelF = (L.undeleteFolder != null ? String(L.undeleteFolder) : (R.undeleteFolder != null ? String(R.undeleteFolder) : '')); // 2.1.260: вернуть всю подпапку — снять её тумбстоны и в бэкапе
    if (_undelF) { for (const m of byId.values()) { if (String(m.folderId || '') === _undelF) { delete deleted[m.id]; delete m.del; } } }
    const msgs = [...byId.values()].sort((a, b) => (a.ts || 0) - (b.ts || 0));
    const fm = new Map(); for (const src of [R.favFolders, L.favFolders]) for (const f of (src || [])) { if (!f || !f.id || deletedFolders[f.id]) continue; const cur = fm.get(f.id); if (!cur || (f.updatedAt || 0) >= (cur.updatedAt || 0)) fm.set(f.id, { ...(cur || {}), ...f }); }
    const favFolders = [...fm.values()];
    const sig = (o) => JSON.stringify([(o.msgs || []).map((m) => [m.id, m.editedAt || 0, m.folderId || '', !!(m.att && m.att.drive), (m.att && m.att.mediaId) || '']), (o.favFolders || []).map((f) => [f.id, f.name, f.parentId || '']), Object.keys(o.deleted || {}).sort(), Object.keys(o.deletedFolders || {}).sort()]);
    const merged = { v: 2, msgs, favFolders, deleted, deletedFolders, at: now };
    const remoteNorm = { msgs: (R.msgs || []).map(PrizrakClient.favNorm).filter(Boolean), favFolders: R.favFolders || [], deleted: R.deleted || {}, deletedFolders: R.deletedFolders || {} };
    const localNorm = { msgs: (L.msgs || []).map(PrizrakClient.favNorm).filter(Boolean), favFolders: L.favFolders || [], deleted: L.deleted || {}, deletedFolders: L.deletedFolders || {} };
    return { ...merged, remoteChanged: !remote || sig(merged) !== sig(remoteNorm), localChanged: sig(merged) !== sig(localNorm) };
  }
  // Полный цикл: прочитать блоб с Drive → слить с локальным → если что-то новое, записать обратно и
  // освободить чанки прежнего блоба. Возвращает слитое состояние (хост применяет его локально).
  // opts.force — записать даже если удалённое не изменилось (напр. блоб битый/пропал).
  async favSync(local, { force = false } = {}) {
    if (this._favSyncing) return { skipped: true }; this._favSyncing = true;
    try {
      let remote = null; try { remote = await this.driveRestoreFav(); } catch {}
      const m = PrizrakClient.favMerge(local, remote);
      let pointer = null;
      if (m.remoteChanged || force) {
        const prev = (remote && remote._chunkIds) || this.favChunks || [];
        pointer = await this.driveBackupFav({ v: 2, msgs: m.msgs, favFolders: m.favFolders, deleted: m.deleted, deletedFolders: m.deletedFolders, at: m.at });
        if (pointer && pointer.id) { this.favChunks = pointer.chunkIds || []; const gone = prev.filter((id) => !this.favChunks.includes(id)); if (gone.length) this.driveForgetQueued(gone).catch(() => {}); this._track({ p: Promise.resolve() }); this.commit({ force: true }).catch(() => {}); }
      }
      return { msgs: m.msgs, favFolders: m.favFolders, deleted: m.deleted, deletedFolders: m.deletedFolders, localChanged: m.localChanged, remoteChanged: m.remoteChanged, pointer, hadRemote: !!remote };
    } finally { this._favSyncing = false; }
  }
  // ── Уборка места на Prizrak-Drive (Ф2.7 «сверка», возвращена в 2.1.73 на честном keep-наборе) ──
  // Раньше сверку сносило то, что одно устройство знало лишь СВОЮ часть Избранного и говорило узлам
  // «оставь только это» → чанки, залитые другим устройством, стирались (инцидент 2.1.87). Теперь
  // Избранное сливается между устройствами, поэтому полный набор строится честно:
  //   файлы слитого Избранного + чанки текущего бэкап-блоба Избранного + чанки блоба истории.
  // Если блоб Избранного не прочитан и не записан — НЕ убираем (набор был бы неполным).
  /** Полный набор чанков, которые обязаны жить на флоте (и на личном диске): файлы слитого Избранного +
      бэкап-блоб Избранного + блоб истории. Один источник правды для уборки и для «личного диска». */
  async driveKeepSet(favSyncResult) {
    const s = favSyncResult;
    const keep = new Set();
    for (const m of (s.msgs || [])) { const ch = m && m.att && m.att.drive && Array.isArray(m.att.drive.chunks) ? m.att.drive.chunks : null; if (ch) for (const c of ch) if (c && c.id) keep.add(c.id); }
    for (const id of ((s.pointer && s.pointer.chunkIds) || this.favChunks || [])) keep.add(id);
    let hist = null; try { hist = (await this._get('/_prizrak/client/v1/drive/manifest')).pointer; } catch {}
    if (hist && Array.isArray(hist.chunkIds)) for (const id of hist.chunkIds) keep.add(id);
    else if (hist && hist.id) return { error: 'у бэкапа истории нет списка чанков (старый формат)' };
    return { keep: [...keep] };
  }
  /** Ф2.5 v2: опубликовать на homeserver список чанков для СВОЕГО диска — диск заберёт их сам (pull),
      независимо от того, к какому узлу он подключён. Без личного диска — no-op. */
  async publishDrivePinList(local) {
    const driveId = this.myDriveNodeId || ''; if (!/^[0-9a-f]{64}$/.test(driveId)) return { skipped: true };
    const s = await this.favSync(local || {});
    if (!s || s.skipped) return { skipped: true };
    const k = await this.driveKeepSet(s);
    if (k.error) return { error: k.error };
    try { const r = await this._post('/_prizrak/client/v1/drive/pin-list', { driveId, chunkIds: k.keep }); return { ok: true, chunks: (r && r.chunks) || k.keep.length, msgs: s.msgs, localChanged: s.localChanged }; }
    catch (e) { return { error: (e && e.message) || String(e) }; }
  }
  async driveCleanup(local, { dryRun = false } = {}) {
    const before = await this.driveQuota();
    await this.flushDriveForget().catch(() => {});
    const s = await this.favSync(local || {});
    if (s && s.skipped) return { error: 'синхронизация Избранного уже идёт' };
    if (!s || (!s.hadRemote && !s.pointer)) return { error: 'не удалось прочитать бэкап Избранного — уборка отменена' };
    const k = await this.driveKeepSet(s);
    if (k.error) return { error: k.error + ' — уборка отменена, иначе он был бы стёрт' };
    const keepIds = k.keep;
    if (/^[0-9a-f]{64}$/.test(this.myDriveNodeId || '')) { try { await this._post('/_prizrak/client/v1/drive/pin-list', { driveId: this.myDriveNodeId, chunkIds: keepIds }); } catch {} }
    if (!keepIds.length) return { error: 'нечего сохранять — набор пуст, уборка отменена (защита от стирания всего)' };
    if (dryRun) return { dryRun: true, keep: keepIds.length, files: (s.msgs || []).filter((m) => m && m.att && m.att.drive).length, usedBytes: before && before.usedBytes };
    const r = await this.driveReconcileFav(keepIds);
    if (!r || r.error) return { error: (r && r.error) || 'узлы не ответили', keep: keepIds.length };
    if (!r.nodes) return { error: 'ни один узел флота не ответил — уборка не выполнена', keep: keepIds.length };
    const after = await this.driveQuota();
    return { ok: true, keep: keepIds.length, deleted: r.deleted || 0, freed: r.freed || 0, nodes: r.nodes || 0,
      beforeBytes: before && before.usedBytes, afterBytes: after && after.usedBytes, msgs: s.msgs, favFolders: s.favFolders, deleted_: s.deleted, localChanged: s.localChanged };
  }
  // Есть ли чанки во флоте (GET /drive/have/<id>, узлы по очереди) → { missing:[...] }. Дёшево: без тел.
  async driveHave(chunkIds, nodeUrls) {
    const ids = [...new Set((chunkIds || []).filter((x) => /^[0-9a-f]{64}$/.test(String(x))))];
    if (!ids.length) return { missing: [], checked: 0 };
    const urls = ((nodeUrls && nodeUrls.length) ? nodeUrls : await this.driveNodes()).map((u) => String(u).replace(/\/+$/, ''));
    if (!urls.length) return { missing: [], checked: 0, unavailable: true };
    const missing = []; let checked = 0;
    for (const id of ids) {
      let has = null;
      for (const b of urls) { try { const r = await this._fx('drive')(b + '/drive/have/' + id, { signal: timeoutSignal(6000) }); if (!r.ok) continue; const j = await r.json(); has = !!(j && j.has); if (has) break; } catch {} }
      if (has === null) continue; // ни один узел не ответил — не выносим вердикт
      checked++; if (!has) missing.push(id);
    }
    return { missing, checked, unavailable: checked === 0 };
  }
  // Аддитивная проверка Избранного: манифест файла с пропавшими чанками → сообщаем хосту (он снимет att.drive,
  // и фоновый офлоад перезальёт файл с оригинала на homeserver). НИКОГДА ничего не удаляем.
  async driveVerifyManifests(items, { max = 40 } = {}) {
    const out = { ok: [], broken: [], checked: 0, unavailable: false };
    for (const it of (items || []).slice(0, max)) {
      const ids = it && it.drive && Array.isArray(it.drive.chunks) ? it.drive.chunks.map((c) => c && c.id).filter(Boolean) : [];
      if (!ids.length) continue;
      const r = await this.driveHave(ids);
      if (r.unavailable) { out.unavailable = true; break; }
      out.checked++; if (r.missing.length) out.broken.push({ id: it.id, missing: r.missing.length, of: ids.length }); else out.ok.push(it.id);
    }
    return out;
  }
  /** Ф1: байты ФАЙЛА → на флот Prizrak-Drive (rf=3 раскладывает координатор), возвращает
      файл-манифест {v,total,chunks:[{id,nonce,len}]}. Кладётся в сообщение Избранного. E2E. */
  async driveOffloadFile(bytes, nodeUrls) {
    const urls = (nodeUrls && nodeUrls.length) ? nodeUrls : await this.driveNodes();
    if (!urls.length) throw new Error('нет доступных drive-узлов');
    const { putChunk } = nodeTransport(urls, this._fx('drive'), this.userId, this.myDriveNodeId);
    return backupBytes(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), this._driveKey(), putChunk, { createdAt: Date.now() });
  }
  /** Ф2.8: СТРИМИНГОВЫЙ офлоад — принимает async-итератор окон (Uint8Array, каждое = один чанк),
      шифрует и льёт по одному, НЕ держа файл целиком в памяти. Для больших файлов (десктоп: чтение
      с диска окнами). Возвращает тот же файл-манифест {v,total,chunks:[{id,nonce,len}]}. */
  async driveOffloadChunks(windows, nodeUrls) {
    const urls = (nodeUrls && nodeUrls.length) ? nodeUrls : await this.driveNodes();
    if (!urls.length) throw new Error('нет доступных drive-узлов');
    const { putChunk } = nodeTransport(urls, this._fx('drive'), this.userId, this.myDriveNodeId);
    const key = this._driveKey();
    const chunks = []; let total = 0;
    for await (const part of windows) {
      const u8 = part instanceof Uint8Array ? part : new Uint8Array(part);
      const { nonce, ciphertext } = encryptBlob(u8, key);
      const id = await putChunk(ciphertext);
      if (!id) throw new Error('putChunk failed');
      chunks.push({ id, nonce: bytesToHex(nonce), len: u8.length });
      total += u8.length;
    }
    return { v: 1, createdAt: Date.now(), total, chunks };
  }
  /** Файл-манифест → исходные байты (сборка с флота по чанкам). Читается на любом устройстве. */
  /** Ф2.2: занятое место на флоте + квота/цена (только чтение). {usedBytes,quotaBytes,overBytes,pricePerGbMonth,graceDays}. */
  // «Статус Prizrak-Drive» (2.1.114): сводка здоровья сети как у Ceph. Ноды опрашивает домашний сервер
  // (GET drive/health, адреса уже замаскированы), здесь — сведение и пометка «моих» драйвов: тех, где мой
  // Prizrak-ID указан для наград (хэш совпал), или личного диска из настроек. mine=false → пункт меню не показываем.
  async driveHealth() {
    let r = null; try { r = await this._get('/_prizrak/client/v1/drive/health'); } catch (e) { return { error: (e && e.message) || String(e) }; }
    const sum = summarizeDriveHealth((r && r.nodes) || [], { mine: { ohs: [ownerHash(this.userId)], driveIds: /^[0-9a-f]{64}$/.test(this.myDriveNodeId || '') ? [this.myDriveNodeId] : [] } });
    return sum;
  }
  async driveQuota() { try { return await this._get('/_prizrak/client/v1/drive/quota'); } catch { return null; } }
  // Ф2.3: аренда доп-места. Варианты и текущий план читаются из Банка; покупка подписывается.
  async drivePlans() { try { const r = await this._bankFetch(('/api/drive/plans')); return await r.json(); } catch { return null; } }
  async drivePlan() { try { const r = await this._bankFetch(('/api/drive/plan?userId=' + encodeURIComponent(this.userId))); return await r.json(); } catch { return null; } }
  // ── 2.1.191: выходной узел VPN на этом устройстве («обратный выход», Fox 04.10) ────────────────────────
  /** Пульс выхода Банку (подписанный запрос — оператор = этот аккаунт). Банк отвечает билетом прицепки, реле, потолками, запретом. */
  async vpnExitAnnounce(body) {
    try { await this._ensureBankRegistered(); return await this._bankSigned('/api/vpn/exit/announce', body); }
    catch (e) { const m = String(e && e.message || e); return { ok: false, error: m, disabled: /выключены администратором|disabled/i.test(m) }; }
  }
  /** Учёт трафика пользователей, прошедшего через мой выход. items: [{userId, bytes}]. */
  async vpnExitUsage(exitId, items) { return this._bankSigned('/api/vpn/exit/usage', { exitId, items }); }
  /** Замер канала через Банк: ↓ скачать mb МБ, ↑ отправить 4 МБ. Мбит/с. */
  async vpnExitSpeedTest(mb = 8) {
    const t0 = Date.now();
    const r = await this._bankFetch('/api/vpn/speedtest?mb=' + mb, { signal: timeoutSignal(60000) });
    if (!r.ok) throw new Error('speedtest ' + r.status);
    const buf = new Uint8Array(await r.arrayBuffer());
    const down = Math.round((buf.length * 8) / 1e6 / (Math.max(1, Date.now() - t0) / 1000) * 100) / 100;
    const up8 = buf.subarray(0, Math.min(buf.length, 4 * 1024 * 1024)); const t1 = Date.now();
    const r2 = await this._bankFetch('/api/vpn/speedtest', { method: 'POST', body: up8, headers: { 'content-type': 'application/octet-stream' }, signal: timeoutSignal(60000) });
    if (!r2.ok) throw new Error('speedtest up ' + r2.status);
    const up = Math.round((up8.length * 8) / 1e6 / (Math.max(1, Date.now() - t1) / 1000) * 100) / 100;
    return { down, up };
  }
  async driveBuyPlan(extraGb, months) { await this._ensureBankRegistered(); return this._bankSigned('/api/drive/plan/buy', { extraGb: Number(extraGb) || 0, months: Number(months) || 0 }); }
  // Ф2.7: освобождение места. driveForget — удалить конкретные чанки файла (при удалении из
  // Избранного). driveReconcileFav — прислать узлам ПОЛНЫЙ набор ещё нужных чанков; всё лишнее за
  // владельцем (удалённые ранее файлы, бесхозняк, старые бэкап-блобы) освобождается и стирается.
  async driveForget(chunkIds) {
    const ids = (Array.isArray(chunkIds) ? chunkIds : [chunkIds]).filter((x) => /^[0-9a-f]{64}$/.test(String(x)));
    if (!ids.length) return { ok: true, deleted: 0, freed: 0 };
    try { return await this._post('/_prizrak/client/v1/drive/delete', { ids }); } catch (e) { return { error: (e && e.message) || String(e) }; }
  }
  /** Освободить чанки НАДЁЖНО: не вышло (нет сети, узлы молчат) — кладём в очередь и повторяем позже.
      Без этого каждое неудачное удаление оставляло мусор на флоте навсегда (никто не возвращался). */
  async driveForgetQueued(chunkIds) {
    const ids = [...new Set((Array.isArray(chunkIds) ? chunkIds : [chunkIds]).filter((x) => /^[0-9a-f]{64}$/.test(String(x))))];
    if (!ids.length) return { ok: true, deleted: 0 };
    const r = await this.driveForget(ids);
    if (!r || r.error || !r.nodes) { this._forgetEnqueue(ids); return r || { error: 'нет ответа узлов' }; }
    return r;
  }
  _forgetEnqueue(ids) {
    const q = new Set([...(this.forgetQ || []), ...ids]);
    this.forgetQ = [...q].slice(-20000);
    try { this.commit({ force: true }).catch(() => {}); } catch {}
  }
  /** Повтор отложенных освобождений (хост зовёт периодически и при выходе в сеть). */
  async flushDriveForget({ max = 2000 } = {}) {
    const q = this.forgetQ || []; if (!q.length) return { pending: 0 };
    const batch = q.slice(0, max);
    const r = await this.driveForget(batch);
    if (!r || r.error || !r.nodes) return { pending: q.length, error: (r && r.error) || 'нет ответа узлов' };
    this.forgetQ = q.slice(batch.length);
    try { this.commit({ force: true }).catch(() => {}); } catch {}
    return { pending: this.forgetQ.length, freed: r.freed || 0, deleted: r.deleted || 0 };
  }
  async driveReconcileFav(keepIds) {
    const keep = [...new Set((keepIds || []).filter((x) => /^[0-9a-f]{64}$/.test(String(x))))];
    try { return await this._post('/_prizrak/client/v1/drive/reconcile', { keep }); } catch (e) { return { error: (e && e.message) || String(e) }; }
  }
  // «Удалить чат навсегда»: стереть переписку с пиром на своём сервере (полученные — по from,
  // свои копии — по msgId, которые знает клиент). Локально чат тоже убираем в UI.
  async deleteConversation(peerId, msgIds, everyone = false) {
    try { return await this._post('/_prizrak/client/v1/conversation/delete', { peer: peerId || null, msgIds: Array.isArray(msgIds) ? msgIds : [], everyone: !!everyone }); }
    catch (e) { return { error: (e && e.message) || String(e) }; }
  }
  // ── PURGE 2.0: «удалить чат» = стереть ВСЁ и ВЕЗДЕ ─────────────────────────────────────────────
  // Хост даёт всё, что знает о треде локально (msgIds обеих сторон, mediaId вложений, drive-чанки).
  // Сервер: моя история/очереди/медиа, метка purge, durable conv-purge на все мои устройства и на
  // собеседника (его сервер+устройства). Здесь же: локальное состояние ядра и фоновая дочистка
  // старых selfsync-строк (до 2.1.94 — без sp/msgId, сервер их не сопоставит) и медиа.
  async wipeConversation(peerId, { msgIds = [], mediaIds = [], driveChunks = [] } = {}) {
    if (!peerId || peerId === this.userId) return { error: 'нет пира' };
    const ids = [...new Set((msgIds || []).filter((x) => typeof x === 'string' && x))].slice(0, 20000);
    const media = [...new Set((mediaIds || []).filter((x) => typeof x === 'string' && x))].slice(0, 5000);
    this._purgeLocalState(peerId);
    let r;
    try { r = await this._post('/_prizrak/client/v1/conversation/delete', { peer: peerId, msgIds: ids, mediaIds: media, everyone: true, v: 2 }); }
    catch (e) { r = { error: (e && e.message) || String(e) }; }
    const seq = (r && r.seq) || 0, at = (r && r.at) || Date.now();
    this._setPurgeMark(peerId, seq, at);
    if (driveChunks && driveChunks.length) { try { await this.driveForget(driveChunks.slice(0, 5000)); } catch {} }
    this.scanPurgeLeftovers(peerId).catch(() => {});
    return r || { ok: true };
  }
  // Пришёл conv-purge (от собеседника или self с другого моего устройства): метка + состояние ядра +
  // дочистка своих старых копий и медиа. Локальный тред/трекеры/кэш чистит хост (он их держит).
  // known — что хост знал о треде: { mediaIds, driveChunks } (свои вложения собеседник у себя знает лучше).
  async applyPurge(ev, known = null) {
    const peer = ev && ev.peer; if (!peer) return;
    this._purgeLocalState(peer);
    this._setPurgeMark(peer, ev.seq || 0, ev.at || Date.now());
    const media = [...new Set([...(known && known.mediaIds || [])].filter((x) => typeof x === 'string' && x))].slice(0, 5000);
    if (known && known.driveChunks && known.driveChunks.length) { try { await this.driveForget(known.driveChunks.slice(0, 5000)); } catch {} }
    if (media.length) { try { await this._post('/_prizrak/client/v1/conversation/delete', { peer, msgIds: [], mediaIds: media, more: true }); } catch {} }
    this.scanPurgeLeftovers(peer).catch(() => {});
  }
  _setPurgeMark(peer, seq, at) {
    const cur = this.purged[peer] || { seq: 0, at: 0 };
    this.purged[peer] = { seq: Math.max(cur.seq || 0, seq || 0), at: Math.max(cur.at || 0, at || 0) };
    this._track({ p: Promise.resolve() }); this.commit({ force: true }).catch(() => {});
  }
  // Событие относится к стёртой переписке (старее метки)? Только личка (roomId нет).
  isPurgedEvent(d) {
    if (!d || d.roomId || !this.purged) return false;
    const peer = d.kind === 'sync-sent' || d.kind === 'draft' || d.kind === 'sync-read' || d.kind === 'sync-edit' ? d.peer : d.from;
    if (!peer || peer === this.userId) return false;
    const m = this.purged[peer]; if (!m) return false;
    const seq = d.seq || 0, at = d.sts || d.at || 0;
    if (seq && m.seq && seq <= m.seq) return true;
    if (!seq && at && m.at && at <= m.at) return true;
    return false;
  }
  // Метки сервера (новое устройство / проспавшее очередь): объединяем со своими.
  // Если у сервера метка новее нашей (устройство проспало очередь conv-purge) — отдаём хосту синтетический
  // conv-purge(self), чтобы он стёр локальную копию чата: сервер-то уже пуст, а экран — нет.
  async loadPurges() {
    try {
      const d = await this._get('/_prizrak/client/v1/purges'); const fresh = [];
      for (const m of (d && d.purges) || []) if (m && m.peer) {
        const cur = this.purged[m.peer] || { seq: 0, at: 0 };
        if ((m.at || 0) > (cur.at || 0) || (m.seq || 0) > (cur.seq || 0)) fresh.push(m);
        this.purged[m.peer] = { seq: Math.max(cur.seq, m.seq || 0), at: Math.max(cur.at, m.at || 0) };
      }
      for (const m of fresh) { try { this._purgeLocalState(m.peer); this._emit({ kind: 'conv-purge', peer: m.peer, msgIds: [], mediaIds: [], at: m.at || 0, seq: m.seq || 0, self: true, fromMark: true }); } catch {} }
      return true;
    } catch { return false; }
  }
  _purgeLocalState(peer) {
    try { if (this._undec) for (const [k, v] of this._undec) if (v && v.env && !v.env.roomId && (v.env.from === peer || v.env.sp === peer)) this._undec.delete(k); } catch {}
    try { if (this.ek && this.ek.pending) this.ek.pending = this.ek.pending.filter((p) => !(p && p.env && !p.env.roomId && (p.env.from === peer || p.env.to === peer))); } catch {}
    try { if (this._lost) this._lost.delete(peer); } catch {}
    try { if (this._wantAt) delete this._wantAt[peer]; } catch {}
  }
  // Фоновая дочистка: листаем СВОЮ историю на сервере (сырые конверты), открываем selfsync-строки
  // (симметричный ключ аккаунта — дёшево, без ратчета) и собираем seq тех, что относятся к пиру
  // (старые копии без sp/msgId), плюс mediaId/drive-чанки из них → сервер стирает по seq и медиа.
  // Идёт порциями с паузами, один проход на пира за раз; прерывается молча при ошибке сети.
  async scanPurgeLeftovers(peer, { pageLimit = 200, maxPages = 5000, olderThan = 0 } = {}) {
    if (!peer || this._purgeScan.has(peer)) return { skipped: true };
    this._purgeScan.add(peer);
    let before = 0, pages = 0, seqs = [], media = [], chunks = [], removed = 0;
    const flush = async () => {
      if (!seqs.length && !media.length) return;
      try { const r = await this._post('/_prizrak/client/v1/conversation/delete', { peer, msgIds: [], seqs: seqs.splice(0), mediaIds: media.splice(0), more: true }); removed += (r && r.removed) || 0; } catch {}
      if (chunks.length) { try { await this.driveForget(chunks.splice(0)); } catch {} }
    };
    try {
      const key = this._selfKey();
      while (pages++ < maxPages) {
        let rows; try { rows = await this._historyRawBefore(before, pageLimit); } catch { break; }
        if (!rows || !rows.length) break;
        let minSeq = Infinity;
        for (const row of rows) {
          const seq = row.seq || 0; if (seq && seq < minSeq) minSeq = seq;
          const env = row.envelope; if (!env || env.roomId) continue;
          if (olderThan && (row.at || 0) >= olderThan) continue; // автоудаление: только истёкшие по сроку
          if (env.from === peer && env.to === this.userId) { seqs.push(seq); continue; } // вдруг осталось (сервер бьёт по from, но на всякий случай)
          if (!(env.selfsync && env.from === this.userId && key)) continue;
          if (env.sp && env.sp !== peer) continue; // подсказка есть и это другой пир — не открываем
          let obj; try { obj = openJSON(key, env.selfsync); } catch { continue; }
          if (!obj || obj.roomId) continue;
          const p = obj.to || obj.peer; if (p !== peer) continue;
          seqs.push(seq);
          const inner = obj.inner; if (inner && inner.t === 'att') { if (inner.mediaId) media.push(inner.mediaId); if (inner.drive && Array.isArray(inner.drive.chunks)) for (const c of inner.drive.chunks) if (c && c.id) chunks.push(c.id); }
        }
        if (seqs.length >= 500 || media.length >= 500) await flush();
        if (minSeq === Infinity || minSeq <= 1) break;
        before = minSeq;
        await new Promise((r) => setTimeout(r, 60));
      }
      await flush();
    } finally { this._purgeScan.delete(peer); }
    return { removed, pages };
  }
  async _historyRawBefore(beforeSeq, limit = 200) {
    const dev = this.deviceId ? `&device=${encodeURIComponent(this.deviceId)}` : '';
    const bef = beforeSeq > 0 ? Math.max(1, Math.floor(beforeSeq)) : 999999999; // 0 → с самого свежего
    const { messages } = await this._get(`/_prizrak/client/v1/history?before=${bef}&limit=${limit}${dev}`);
    return (messages || []).map((m) => ({ seq: m.seq, at: m.at, envelope: m.envelope }));
  }
  async deliveryGaps(peer, msgIds) {
    const ids = (Array.isArray(msgIds) ? msgIds : [msgIds]).filter(Boolean);
    if (!peer || !ids.length) return { devices: [], gaps: {} };
    try { return await this._get(`/_prizrak/client/v1/delivery-gaps?to=${encodeURIComponent(peer)}&msgIds=${encodeURIComponent(ids.join(','))}`); }
    catch { return { devices: [], gaps: {} }; }
  }
  async driveFetchFile(manifest, nodeUrls) {
    const urls = (nodeUrls && nodeUrls.length) ? nodeUrls : await this.driveNodes();
    if (!urls.length) throw new Error('нет доступных drive-узлов');
    const { getChunk } = nodeTransport(urls, this._fx('drive'));
    return restoreBytes(manifest, this._driveKey(), getChunk);
  }
  // 2.1.195 (Fox 29.09: «удалил чат со снайпером (стирание 3 дня), начали с нуля, он нажал ⟲ — и всё загрузилось с
  // 19 сентября»): резервная копия на Prizrak-Drive — снимок истории устройства, и при восстановлении из неё не
  // учитывались ни метка «чат стёрт везде» (PURGE 2.0), ни срок автоудаления лички. Теперь каждое сообщение из копии
  // проходит этот фильтр (хост добавляет свои тумбстоны удалённых и отметки очистки). ts — время сервера/отправки, мс.
  isRestorable(threadId, ts, seq = 0, isRoom = false) {
    if (!threadId || isRoom || threadId === this.userId) return true;
    const mark = this.purged && this.purged[threadId];
    if (mark) { if (Number(seq) > 0 && Number(mark.seq) > 0) { if (Number(seq) <= Number(mark.seq)) return false; } else if ((Number(ts) || 0) <= (Number(mark.at) || 0)) return false; }
    const r = this.dmRetention && this.dmRetention[threadId]; const ttl = r && r.ttl ? retentionMs(r.ttl) : 0;
    if (ttl > 0 && ts && Date.now() - Number(ts) >= ttl) return false;
    return true;
  }
  /** Восстановление истории: берём указатель из слота аккаунта → тянем и расшифровываем. null — нет бэкапа. */
  async driveRestoreHistory() {
    let pointer = null;
    try { pointer = (await this._get('/_prizrak/client/v1/drive/manifest')).pointer; } catch {}
    if (!pointer || !pointer.id) return null;
    return this.driveRestore(pointer);
  }

  _bankUrl(p) { return this.bankBase.replace(/\/$/, '') + p; }
  // 26.09.2026: несколько адресов Банка. Из РФ prizrak.paymoney.online (OVH) заблокирован — первым идёт прокси
  // bank.ru.prizrak.im (на ru.prizrak.im), остальные — наоборот. Порядок задаёт хост (setBankBases по стране).
  // Не ответил адрес (сеть/таймаут/5xx прокси) — сразу следующий; сработавший становится основным до конца сеанса.
  // Подписи запросов к Банку от адреса не зависят — прокси ничего подменить не может.
  setBankBases(list) {
    const l = [...new Set((Array.isArray(list) ? list : []).filter((x) => typeof x === 'string' && /^https?:\/\//.test(x)).map((x) => x.replace(/\/+$/, '')))];
    if (!l.length) return;
    this.bankBases = l; this.bankBase = l[0];
  }
  async _bankFetch(path, opts) {
    const bases = [this.bankBase, ...((this.bankBases || []).filter((b) => b !== this.bankBase))];
    let lastErr = null;
    const hasSig = !!(opts && opts.signal);
    for (let i = 0; i < bases.length; i++) {
      const base = bases[i]; const last = i === bases.length - 1;
      // Жёсткий таймаут на КАЖДУЮ базу (в т.ч. последнюю): на RN fetch к заблокированному адресу
      // (prizrak.paymoney.online из РФ) может залипнуть на TCP-connect, а AbortSignal такой сокет
      // не всегда рвёт — тогда до рабочего прокси bank.ru.prizrak.im (он последний) очередь не
      // доходила и экран висел на «Загрузка…» вечно. Promise.race гарантирует переход к следующей
      // базе, даже если сам fetch не завершается. Явный signal (speedtest) не трогаем.
      const ms = hasSig ? 0 : (last ? (this._bankLastMs || 20000) : (this._bankTryMs || 12000));
      try {
        const fp = this._fx('app')(base.replace(/\/$/, '') + path, { ...(opts || {}), ...(ms ? { signal: timeoutSignal(ms) } : {}) });
        const r = ms
          ? await Promise.race([fp, new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('Банк не ответил вовремя (' + base + ')'), { code: 'timeout' })), ms + 1500))])
          : await fp;
        if (!last && (r.status === 502 || r.status === 503 || r.status === 504 || r.status === 521 || r.status === 522 || r.status === 523)) { lastErr = new Error('Банк недоступен (' + r.status + ')'); continue; } // прокси не достучался — пробуем напрямую
        if (base !== this.bankBase) this.bankBase = base;
        this._noteBankClock(r); // 2.1.145: часы Банка — чтобы подписи не «просрочивались» из-за кривых часов устройства
        return r;
      } catch (e) { lastErr = e; }
    }
    throw lastErr || new Error('Банк недоступен');
  }
  /** Зарегистрировать (TOFU) свой ghost-key в каталоге Банка — нужно до покупок/переводов.
   * Возвращает true, если пользователь зарегистрирован (создан сейчас или уже есть). */
  async bankRegister() {
    try {
      // К9: сначала заверяем ключ кошелька у своего сервера — Банк сверится с ним при привязке userId.
      try { if (this.token) await this._post('/_prizrak/client/v1/ghost-key', { ghostPub: this.ghostPubHex() }); } catch {}
      const body = JSON.stringify({ userId: this.userId, ghostPubKey: this.ghostPubHex(), displayName: this.name, listed: true });
      // Подписываем всегда: новую запись Банк создаёт без проверки подписи (TOFU), а существующую
      // обновляет (имя/домен) только по подписи текущим ключом — так повторная регистрация даёт 200,
      // а не 401, и в админке Банка у пользователя актуальное имя.
      let sig = ''; try { sig = this._bankSign(body); } catch {}
      const r = await this._bankFetch(('/api/directory/register'), {
        method: 'POST', headers: { 'content-type': 'application/json', ...(sig ? { 'x-sig': sig } : {}) }, body,
      });
      // 200 — создан/обновлён; 401 — запись уже есть (под другим ключом) — пользователь в каталоге, тоже ок.
      this._bankReg = r.ok || r.status === 401;
      // 401: userId в каталоге Банка привязан к ДРУГОМУ ключу (занят раньше вас) — сообщаем приложению.
      if (r.status === 401 || r.status === 409) { this._bankConflict = true; try { this._onEvent && this._onEvent({ kind: 'bank-conflict', userId: this.userId, at: Date.now() }); } catch {} }
      return this._bankReg;
    } catch { return false; /* Банк недоступен — не критично для сообщений */ }
  }
  async _ensureBankRegistered() { if (!this._bankReg) await this.bankRegister(); }
  /** Плановая «перекличка» в Банке Призраков (см. bankCheckDue): регистрирует пользователя, если ещё
   * не зарегистрирован (попытка раз в сутки до первого успеха), а после успеха — лишь редкое подтверждение.
   * `rec` — сохранённая приложением запись {userId, registeredAt, lastTry}; возвращает новую запись
   * (её нужно сохранить) и флаг ran (ходили ли в Банк в этот раз). */
  async bankCheckIn(rec, now = Date.now()) {
    if (!bankCheckDue(rec, this.userId, now)) { if (rec && rec.registeredAt) this._bankReg = true; return { rec, ran: false, ok: !!(rec && rec.registeredAt) }; } // уже отмечены — покупки тоже не будут перерегистрировать
    const ok = await this.bankRegister();
    return { rec: bankCheckMark(rec, this.userId, ok, now), ran: true, ok };
  }
  async bankBalance() {
    try { const r = await this._bankFetch((`/api/ghosts/balance?userId=${encodeURIComponent(this.userId)}`)); const d = await r.json(); return Number(d.balance) || 0; }
    catch { return 0; }
  }
  // 00w (30.09): журнал операций — только подписанным запросом (раньше Банк отдавал журнал любого userId без подписи).
  // before=id — следующая страница (старее этого id). Старый Банк (без POST) — прежний GET.
  async bankHistory({ before = 0, limit = 100 } = {}) {
    try {
      await this._ensureBankRegistered();
      const d = await this._bankSigned('/api/ghosts/history', { limit, ...(before ? { before } : {}) });
      return { balance: Number(d.balance) || 0, ops: Array.isArray(d.ops) ? d.ops : [], more: !!d.more };
    } catch (e) {
      if (!/404|405|not found/i.test(String(e && e.message))) return { balance: 0, ops: [], error: String(e && e.message || e) };
      try { const r = await this._bankFetch((`/api/ghosts/history?userId=${encodeURIComponent(this.userId)}&limit=200`)); const d = await r.json(); return { balance: Number(d.balance) || 0, ops: Array.isArray(d.ops) ? d.ops : [] }; }
      catch { return { balance: 0, ops: [] }; }
    }
  }
  _bankSign(body) { return bytesToHex(ed25519.sign(new TextEncoder().encode(body), this._ghostKey().priv)); }
  // 2.1.145 (Fox: «оплата невозможна. Подпись просрочена»). Банк принимает подпись только при |ts − его часы| ≤ 300 с,
  // а часы у людей на устройствах бывают сбиты на часы. Запоминаем расхождение по заголовку Date любого ответа Банка
  // и подписываем операции ПО ЧАСАМ БАНКА; если всё же «просрочена» — берём время из этого ответа и повторяем один раз.
  _noteBankClock(r) {
    try { const t = Date.parse(r && r.headers && typeof r.headers.get === 'function' ? r.headers.get('date') : ''); if (Number.isFinite(t)) this._bankSkewMs = t - Date.now(); } catch {}
  }
  _bankNow() { return Math.floor((Date.now() + (Number.isFinite(this._bankSkewMs) ? this._bankSkewMs : 0)) / 1000); }
  async _bankSigned(path, obj, _retried = false) {
    const body = JSON.stringify({ ...obj, userId: this.userId, ts: this._bankNow(), nonce: bytesToHex(randomBytes(8)) });
    const r = await this._bankFetch((path), { method: 'POST', headers: { 'content-type': 'application/json', 'x-sig': this._bankSign(body) }, body });
    const d = await r.json().catch(() => ({}));
    if (d && Number.isFinite(Number(d.serverTime)) && Number(d.serverTime) > 1e9) this._bankSkewMs = Number(d.serverTime) * 1000 - Date.now(); // Банк ≥ 27.09.2026 отдаёт свои часы прямо в ответе
    if (!r.ok) {
      if (r.status === 401 && /просрочена|expired/i.test(String(d.error || ''))) {
        if (!_retried && Number.isFinite(this._bankSkewMs)) return this._bankSigned(path, obj, true); // часы поправили по этому ответу — ещё раз
        throw new Error('Подпись просрочена: часы устройства расходятся с Банком — включите автоматическую дату и время и повторите');
      }
      throw new Error(d.error || `${path}: ${r.status}`);
    }
    return d;
  }

  async wallet() { try { const r = await this._bankFetch('/api/ghosts/balance?userId=' + encodeURIComponent(this.userId)); const d = await r.json(); return { balance: Number(d.balance) || 0, tx: [], gateways: (d && d.gateways) || null }; } catch { return { balance: 0, tx: [] }; } }
  /** Покупка: Банк создаёт платёж и возвращает payment_url (открыть в браузере).
   *  method: 'rub' — рублями через биллинг (ru.webcluster.org → Freekassa: СБП, карты РФ); 'card' / 'crypto' — PayMoney (как раньше). */
  async buyGhosts(amount, method = 'card', extra = {}) { await this._ensureBankRegistered(); return this._bankSigned('/api/ghosts/buy', { ghosts: Math.floor(Number(amount)), method: String(method || 'card'), ...(extra && typeof extra === 'object' ? extra : {}) }); }
  /** Добор ссылки на оплату PlantaPay и статуса: клиент опрашивает, пока не придёт qrLink/итог (вебхук может опоздать). */
  async ghostsPayUrl(ref) { await this._ensureBankRegistered(); return this._bankSigned('/api/ghosts/payurl', { ref: String(ref || '') }); }
  async cryptoStatus(ref) { await this._ensureBankRegistered(); return this._bankSigned('/api/ghosts/crypto-status', { ref: String(ref || '') }); } // 2026-11 (Fox): опрос статуса крипто-платежа (Solana/USDT TRC20)
  // 2026-11 (Fox): КАСТОДИАЛЬНЫЕ XMR-кошельки пользователей (через банк → пуловый кошелёк ноды).
  async xmrWalletCreate(label) { await this._ensureBankRegistered(); return this._bankSigned('/api/xmr/wallet/create', { label: String(label || '') }); }
  async xmrWalletList() { await this._ensureBankRegistered(); return this._bankSigned('/api/xmr/wallet/list', {}); }
  async xmrWalletRename(walletId, label) { await this._ensureBankRegistered(); return this._bankSigned('/api/xmr/wallet/rename', { walletId: String(walletId || ''), label: String(label || '') }); }
  async xmrWalletAddress(walletId) { await this._ensureBankRegistered(); return this._bankSigned('/api/xmr/wallet/address', { walletId: String(walletId || '') }); }
  async xmrWalletHistory(walletId) { await this._ensureBankRegistered(); return this._bankSigned('/api/xmr/wallet/history', { walletId: String(walletId || '') }); }
  async xmrSendInternal({ fromWalletId, toUser, toWalletId, amount }) { await this._ensureBankRegistered(); return this._bankSigned('/api/xmr/send/internal', { fromWalletId: String(fromWalletId || ''), toUser: String(toUser || ''), toWalletId: String(toWalletId || ''), amount: Math.floor(Number(amount)) }); }
  async xmrSendExternal({ fromWalletId, address, amount }) { await this._ensureBankRegistered(); return this._bankSigned('/api/xmr/send/external', { fromWalletId: String(fromWalletId || ''), address: String(address || ''), amount: Math.floor(Number(amount)) }); }
  async xmrResolve(username) { await this._ensureBankRegistered(); return this._bankSigned('/api/xmr/resolve', { username: String(username || '') }); }
  // 2026-12 (Fox): PZC-кошельки (PrizrakCoin). kind: 'custodial' | 'self' (self — адрес устройства).
  async pzcWalletCreate({ kind = 'custodial', label = '', address = '' } = {}) { await this._ensureBankRegistered(); return this._bankSigned('/api/pzc/wallet/create', { kind: String(kind || 'custodial'), label: String(label || ''), address: String(address || '') }); }
  async pzcWalletList() { await this._ensureBankRegistered(); return this._bankSigned('/api/pzc/wallet/list', {}); }
  async pzcWalletRename(walletId, label) { await this._ensureBankRegistered(); return this._bankSigned('/api/pzc/wallet/rename', { walletId: String(walletId || ''), label: String(label || '') }); }
  async pzcWalletDelete(walletId) { await this._ensureBankRegistered(); return this._bankSigned('/api/pzc/wallet/delete', { walletId: String(walletId || '') }); }
  async pzcWalletAddress(walletId) { await this._ensureBankRegistered(); return this._bankSigned('/api/pzc/wallet/address', { walletId: String(walletId || '') }); }
  async pzcWalletHistory(walletId) { await this._ensureBankRegistered(); return this._bankSigned('/api/pzc/wallet/history', { walletId: String(walletId || '') }); }
  async pzcSendInternal({ fromWalletId, toUser, toWalletId, amount }) { await this._ensureBankRegistered(); return this._bankSigned('/api/pzc/send/internal', { fromWalletId: String(fromWalletId || ''), toUser: String(toUser || ''), toWalletId: String(toWalletId || ''), amount: Math.floor(Number(amount)) }); }
  async pzcSendExternal({ fromWalletId, address, amount }) { await this._ensureBankRegistered(); return this._bankSigned('/api/pzc/send/external', { fromWalletId: String(fromWalletId || ''), address: String(address || ''), amount: Math.floor(Number(amount)) }); }
  async pzcNftMy() { await this._ensureBankRegistered(); return this._bankSigned('/api/pzc/nft/my', {}); }
  async pzcNftMint({ name, desc, image } = {}) { await this._ensureBankRegistered(); return this._bankSigned('/api/pzc/nft/mint', { name: String(name || ''), desc: String(desc || ''), image: String(image || '') }); }
  async pzcNftGift({ assetId, toUser } = {}) { await this._ensureBankRegistered(); return this._bankSigned('/api/pzc/nft/gift', { asset_id: String(assetId || ''), toUser: String(toUser || '') }); }
  async pzcResolve(username) { await this._ensureBankRegistered(); return this._bankSigned('/api/pzc/resolve', { username: String(username || '') }); }
  /** Подарить/перевести призраков (подписанный перевод в Банке). */
  async sendGhosts(to, amount) { await this._ensureBankRegistered(); const d = await this._bankSigned('/api/ghosts/transfer', { to, amount: Math.floor(Number(amount)) }); return { ok: true, balance: d.balance }; }

  // ── Подарки 🎁 (магазин как в Telegram, оплата 👻) ────────────────────────
  /** Каталог магазина подарков: [{id,emoji,name,price,left}] + процент возврата. */
  async giftCatalog() { const r = await this._bankFetch(('/api/gifts/catalog')); const d = await r.json(); return d; }
  /** 🛡 Список стран выхода VPN с рейтингом (для экрана «Замаскироваться»). */
  // Передаём userId: в бесплатном режиме Банк отдаёт неоплатившему только страны с
  // выходами «бесплатно». У каждой страны есть флаг free (есть ли там бесплатный выход).
  async vpnCountries() { try { const r = await this._bankFetch(('/api/vpn/countries?userId=' + encodeURIComponent(this.userId || '') + this._hwParam())); const d = await r.json(); return d.countries || []; } catch { return []; } }
  // ── 🎁 Бесплатный период на устройство (HWID) ────────────────────────────
  // Хост (Electron main / Android-натив) собирает отпечаток железа и отдаёт сюда УЖЕ
  // в виде хешей ({v, platform, vm, ids:[{kind, hash}]}, см. hwid.js). Сырых
  // серийников тут нет и в Банк они не уходят.
  setHwid(h) { this.hwid = validHwid(h) ? h : null; return !!this.hwid; }
  _hwParam() { const hs = hwidHashes(this.hwid); return hs.length ? '&hw=' + hs.join(',') : ''; }
  /** Взять бесплатный период на это устройство. Бросает с текстом Банка («Вы уже пользовались…»). */
  async vpnTrialClaim() {
    if (!this.hwid) throw new Error('не удалось определить устройство');
    await this._ensureBankRegistered();
    return this._bankSigned('/api/vpn/trial', { hwid: this.hwid });
  }
  /** Оценить узел VPN (1..5). */
  /** 05.10: оценить выход 1..5 — тот, через который ходил за последние сутки (в стране country, если задана). Подписанный запрос. */
  async vpnRate(stars, country = '') { await this._ensureBankRegistered(); return this._bankSigned('/api/vpn/rate', { stars: Number(stars) | 0, ...(country ? { country: String(country).toUpperCase() } : {}) }); }
  /** 🛡 Оплатить подписку VPN (списывает 👻 по тарифу). Возвращает {paidUntil}. */
  async vpnSubscribe(months = 1, reqId = null) { await this._ensureBankRegistered(); return this._bankSigned('/api/vpn/subscribe', { months: Number(months) || 1, ...(reqId ? { reqId: String(reqId) } : {}) }); } // 00p: reqId — одна попытка покупки, повтор не списывает дважды
  /** Статус подписки: {paidUntil}. Единственное, что клиент о себе хранит. */
  async vpnSub() { try { const r = await this._bankFetch(('/api/vpn/sub?userId=' + encodeURIComponent(this.userId))); const d = await r.json(); return d.paidUntil || 0; } catch { return 0; } }
  /** Доступ к VPN целиком: {paidUntil, paid, free, access}. free=true — админ Банка включил
   *  «VPN бесплатно всем»: без подписки можно выходить через выходы с пометкой «бесплатно»
   *  (клиент показывает «VPN предоставлен бесплатно»). access — можно ли вообще включать. */
  async vpnAccess() {
    try {
      const r = await this._bankFetch(('/api/vpn/sub?userId=' + encodeURIComponent(this.userId) + this._hwParam()));
      const d = await r.json();
      const paidUntil = d.paidUntil || 0, paid = typeof d.paid === 'boolean' ? d.paid : paidUntil > Math.floor(Date.now() / 1000);
      const free = !!d.free;
      const t = d.trial && typeof d.trial === 'object' ? d.trial : {};
      const trial = { on: !!t.on, active: !!t.active, until: t.until | 0, used: !!t.used, canClaim: !!t.canClaim && !!this.hwid, months: t.months | 0, days: t.days | 0, freeOnly: t.freeOnly !== false };
      // Лимит скорости по тарифу (Мбит/с, null = без лимита) — задаёт админ Банка, режет выходной узел.
      const speed = d.speed && typeof d.speed === 'object' && (Number(d.speed.down) > 0 || Number(d.speed.up) > 0) ? { down: Number(d.speed.down) || 0, up: Number(d.speed.up) || 0 } : null;
      // 🏠 «Домашний IP» (доплата к подписке; Банк, «Призрак-партнёр»): on — тариф включён администратором.
      const rs = d.res && typeof d.res === 'object' ? d.res : {};
      const res = { on: !!rs.on, price: rs.price | 0, until: rs.until | 0, active: !!rs.active, mode: !!rs.mode, reserve: !!rs.reserve };
      return { paidUntil, paid, free, access: typeof d.access === 'boolean' ? d.access : (paid || free), trial, speed, res };
    } catch { return { paidUntil: 0, paid: false, free: false, access: false, trial: PrizrakClient.NO_TRIAL, speed: null, res: { on: false, price: 0, until: 0, active: false, mode: false, reserve: false } }; }
  }
  static NO_TRIAL = { on: false, active: false, until: 0, used: false, canClaim: false, months: 0, days: 0, freeOnly: true };
  /** Тарифы VPN: {month, year, year3} в 👻 (задаются в админке Банка). */
  /** Тарифы. discount — скидка ЭТОГО пользователя по активированному промокоду (%), promoDiscount — какая скидка полагается по промокоду вообще. */
  async vpnPricing() { try { const r = await this._bankFetch(('/api/vpn/pricing?userId=' + encodeURIComponent(this.userId || ''))); const d = await r.json(); return { month: d.month | 0, year: d.year | 0, year3: d.year3 | 0, free: !!d.free, discount: d.discount | 0, promoDiscount: d.promoDiscount | 0 }; } catch { return { month: 0, year: 0, year3: 0, free: false, discount: 0, promoDiscount: 0 }; } }
  // ── 🎟 Промокоды VPN (27.09.2026, Fox) ──
  /** Сводка: {code, referrals, earned, discountPct, refPct, bound:{code,boundAt}|null, canActivate, events:[{id,ghosts,at}]}. */
  async vpnPromo() { const r = await this._bankFetch(('/api/vpn/promo?userId=' + encodeURIComponent(this.userId || ''))); const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.error || ('promo: ' + r.status)); return d; }
  /** Выдать себе постоянный промокод (идемпотентно). → {code, created} */
  async vpnPromoCreate() { await this._ensureBankRegistered(); return this._bankSigned('/api/vpn/promo/create', {}); }
  /** Активировать чужой промокод (один раз, навсегда, до первой покупки). → {code, discountPct} или ошибка с текстом. */
  async vpnPromoActivate(code) { await this._ensureBankRegistered(); return this._bankSigned('/api/vpn/promo/activate', { code: String(code || '').trim().toUpperCase() }); }
  /** Подтвердить показанные начисления за рефералов. */
  async vpnPromoAck(ids) { await this._ensureBankRegistered(); return this._bankSigned('/api/vpn/promo/ack', { ids: (ids || []).map(Number).filter((n) => n > 0) }); }
  /** Ордер на подключение к стране (проверяет оплату, выбирает узлы). Возвращает {order, paidUntil}. */
  /** opts.fallback — «запасная страна»: в выбранной стране живого выхода нет → Банк даст ближайший в другой (ответ: fallbackFrom). */
  async vpnConnect(country, opts = {}) { await this._ensureBankRegistered(); return this._bankSigned('/api/vpn/connect', { country: String(country || '').toUpperCase(), ...(this.hwid ? { hwid: this.hwid } : {}), ...(opts && opts.fallback ? { fallback: true } : {}), ...(opts && opts.relayCountry ? { relayCountry: String(opts.relayCountry).toUpperCase() } : {}), ...(opts && opts.lang ? { lang: String(opts.lang).slice(0, 2) } : {}) }); } // 2.1.25: ручной выбор страны релея + подсказка по языку
  async vpnRelayCountries() { try { const r = await this._bankFetch('/api/vpn/relay-countries'); const d = await r.json(); return (d && d.ok && Array.isArray(d.countries)) ? d.countries : []; } catch { return []; } } // 2.1.25
  // Доступ к Банку для НАТИВНОГО always-on VPN: адрес Банка, наш userId и ГОСТ-сид
  // (тот же ключ, которым подписываем запросы к Банку) — чтобы нативный сервис сам
  // добывал/продлевал ордер без JS. Возвращаем сид в hex.
  async vpnCreds() { return { bankUrl: this.bankBase, userId: this.userId, ghostSeed: bytesToHex(this._ghostKey().priv) }; }
  /** Купить и отправить подарок: списывает 👻 в Банке + шлёт E2E-сообщение-подарок в чат. */
  async sendGift(to, { giftId, msg = '', anon = false } = {}) {
    await this._ensureBankRegistered();
    const d = await this._bankSigned('/api/gifts/send', { to, giftId: Number(giftId), msg: String(msg || '').slice(0, 200), anon: !!anon });
    const g = d.gift || {};
    const meta = { t: 'gift', emoji: g.emoji, name: g.name, price: g.price, msg: String(msg || '').slice(0, 200), anon: !!anon,
      ...(g.nameEn ? { nameEn: String(g.nameEn).slice(0, 64) } : {}), ...(giftAnimOk(g.anim) ? { anim: { h: g.anim.h, t: g.anim.t } } : {}) }; // 07.10: анимация (старые клиенты покажут эмодзи)
    let sent = { msgId: null };
    try { sent = await this._sendWrapped(to, meta); try { await this._selfSync(to, { ...meta, msgId: sent.msgId }); } catch {} } catch {}
    return { ok: true, balance: d.balance, gift: g, msgId: sent.msgId };
  }
  /**
   * 🎞 07.10: файл анимации подарка из Банка по хешу (адрес = SHA-1 содержимого, кэшируется навсегда).
   * → { type: 'lottie'|'gif'|'webp', mime, text? (Lottie JSON), bytes? (Uint8Array), b64? (base64 картинки) }.
   * Кэш в памяти на 200 файлов; один и тот же хеш качается один раз даже при параллельных запросах.
   */
  giftMedia(h) {
    if (!/^[0-9a-f]{40}$/.test(String(h || ''))) return Promise.reject(new Error('bad gift media id'));
    const C = this._giftMedia || (this._giftMedia = new Map());
    if (C.has(h)) { const p = C.get(h); C.delete(h); C.set(h, p); return p; }
    const p = (async () => {
      const r = await this._bankFetch('/api/gifts/media/' + h);
      if (!r.ok) throw new Error('gift media ' + r.status);
      const mime = String((r.headers && r.headers.get && r.headers.get('content-type')) || '').split(';')[0];
      const type = String((r.headers && r.headers.get && r.headers.get('x-gift-type')) || (mime === 'image/gif' ? 'gif' : mime === 'image/webp' ? 'webp' : 'lottie'));
      if (type === 'lottie') return { type, mime: 'application/json', text: await r.text() };
      const bytes = new Uint8Array(await r.arrayBuffer());
      return { type, mime: mime || (type === 'gif' ? 'image/gif' : 'image/webp'), bytes, b64: bytesToB64(bytes) };
    })();
    p.catch(() => C.delete(h)); // ошибку не кэшируем — попробуем ещё раз
    C.set(h, p); while (C.size > 200) C.delete(C.keys().next().value);
    return p;
  }
  /** Публичная витрина подарков пользователя (профиль). */
  async giftsOf(userId) { const r = await this._bankFetch((`/api/gifts/of?userId=${encodeURIComponent(userId)}`)); const d = await r.json(); return d.gifts || []; }
  /** Мои подарки (полный список) + процент возврата при распылении. */
  async myGifts() { await this._ensureBankRegistered(); return this._bankSigned('/api/gifts/mine', {}); }
  /** 07.10: подарки, которые я отправил (кому, моё сообщение, когда; id совпадает с id на витрине получателя). Старый Банк — пусто. */
  async giftsSent() { await this._ensureBankRegistered(); try { const d = await this._bankSigned('/api/gifts/sent', {}); return (d && d.gifts) || []; } catch (e) { if (/404|не найден|not found/i.test(String(e && e.message))) return []; throw e; } }
  /** «Распылить» подарок → вернуть часть 👻. */
  async convertGift(id) { await this._ensureBankRegistered(); return this._bankSigned('/api/gifts/convert', { id: Number(id) }); }
  /** Скрыть/показать подарок на витрине. */
  async hideGift(id, hidden) { await this._ensureBankRegistered(); return this._bankSigned('/api/gifts/hide', { id: Number(id), hidden: !!hidden }); }

  // ── 🏠 «Домашний IP» и 🤝 «Призрак-партнёр» (Банк, 05.10.2026) ─────────────────
  /** Купить доплату «Домашний IP» на N мес (reqId — одна попытка покупки, повтор не списывает дважды). */
  async vpnResBuy(months = 1, reqId = null) { await this._ensureBankRegistered(); return this._bankSigned('/api/vpn/res/buy', { months: Number(months) || 1, ...(reqId ? { reqId: String(reqId) } : {}) }); }
  /** Режим «выходить через домашний IP» (вкл/выкл), если доплата оплачена. */
  async vpnResMode(on) { await this._ensureBankRegistered(); return this._bankSigned('/api/vpn/res/mode', { on: !!on }); }
  /** Сводка заработка: выходы VPN (удержано/выплачено, VPN за выход), узлы Drive, рефералы, вывод, залог. */
  async partnerInfo() { const r = await this._bankFetch('/api/partner?userId=' + encodeURIComponent(this.userId || '')); const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.error || ('partner: ' + r.status)); return d; }
  /** Заявка на вывод заработанного: ghosts 👻, details — куда перевести. */
  async partnerWithdraw(ghosts, details) { await this._ensureBankRegistered(); return this._bankSigned('/api/partner/withdraw', { ghosts: Math.floor(Number(ghosts) || 0), details: String(details || '').slice(0, 500) }); }
  /** Залог выхода: action 'lock' — внести, 'return' — вернуть. */
  async partnerDeposit(action = 'lock') { await this._ensureBankRegistered(); return this._bankSigned('/api/partner/deposit', { action: action === 'return' ? 'return' : 'lock' }); }
  // ── 🛡 Prizrak VPN (отдельный VPN-клиент для компьютера, 05.10.2026): подключить компьютер по QR/коду, устройства,
  // подтверждение оплаты подписки, запрошенной из Prizrak VPN. Всё — подписанными запросами аккаунта.
  /** Что за компьютер просит доступ по коду (из QR prizrak://vpn-pair?c=КОД): {name, key, options:[3 пары цифр], exp}. */
  async vpncPairInfo(code) { await this._ensureBankRegistered(); return this._bankSigned('/api/vpnc/pair/info', { code: String(code || '') }); }
  /** Разрешить (pick — цифры, которые человек выбрал, сверив с экраном компьютера) или отклонить. */
  async vpncPairApprove(code, pick, reject = false) { await this._ensureBankRegistered(); return this._bankSigned('/api/vpnc/pair/approve', { code: String(code || ''), pick: String(pick || ''), ...(reject ? { reject: true } : {}) }); }
  /** Устройства Prizrak VPN этого аккаунта + запросы оплаты, ждущие подтверждения. */
  async vpncDevices() { await this._ensureBankRegistered(); return this._bankSigned('/api/vpnc/devices', {}); }
  /** 07.10.2026: статистика трафика одного компьютера Prizrak VPN — по дням (UTC) за days суток и итоги (сегодня / 7 / 30 / всё время). */
  async vpncDeviceStats(id, days = 30) { await this._ensureBankRegistered(); return this._bankSigned('/api/vpnc/device/stats', { id: String(id || ''), days: Number(days) || 30 }); }
  async vpncRevoke(id) { await this._ensureBankRegistered(); return this._bankSigned('/api/vpnc/revoke', { id: String(id || '') }); }
  /** Сколько запросов оплаты ждут подтверждения (без подписи, дёшево — для опроса). */
  async vpncPendingCount() { try { const r = await this._bankFetch('/api/vpnc/pending?userId=' + encodeURIComponent(this.userId || '')); const d = await r.json().catch(() => ({})); return Number(d.n) || 0; } catch { return 0; } }
  async vpncPayApprove(id, pick, reject = false) { await this._ensureBankRegistered(); return this._bankSigned('/api/vpnc/pay/approve', { id: Number(id) || 0, pick: String(pick || ''), ...(reject ? { reject: true } : {}) }); }
  /** 🖧 «Мои VPN-ноды» (2.1.22): реле и выходы, где operator = этот аккаунт — статистика, история 14 дней, обновления. */
  async vpnMyNodes() { await this._ensureBankRegistered(); return this._bankSigned('/api/vpn/my/nodes', {}); }
  /** Команда своему узлу: update-check | update-install | auto-on | auto-off | speedtest | restart. Узел выполнит её в течение минуты. */
  async vpnNodeCmd(nodeId, cmd) { await this._ensureBankRegistered(); return this._bankSigned('/api/vpn/my/nodes/cmd', { nodeId: String(nodeId || ''), cmd: String(cmd || '') }); }
  /** Забрать начисленное узлами Prizrak-Drive в кошелёк. */
  async partnerDriveSettle() { await this._ensureBankRegistered(); return this._bankSigned('/api/partner/drive/settle', {}); }
  // ── Узлы-тайники оператора (награды 👻) ──────────────────────────────────
  /** Мои узлы: список привязанных узлов со статистикой (аптайм/доставки/накопления). */
  async bankMyNodes() {
    try { const r = await this._bankFetch((`/api/nodes/mine?userId=${encodeURIComponent(this.userId)}`)); const d = await r.json(); return { balance: Number(d.balance) || 0, nodes: Array.isArray(d.nodes) ? d.nodes : [] }; }
    catch { return { balance: 0, nodes: [] }; }
  }
  /** Привязать узел к своему аккаунту по коду с его /status (base64url JSON {relayId,userId,sig}). */
  async bindNode(code) {
    let dec;
    try {
      const b64 = String(code || '').trim().replace(/-/g, '+').replace(/_/g, '/');
      const json = (typeof atob === 'function') ? atob(b64) : Buffer.from(b64, 'base64').toString('binary');
      dec = JSON.parse(json);
    } catch { throw new Error('Некорректный код привязки'); }
    if (!dec || !/^[0-9a-f]{64}$/i.test(dec.relayId || '') || !dec.sig) throw new Error('Некорректный код привязки');
    if (dec.userId && dec.userId !== this.userId) throw new Error('Код выписан для другого аккаунта (' + dec.userId + ')');
    await this._ensureBankRegistered();
    const d = await this._bankSigned('/api/nodes/bind', { relayId: dec.relayId, sig: dec.sig });
    return { ok: true, relayId: d.relayId };
  }

  // ── Звонки без STUN ─────────────────────────────────────────────────────
  _relay() {
    if (!this.relayUrl) throw new Error('Сервер не сообщил адрес relay для звонков (relayUrl)');
    return { ...parseRelay(this.relayUrl), psk: 'prizrak-relay' };
  }
  // Кандидаты relay по приоритету. АВТОМАТИКА: первым — адрес на ТОМ ЖЕ хосте, что API
  // (baseUrl → ws-схема, путь /_prizrak/relay) → идёт по 443/Cloudflare без всякой ручной
  // настройки на сервере. Дальше — явные запасные из конфига сервера (relayUrls): другие
  // HTTPS-порты CF, чужой публичный relay, stealth://host:8810. Клиент пробует по порядку.
  _relayList() {
    const list = [];
    try { const auto = this.baseUrl.replace(/^http/, 'ws') + '/_prizrak/relay'; if (auto) list.push(auto); } catch {}
    const extra = Array.isArray(this.relayUrls) ? this.relayUrls : (this.relayUrl ? [this.relayUrl] : []);
    for (const u of extra) { const t = String(u || '').trim(); if (t && !list.includes(t)) list.push(t); }
    return list;
  }
  /** Билет реле для звонка (аудит 2026-09-19): HMAC сервера по callId — реле пускает только по нему.
   * Кладётся в offer, чтобы собеседник (в т.ч. с другого сервера) вошёл на наше реле. Старый сервер без
   * /relay-ticket → null (реле пока принимает и без билета). */
  async relayTicket(callId) { try { const r = await this._post('/_prizrak/client/v1/relay-ticket', { callId }); return (r && typeof r.ticket === 'string') ? r.ticket : null; } catch { return null; } }
  // 2.1.212: UDP-конфиг звонка (для нового режима). reflect/relay — на нашем homeserver (rendezvous 8811, udp-relay 8812).
  // Оба адреса публичны — к ним дотянется и собеседник с другого сервера. null — UDP-режим выключен тумблером.
  _udpCfg() {
    // 2.1.25 (Fox 11.10): адрес UDP берём из настроек сервера (udp.<домен> / своя VPS). Если сервер его не задал —
    // прежнее поведение: сам домен (работает, только если он НЕ за Cloudflare). mode:off → сервер udp не присылает → null.
    const s = this.udpCfgSrv;
    if (s && s.host) return { reflect: s.host, reflectPort: Number(s.rzPort) || 8811, relay: { host: s.host, port: Number(s.relayPort) || 8812 }, nodes: Array.isArray(s.nodes) ? s.nodes : null };
    if (this.udpSrvKnown) return null;   // сервер умеет поле udp и прислал пусто (mode off / не задан) — UDP выключен
    try { const h = new URL(this.baseUrl).hostname; if (!h) return null; return { reflect: h, reflectPort: 8811, relay: { host: h, port: 8812 } }; } catch { return null; }   // старый сервер — прежнее поведение
  }
  // 2.1.92: выбрать САМУЮ БЫСТРУЮ UDP-ноду (по пингу до её rendezvous) из списка, что отдал сервер — чтобы звонок
  // шёл через ближайшую. Пинг умеет только нативный UDP-транспорт (десктоп/мобайл); в браузере import не удастся
  // и мы просто оставим порядок сервера (первую ноду). Любой сбой/таймаут — тоже откат на текущее поведение.
  async _udpPickFastest(udpCfg) {
    try {
      const nodes = udpCfg && Array.isArray(udpCfg.nodes) ? udpCfg.nodes.filter((n) => n && n.host) : null;
      if (!nodes || nodes.length <= 1) return udpCfg;
      const { pingNodes } = await import('../../transport/src/udp-quic.js');
      const ranked = await pingNodes(nodes, { timeoutMs: 800 });
      const best = ranked && ranked[0];
      if (best && best.host) return { ...udpCfg, reflect: best.host, reflectPort: Number(best.rzPort) || 8811, relay: { host: best.host, port: Number(best.relayPort) || 8812 } };
    } catch {}
    return udpCfg;
  }
  /** Инициировать звонок. onMedia — колбэк на входящие кадры. udp — включён ли новый UDP-режим (тумблер настроек). */
  async startCall(peerId, { video = false, onMedia, onRaw, onCtrl, udp = false, onPath = null, log = null } = {}) {
    const callId = bytesToHex(randomBytes(8));
    const mediaKey = randomBytes(32);
    const relays = this._relayList();
    const ticket = await this.relayTicket(callId);
    const udpCfg = udp ? await this._udpPickFastest(this._udpCfg()) : null;   // 2.1.92: ближайшая UDP-нода по пингу
    const call = new Call({ callId, mediaKey, relays, ticket, onMedia, onRaw, onCtrl, udp: udpCfg ? { ...udpCfg, onPath, log } : null });
    await call.connect();
    const udpOffer = udpCfg ? { reflect: udpCfg.reflect, reflectPort: udpCfg.reflectPort, relay: udpCfg.relay.host + ':' + udpCfg.relay.port } : null;
    const r = await this._sendWrapped(peerId, { t: 'call', event: 'offer', callId, mediaKey: bytesToHex(mediaKey), relayUrl: relays[0] || null, relayUrls: relays, relayTicket: ticket, media: video ? 'video' : 'audio', udp: udpOffer, ts: Date.now() });
    // 2.1.143: delivered — собеседник в сети (offer ушёл на живой сокет); только queued — он не в сети: гудки «занято».
    return { call, callId, delivered: !!(r && r.delivered), queued: !!(r && r.queued) };
  }
  /** Принять входящий звонок по offer-сигналу. udp — включён ли UDP-режим на этой стороне (тумблер). */
  async acceptCall(peerId, offer, { onMedia, onRaw, onCtrl, udp = false, onPath = null, log = null } = {}) {
    const relays = (Array.isArray(offer.relayUrls) && offer.relayUrls.length) ? offer.relayUrls : (offer.relayUrl ? [offer.relayUrl] : []);
    // UDP только если ОБЕ стороны его включили: наш тумблер (udp) и offer.udp от собеседника.
    let udpCfg = null;
    if (udp && offer.udp && offer.udp.reflect) { const rl = String(offer.udp.relay || '').split(':'); udpCfg = { reflect: offer.udp.reflect, reflectPort: offer.udp.reflectPort || 8811, relay: rl[0] ? { host: rl[0], port: Number(rl[1] || 8812) } : null, onPath, log };
      // 2.1.92: реле — общее (из offer, иначе плечи не встретятся), а СВОЙ reflect берём ближайший по пингу (лучше дырокол). Безопасно: сбой → reflect из offer.
      try { const mine = await this._udpPickFastest(this._udpCfg()); if (mine && mine.reflect) { udpCfg.reflect = mine.reflect; udpCfg.reflectPort = mine.reflectPort; } } catch {} }
    const call = new Call({ callId: offer.callId, mediaKey: hexToBytes(offer.mediaKey), relays, ticket: offer.relayTicket || null, onMedia, onRaw, onCtrl, udp: udpCfg });
    await call.connect();
    await this._sendWrapped(peerId, { t: 'call', event: 'answer', callId: offer.callId });
    return call;
  }
  async hangupCall(peerId, callId) { return this._sendWrapped(peerId, { t: 'call', event: 'hangup', callId }); }

  // ── Сигналинг звонка без встроенного транспорта (для клиентов со своим
  //    медиа-движком, напр. мобильного). Транспорт/медиа поднимает сам клиент. ──
  async callOffer(peerId, { callId, mediaKey, media = 'audio', udp = false }) {
    const relays = this._relayList();
    const ticket = await this.relayTicket(callId);
    const udpCfg = udp ? this._udpCfg() : null;   // 2.1.239: UDP-режим звонка (тумблер); в offer — reflect/relay нашего homeserver
    const udpOffer = udpCfg ? { reflect: udpCfg.reflect, reflectPort: udpCfg.reflectPort, relay: udpCfg.relay.host + ':' + udpCfg.relay.port } : null;
    const r = await this._sendWrapped(peerId, { t: 'call', event: 'offer', callId, mediaKey, relayUrl: relays[0] || null, relayUrls: relays, relayTicket: ticket, media, udp: udpOffer, ts: Date.now() });
    return { ticket, udp: udpCfg, delivered: !!(r && r.delivered), queued: !!(r && r.queued) }; // 2.1.180: не в сети → «занято»
  }
  async callAnswer(peerId, callId) { return this._sendWrapped(peerId, { t: 'call', event: 'answer', callId }); }
  /** 2.1.181/2.1.144: звонок принят/отклонён на ЭТОМ устройстве — сказать своим другим устройствам, чтобы перестали звонить. */
  async callTaken(peerId, callId, how = 'answer') { return this._selfBroadcast({ t: 'call-taken', peer: peerId, callId, how }, this._spOf(peerId)); }
  /** Гарантировать, что relayUrl известен (из конфига сервера) — нужно перед звонком. */
  async ensureRelay() { try { await this.serverConfig(); } catch {} return this.relayUrl; } // всегда берём свежий relayUrl (мог смениться на сервере: stealth→wss)

  // ── Приём: расшифровка + разбор типов ─────────────────────────────────────
  // Разбор объекта самосинхронизации в UI-событие (те же kind, что понимает UI).

  // ══════════════════ ЭПОХ-КЛЮЧИ (EK) — шифрование без сессий и порядка ══════════════════
  // Ключ эпохи — общий для всех моих устройств; сообщение шифруется ключом из (K, msgId); один конверт
  // на всех устройствах собеседника. Раздача — sealed box на identity-ключ устройства (реестр, PGP).
  // Нет ключа → конверт ждёт в durable-очереди, ключ запрашивается. Замки «из прежней сессии» нет.
  _ekSerialize() {
    const e = this.ek || { mine: [], peers: {}, sharedTo: {}, pending: [] };
    return { mine: e.mine.slice(-80), peers: e.peers, sharedTo: e.sharedTo, pending: e.pending.slice(-1000), v2At: e.v2At || 0 };
  }
  _ekLoad(st) {
    if (!st || typeof st !== 'object') return;
    this.ek ||= { mine: [], peers: {}, sharedTo: {}, pending: [] };
    if (Number(st.v2At) > 0) this.ek.v2At = Math.min(Number(st.v2At), this.ek.v2At || Infinity);
    else if (Array.isArray(st.mine) && st.mine.length) this.ek.v2At = 0; // состояние старой версии: ключи знали все — нужен новый (_ekEnsure)
    this._ekAddMine(Array.isArray(st.mine) ? st.mine : [], false, true);
    for (const [owner, keys] of Object.entries(st.peers || {})) this._ekAddPeer(owner, Object.entries(keys || {}).map(([id, v]) => ({ id, ...v })), false, true);
    for (const [k, v] of Object.entries(st.sharedTo || {})) { const cur = this.ek.sharedTo[k] || {}; this.ek.sharedTo[k] = { ...v, ...cur }; }
    const have = new Set(this.ek.pending.map((p) => p.env && p.env.msgId));
    for (const p of (Array.isArray(st.pending) ? st.pending : [])) if (p && p.env && !have.has(p.env.msgId)) this.ek.pending.push(p);
  }
  _ekKeyOk(k) { return k && typeof k.id === 'string' && /^[0-9a-f]{8,32}$/.test(k.id) && typeof k.key === 'string' && /^[0-9a-f]{64}$/.test(k.key); }
  _ekAddMine(keys, broadcast = true, quiet = false) {
    let added = 0;
    for (const k of keys) {
      if (!this._ekKeyOk(k) || this.ek.mine.some((m) => m.id === k.id)) continue;
      this.ek.mine.push({ id: k.id, key: k.key, createdAt: Number(k.createdAt) || this._ekNow(), activeAt: Number(k.activeAt) || Number(k.createdAt) || this._ekNow() }); added++;
    }
    if (!added) return 0;
    this.ek.mine.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
    const keep = this._ekNow() - PrizrakClient.EK_KEEP_MS; this.ek.mine = this.ek.mine.filter((m, i, arr) => m.createdAt >= keep || i >= arr.length - 3);
    if (!quiet) { if (broadcast) this._selfBroadcast({ t: 'ek-mine', keys: keys.filter(this._ekKeyOk) }).catch(() => {}); this._ekBackupSoon(); }
    return added;
  }
  _ekAddPeer(owner, keys, broadcast = true, quiet = false) {
    if (!owner) return 0; const bag = (this.ek.peers[owner] ||= {}); let added = 0;
    for (const k of keys) { if (!this._ekKeyOk(k) || bag[k.id]) continue; bag[k.id] = { key: k.key, createdAt: Number(k.createdAt) || this._ekNow() }; added++; }
    if (!added) return 0;
    const ids = Object.keys(bag); if (ids.length > 60) { ids.sort((a, b) => bag[a].createdAt - bag[b].createdAt); for (const id of ids.slice(0, ids.length - 60)) delete bag[id]; }
    if (!quiet) { if (broadcast) this._selfBroadcast({ t: 'ek-peer', owner, keys: keys.filter(this._ekKeyOk) }).catch(() => {}); this._ekBackupSoon(); }
    this._ekRetryPending(owner);
    return added;
  }
  _ekPeerKey(owner, id, to = null) {
    const bag = this.ek.peers[owner]; const k = bag && bag[id]; if (k) return k.key;
    if (owner === this.userId) {
      const m = this.ek.mine.find((x) => x.id === id); if (m) return m.key;
      if (to) for (const mm of this.ek.mine) { const d = ekDeriveFor(mm, to); if (d.id === id) return d.key; } // своё исходящее: выводим ключ получателя
    }
    return null;
  }
  // Текущий ключ для отправки: самый новый среди АКТИВНЫХ (activeAt ≤ now). Детерминированно на всех устройствах.
  _ekCurrent() { const now = this._ekNow(); let cur = null; for (const m of this.ek.mine) if (m.activeAt <= now && (!cur || m.createdAt > cur.createdAt || (m.createdAt === cur.createdAt && m.id > cur.id))) cur = m; return cur; }
  _ekNewest() { return this.ek.mine.length ? this.ek.mine[this.ek.mine.length - 1] : null; }
  // Ротация: нет активного → создать (активен сразу). Текущему ≥3д и нет более нового → создать следующий,
  // активный с 5-дневной отметки текущего (или сразу, если она уже прошла — сидели офлайн).
  async _ekEnsure() {
    // Переход на производные ключи: текущий общий ключ уже знали все собеседники — выпускаем новый (один раз).
    if (!this.ek.v2At) { this.ek.v2At = this._ekNow(); if (this.ek.mine.length) return this._ekRotate(true); }
    return this._ekRotate(false);
  }
  async _ekRotate(force) {
    const now = this._ekNow(); const cur = this._ekCurrent(); const newest = this._ekNewest();
    if (force || !cur) { const k = ekNewKey(); this._ekAddMine([{ ...k, createdAt: now, activeAt: now }]); return this._ekCurrent(); }
    if (now - cur.createdAt >= PrizrakClient.EK_ROTATE_MS && (!newest || newest.createdAt <= cur.createdAt)) {
      const k = ekNewKey(); const activeAt = Math.max(now, cur.createdAt + PrizrakClient.EK_ACTIVE_MS);
      this._ekAddMine([{ ...k, createdAt: now, activeAt }]);
    }
    return this._ekCurrent();
  }
  // Ключи, которые надо раздать: текущий + все более новые (ожидающие активации).
  _ekKeysToShare() { const cur = this._ekCurrent(); if (!cur) return []; return this.ek.mine.filter((m) => m.createdAt >= cur.createdAt).map((m) => ({ id: m.id, key: m.key, createdAt: m.createdAt, activeAt: m.activeAt })); }
  _ekCapable(devs) { return Array.isArray(devs) && devs.length > 0 && devs.every((d) => d && d.deviceId && d.bundle && d.bundle.identityKey && Array.isArray(d.bundle.caps) && d.bundle.caps.includes('ek1')); }
  _ekMyIk() { const idn = this.deviceIdentity || this.identity; return idn && idn.identityKey; }
  // Раздать свои ключи устройствам собеседника (идемпотентно; повтор — только новые ключи/устройства, force — всё).
  async _ekShareTo(peerId, devs, { force = false, only = null } = {}) {
    // Собеседнику — только производные ключи для него (raw: старые общие ключи, выданные ещё до перехода).
    const keys = (only || this._ekKeysToShare()).map((k) => (k.raw ? { id: k.id, key: k.key, createdAt: k.createdAt, activeAt: k.activeAt } : ekDeriveFor(k, peerId)));
    if (!keys.length) return 0;
    const ik = this._ekMyIk(); if (!ik) return 0;
    let sent = 0;
    for (const d of devs) {
      if (!d || !d.deviceId || !d.bundle || !d.bundle.identityKey) continue;
      const sk = `${peerId}|${d.deviceId}`; const done = this.ek.sharedTo[sk] || {};
      const need = force ? keys : keys.filter((k) => !done[k.id]);
      if (!need.length) continue;
      const box = ekSeal(ik.priv, ik.pub, d.bundle.identityKey, { owner: this.userId, keys: need });
      const env = { type: 'message', kind: 'ek-share', msgId: 'ek' + bytesToHex(randomBytes(6)), to: peerId, toDevice: d.deviceId, from: this.userId, share: box };
      if (this.deviceId) env.fromDevice = this.deviceId;
      try { await this._post('/_prizrak/client/v1/send', env); this.ek.sharedTo[sk] = { ...done, ...Object.fromEntries(need.map((k) => [k.id, this._ekNow()])) }; sent++; } catch {}
    }
    return sent;
  }
  // IK отправителя (устройства) из кэша реестра — синхронно; нет в кэше → запросить, вернуть null.
  _ekSenderIk(from, fromDevice) {
    if (!from) return null;
    if (fromDevice) {
      const c = this._devCache && this._devCache.get(from); const d = c && c.devs.find((x) => x.deviceId === fromDevice);
      if (d && d.bundle && d.bundle.identityKey) return d.bundle.identityKey;
      this._ekKickDev(from); return null;
    }
    const b = this._bundleCache && this._bundleCache.get(from); if (b && b.identityKey) return b.identityKey;
    this._ekKickBundle(from); return null;
  }
  _ekKickDev(from) { this._ekDevKick ||= {}; const now = Date.now(); if (this._ekDevKick[from] && now - this._ekDevKick[from] < 5000) return; this._ekDevKick[from] = now; this.deviceList(from, { maxAgeMs: 0 }).then(() => this._retryUndecrypt()).catch(() => {}); }
  _ekKickBundle(from) { this._ekDevKick ||= {}; const k = 'b:' + from; const now = Date.now(); if (this._ekDevKick[k] && now - this._ekDevKick[k] < 5000) return; this._ekDevKick[k] = now; this.fetchBundle(from).then((b) => { (this._bundleCache ||= new Map()).set(from, b); this._retryUndecrypt(); }).catch(() => {}); }
  _ekDecodeShare(env) {
    const base = { from: env.from, msgId: env.msgId || null };
    const sIk = this._ekSenderIk(env.from, env.fromDevice || null);
    if (!sIk) return { ...base, error: 'нет ключа устройства отправителя', _ek: true };
    const deviceMode = !!env.toDevice && !!this.deviceIdentity;
    const my = deviceMode ? this.deviceIdentity.identityKey : this.identity.identityKey;
    let obj; try { obj = ekOpen(my.priv, my.pub, sIk, env.share || {}); } catch { return { ...base, error: 'share не открылся', _ekBad: true }; }
    if (!obj || obj.owner !== env.from) return { ...base, error: 'share: чужой владелец', _ekBad: true };
    this._ekAddPeer(env.from, Array.isArray(obj.keys) ? obj.keys : [], true);
    return { ...base, kind: 'ek-share', _ignore: true };
  }
  _ekDecodeMessage(env, quiet = false) {
    const base = { from: env.from, roomId: env.roomId || null, msgId: env.msgId || null };
    const key = this._ekPeerKey(env.from, env.ek.id, env.to || null);
    if (!key) { if (!quiet) this._ekRequest(env.from, env.ek.id).catch(() => {}); return { ...base, error: 'нет ключа эпохи', _ek: true }; }
    let obj; try { obj = JSON.parse(ekDecrypt(key, env.msgId, `${env.from}|${env.msgId}|${env.ek.id}`, env.payload)); } catch (e) { return { ...base, error: 'EK: ' + (e && e.message || 'сбой'), _ekBad: true }; }
    return this._objToEvent(obj, env);
  }
  // Запрос ключа: владельцу (все его устройства) и своим устройствам. Троттл 30с на (owner,id).
  async _ekRequest(owner, id, force = false) {
    if (!owner) return; const k = `${owner}|${id}`; const now = Date.now(); this._ekReqAt ||= {};
    if (!force && this._ekReqAt[k] && now - this._ekReqAt[k] < 30000) return; this._ekReqAt[k] = now;
    const ids = id === 'all' ? [] : [id];
    if (owner !== this.userId) { const env = { type: 'message', kind: 'ek-request', msgId: 'ekr' + bytesToHex(randomBytes(6)), to: owner, from: this.userId, req: { owner, ids } }; if (this.deviceId) env.fromDevice = this.deviceId; try { await this._post('/_prizrak/client/v1/send', env); } catch {} }
    try { await this._selfBroadcast({ t: 'ek-request', owner, ids }); } catch {}
  }
  // Владелец: собеседник (его устройство) просит мои ключи → раздать ему (принудительно) запрошенные или все актуальные.
  async _onEkRequest(from, fromDevice, req) {
    if (!req || req.owner !== this.userId) return; // чужие ключи третьим не выдаём
    let devs = []; try { devs = await this.deviceList(from, { maxAgeMs: 0 }); } catch {}
    const targets = fromDevice ? devs.filter((d) => d.deviceId === fromDevice) : devs;
    if (!targets.length) return;
    await this._ekEnsure();
    const ids = Array.isArray(req.ids) ? req.ids : [];
    // Запрошены производные id (для from) — отдаём их; общий ключ — только старый, созданный до перехода на
    // производные (он и так был у собеседников), иначе из него вывелись бы ключи чужих переписок.
    const v2At = this.ek.v2At || 0;
    const only = ids.length ? this.ek.mine.filter((m) => ids.includes(ekDeriveFor(m, from).id) || (ids.includes(m.id) && m.createdAt < v2At))
      .map((m) => (ids.includes(m.id) ? { id: m.id, key: m.key, createdAt: m.createdAt, activeAt: m.activeAt, raw: true } : { id: m.id, key: m.key, createdAt: m.createdAt, activeAt: m.activeAt })) : null;
    const keys = (only && only.length) ? only.concat(this._ekKeysToShare().filter((k) => !only.some((o) => o.id === k.id))) : this._ekKeysToShare();
    await this._ekShareTo(from, targets, { force: true, only: keys });
  }
  // Своё устройство просит ключи (selfsync): мои — ek-mine; ключи собеседника — ek-peer.
  async _onEkSelfRequest(obj) {
    const owner = obj && obj.owner; if (!owner) return;
    if (owner === this.userId) { if (this.ek.mine.length) await this._selfBroadcast({ t: 'ek-mine', keys: this.ek.mine.slice(-10) }); return; }
    const bag = this.ek.peers[owner]; if (!bag) return;
    const ids = Array.isArray(obj.ids) && obj.ids.length ? obj.ids : Object.keys(bag);
    const keys = ids.filter((id) => bag[id]).map((id) => ({ id, ...bag[id] }));
    if (keys.length) await this._selfBroadcast({ t: 'ek-peer', owner, keys });
  }
  // Конверт без ключа → durable-очередь (переживает перезапуск). Ключ придёт → расшифруем и покажем.
  _ekPend(env, seq, srvAt = null) {
    if (!env) return; this.ek.pending ||= [];
    if (env.msgId && this.ek.pending.some((p) => p.env && p.env.msgId === env.msgId)) return;
    this.ek.pending.push({ env, seq: seq || 0, at: Date.now(), srvAt: srvAt || null });
    if (this.ek.pending.length > 1000) this.ek.pending.splice(0, this.ek.pending.length - 1000);
  }
  _ekRetryPending(owner = null) {
    if (!this.ek.pending || !this.ek.pending.length) return;
    const rest = []; const now = Date.now();
    for (const p of this.ek.pending) {
      const env = p.env; if (!env) continue;
      if (now - (p.at || 0) > 30 * 86400e3) continue; // месяц без ключа — сдаёмся (владелец давно не отвечает)
      if (owner && env.from !== owner) { rest.push(p); continue; }
      let d = null; try { d = this._decodeEnvelope(env, true); } catch {}
      if (d && !d.error) { if (!d._ignore) { this._markSeen(env); const ev = { ...d, seq: p.seq || undefined, at: p.srvAt || null }; if (now - (p.at || 0) > 120000) ev._catchup = true; this._track({ p: this._emit(ev) }); } }
      else rest.push(p);
    }
    this.ek.pending = rest;
  }
  _ekRequestPendingAll() { const seen = new Set(); for (const p of this.ek.pending || []) { const env = p.env; if (!env || !env.ek) continue; const k = `${env.from}|${env.ek.id}`; if (seen.has(k)) continue; seen.add(k); this._ekRequest(env.from, env.ek.id).catch(() => {}); } }
  _ekBackupBlob() { try { const key = this._selfKey(); if (!key || !this.ek.mine.length) return null; return sealJSON(key, { mine: this.ek.mine, peers: this.ek.peers, at: Date.now() }); } catch { return null; } }
  _ekBackupSoon() { if (this._ekBkT) return; this._ekBkT = setTimeout(() => { this._ekBkT = null; this._ekBackupNow().catch(() => {}); }, 4000); if (this._ekBkT.unref) this._ekBkT.unref(); }
  async _ekBackupNow() { const cur = (await this.getSelfSettings()) || {}; await this.putSelfSettings(cur); }
  async _ekRestoreBackup() {
    try { const st = await this.getSelfSettings(); const blob = st && st.ekBackup; if (!blob) return false; const obj = openJSON(this._selfKey(), blob);
      this._ekAddMine(Array.isArray(obj.mine) ? obj.mine : [], false, true);
      for (const [owner, keys] of Object.entries(obj.peers || {})) this._ekAddPeer(owner, Object.entries(keys).map(([id, v]) => ({ id, ...v })), false, true);
      this._ekRetryPending(); return true; } catch { return false; }
  }
  _ekStart() {
    if (this._ekStarted) { this._ekRetryPending(); return; } this._ekStarted = true;
    (async () => {
      try { await this._ekRestoreBackup(); } catch {} // один раз за сессию: слить ключи из бэкапа (новое/переустановленное устройство)
      try { await this._ekEnsure(); } catch {}
      this._ekRetryPending(); this._ekRequestPendingAll();
    })().catch(() => {});
    if (this._ekT) clearInterval(this._ekT);
    this._ekT = setInterval(() => { this._ekEnsure().catch(() => {}); this._ekRetryPending(); this._ekRequestPendingAll(); }, 10 * 60 * 1000); // ротация + повтор запросов каждые 10 мин
    if (this._ekT.unref) this._ekT.unref();
  }
  _decodeSelfObj(obj, env) {
    const base = { from: env.from, roomId: obj.roomId || null, msgId: obj.msgId || env.msgId || null, _self: true };
    if (obj.t === 'sync-sent') { if (obj.inner && obj.inner.t === 'sys' && obj.inner.sys === 'retention' && obj.to && !obj.roomId) this._noteDmRetention(obj.to, { ...obj.inner, by: obj.inner.by || this.userId }); return { ...base, kind: 'sync-sent', peer: obj.to || null, inner: syncInnerFwd(obj.inner) || null }; }
    if (obj.t === 'sync-read') return { ...base, kind: 'sync-read', peer: obj.peer || null };
    if (obj.t === 'call-taken') return { ...base, kind: 'call-taken', peer: obj.peer || null, callId: obj.callId || null, how: obj.how === 'decline' ? 'decline' : 'answer' }; // звонок взяли/сбросили на другом моём устройстве
    if (obj.t === 'sync-edit') return { ...base, kind: 'sync-edit', peer: obj.to || null, inner: obj.inner || null };
    if (obj.t === 'alias') return { ...base, kind: 'alias', peer: obj.peer || null, name: obj.name || '' };
    if (obj.t === 'avatar') return { ...base, kind: 'avatar', peer: obj.peer || null, uri: obj.uri || null };
    if (obj.t === 'retention') return { ...base, kind: 'retention', peer: obj.peer || null, ttl: obj.ttl || '' };
    if (obj.t === 'draft') return { ...base, kind: 'draft', peer: obj.peer || null, text: obj.text || '', at: obj.at || 0 };
    if (obj.t === 'fav-folders') return { ...base, kind: 'fav-folders', folders: Array.isArray(obj.folders) ? obj.folders : [] };
    if (obj.t === 'chat-bg') return { ...base, kind: 'chat-bg', scope: obj.scope === 'global' ? 'global' : String(obj.scope || ''), bg: PrizrakClient.cleanChatBg(obj.bg), at: Number(obj.at) || 0 }; // 2.1.86: фон чата с другого устройства
    if (obj.t === 'cmseen') return { ...base, kind: 'cmseen', seen: (obj.seen && typeof obj.seen === 'object') ? obj.seen : {}, at: Number(obj.at) || 0 }; // 18.10: прочитанность комментариев с другого моего устройства
    if (obj.t === 'archive') return { ...base, kind: 'archive', map: PrizrakClient.cleanArchive(obj.map), snapAt: Number(obj.at) || 0 }; // snapAt: поле at у события перезаписывается временем сервера
    if (obj.t === 'archive-req') return { ...base, kind: 'archive-req', at: Number(obj.at) || 0 };
    if (obj.t === 'fav-move') return { ...base, kind: 'fav-move', msgId: obj.msgId || null, folderId: obj.folderId || null };
    // EK между своими устройствами: свои ключи / ключи собеседников / запрос.
    if (obj.t === 'ek-mine') { this._ekAddMine(obj.keys || [], false); return { ...base, kind: 'ek-mine', _ignore: true }; }
    if (obj.t === 'ek-peer') { if (obj.owner) this._ekAddPeer(obj.owner, obj.keys || [], false); return { ...base, kind: 'ek-peer', _ignore: true }; }
    if (obj.t === 'ek-request') { this._onEkSelfRequest(obj).catch(() => {}); return { ...base, kind: 'ek-request', _ignore: true }; }
    if (obj.t === 'gk-keyreq') { this._onOwnKeyReq(obj).catch(() => {}); return { ...base, kind: 'gk-keyreq', _ignore: true }; } // 2.1.202: своё устройство просит ключ группы/канала
    if (obj.t === 'gk-key') { const got = this._onOwnKey(obj); if (got) return { ...base, kind: 'gk-key', roomId: obj.roomId }; return { ...base, kind: 'gk-key', _ignore: true }; }
    // Квитанция, продублированная с другого моего устройства: from = СОБЕСЕДНИК (obj.peer),
    // чтобы UI сопоставил её с нужным чатом ровно как серверную квитанцию.
    if (obj.t === 'sync-receipt') return { kind: 'receipt', from: obj.peer || null, msgIds: obj.msgIds || [], status: obj.status || 'read', at: obj.at || 0, _selfReceipt: true };
    return { ...base, kind: obj.t || 'self-unknown', data: obj };
  }
  _decodeEnvelope(env, noReestablish = false, opts = null) {
    // Самосинхронизация своих устройств: симметричный аккаунт-ключ, БЕЗ ратчета —
    // всегда расшифровывается (общий ключ), поэтому «замок» тут невозможен.
    if (env.selfsync && env.from === this.userId) {
      let obj; try { obj = openJSON(this._selfKey(), env.selfsync); } catch { return { from: env.from, kind: 'selfsync-fail', _ignore: true }; }
      // СВОЯ КОПИЯ СО СВОЕГО ЖЕ УСТРОЙСТВА — два разных случая, и путать их нельзя.
      //
      // ИСТОРИЯ (getHistory / getHistoryBefore, opts.history): своё отправленное (sync-sent)
      // пропускаем. До 2.1.133 оно отбрасывалось и здесь, и собственные сообщения, лежащие на
      // сервере, это устройство не могло достать НИКОГДА — ни при сверке, ни после
      // переустановки; единственной копией оставалась запись в памяти, и сбой записи убивал
      // сообщение навсегда (потери 16–17.09.2026).
      //
      // ЖИВОЙ ПОТОК (всё остальное): эхо своего же только что отправленного — отбрасываем, как
      // было всегда. Отправитель уже показал сообщение сам, и второе появление — это дубль.
      // В 2.1.133 эхо пропускалось и тут с расчётом «приложение отбросит дубль по msgId»; на
      // мобилке так и было, а десктоп вложения по msgId не сверял — каждая картинка и каждое
      // видео после отправки появлялись дважды (18–19.09.2026).
      //
      // Остальную самосинхронизацию (прочитано, черновики, псевдонимы, ключи) от своего же
      // устройства игнорируем везде: применять к себе собственное действие незачем.
      if (env.fromDevice && env.fromDevice === this.deviceId && !env.sched && obj && !(obj.t === 'sync-sent' && opts && opts.history)) {
        return { from: env.from, kind: 'self-echo', _ignore: true };
      }
      if (opts && opts.quiet && obj && (obj.t === 'ek-request' || (obj.t === 'sync-sent' && obj.inner && obj.inner.t === 'sys'))) return { from: env.from, kind: 'history-skip', _ignore: true }; // тихая догрузка: старые запросы ключей и системные строки не переигрываем
      return this._decodeSelfObj(obj, env);
    }
    // Открытый служебный сигнал пересборки сессии (без payload/секретов).
    const quiet = !!(opts && opts.quiet);
    if (quiet && (env.rekey || (env.kind === 'ek-request'))) return { from: env.from, kind: 'history-skip', _ignore: true };
    if (env.rekey && env.from !== this.userId) { this._rkNote(env); return { from: env.from, fromDevice: env.fromDevice || null, kind: 'rekey', want: Array.isArray(env.want) ? env.want.slice(0, 200) : [] }; }
    // ── ЭПОХ-КЛЮЧИ ──
    if (env.kind === 'ek-share' && env.from !== this.userId) return this._ekDecodeShare(env);
    if (env.kind === 'ek-request' && env.from !== this.userId) { this._onEkRequest(env.from, env.fromDevice || null, env.req || {}).catch(() => {}); return { from: env.from, kind: 'ek-request', _ignore: true }; }
    if (env.ek && env.ek.id && env.payload && env.payload.ct) return this._ekDecodeMessage(env, quiet);
    // Тихий режим: старые ratchet-конверты не расшифровываем вовсе — их ключи давно израсходованы, а попытка
    // сдвигает/подменяет живые сессии. Такие строки догрузка просто пропускает.
    if (quiet) return { from: env.from, roomId: env.roomId || null, msgId: env.msgId || null, error: 'history-quiet' };
    // MD2: адрес сессии — по устройству отправителя; конверт, адресованный НАШЕМУ
    // устройству (env.toDevice), расшифровывается ключами УСТРОЙСТВА, иначе — аккаунта.
    if (env.fromDevice && env.from !== this.userId) this._maybeRefreshDev(env.from, env.fromDevice); // MD5: новое устройство собеседника → обновить кэш
    const addr = env.fromDevice ? `${env.from}|${env.fromDevice}` : env.from;
    const deviceMode = !!env.toDevice && !!this.deviceIdentity && !!this.devicePreKeys;
    const rIdentity = deviceMode ? this.deviceIdentity : this.identity;
    const rPriv = deviceMode ? this.devicePreKeys.privateState : this.preKeys.privateState;
    if (env.handshake && !this.sessions.has(addr)) { this.sessions.set(addr, acceptSession(rIdentity, rPriv, env.handshake)); this._checkHandshakeSender(env.from, env.fromDevice, env.handshake.identityKey); }
    const session = this.sessions.get(addr);
    if (!session) { if (!noReestablish) this._maybeReestablish(env.from, env.fromDevice, env.roomId); return { from: env.from, roomId: env.roomId || null, msgId: env.msgId || null, error: 'нет сессии' }; }
    let obj;
    try { obj = JSON.parse(session.decrypt(deserializeMessage(env.payload))); }
    catch (e) {
      // Авто-восстановление: собеседник начал НОВУЮ сессию (сменил ключи /
      // переустановил) — конверт несёт свежий handshake. Пересобираем сессию из
      // него и пробуем снова, вместо «invalid tag».
      if (env.handshake) {
        // Тай-брейк ПРИЁМА: «мастер» (меньший userId) при ЖИВОМ addr не принимает чужое
        // рукопожатие — иначе обе стороны примут друг друга и выйдет своп/тупик. Ждём, что
        // собеседник примет НАШЕ (шлём его в _maybeReestablish). Без сессии — принимаем.
        if (this.userId < (env.from || '') && this.sessions.has(addr)) {
          if (!noReestablish) this._maybeReestablish(env.from, env.fromDevice, env.roomId);
          return { from: env.from, roomId: env.roomId || null, msgId: env.msgId || null, error: e.message };
        }
        try {
          const fresh = acceptSession(rIdentity, rPriv, env.handshake);
          obj = JSON.parse(fresh.decrypt(deserializeMessage(env.payload)));
          this.sessions.set(addr, fresh); this._checkHandshakeSender(env.from, env.fromDevice, env.handshake.identityKey);
        } catch { if (!noReestablish) this._maybeReestablish(env.from, env.fromDevice, env.roomId); return { from: env.from, roomId: env.roomId || null, msgId: env.msgId || null, error: e.message }; }
      } else {
        if (!noReestablish) this._maybeReestablish(env.from, env.fromDevice, env.roomId);
        return { from: env.from, roomId: env.roomId || null, msgId: env.msgId || null, error: e.message };
      }
    }
    // Успешно расшифровали → сессия к этому устройству есть, перестаём слать handshake.
    this.pendingHandshake.delete(addr);
    return this._objToEvent(obj, env);
  }
  // Открытый текст (после ratchet ИЛИ EK) → событие для UI. Общая точка обоих путей.
  _objToEvent(obj, env) {
    const base = { from: env.from, roomId: env.roomId || null, msgId: env.msgId || obj.msgId || null };
    // Служебные сообщения «между своими устройствами» принимаем ТОЛЬКО от своего аккаунта. Раньше собеседник
    // мог прислать sync-sent/alias/… и нарисовать «ваше исходящее» в чате с третьим (аудит 2026-09-19).
    if (SELF_ONLY_T.has(obj && obj.t) && env.from !== this.userId) return { ...base, kind: 'foreign-self', _ignore: true };
    if (obj.t === 'hs') return { ...base, kind: 'hs', want: Array.isArray(obj.want) ? obj.want.slice(0, 200) : [] };   // пинг переустановки сессии (+ msgId, которые собеседник просит повторить)
    if (obj.t === 'text') return { ...base, kind: 'text', text: obj.body, preview: obj.preview || null, editedAt: obj.editedAt || null, sts: obj.sts || null, silent: !!obj.silent, reply: obj.rt || null, mentions: mentionsRef(obj.mn), tl: tlMeta(obj.tl), ...fwdOut(obj.fw) };
    if (obj.t === 'tl-open') return { ...base, kind: 'tl-open', ref: obj.ref || null, text: obj.body || '', preview: obj.preview || null };   // закрытое сообщение открылось: сервер отдал текст в срок   // silent — «отправлено без звука», флаг ВНУТРИ шифра: серверу его не видно
    if (obj.t === 'att' && !env.roomId && this.mediaRefused(env.from, obj)) return { ...base, kind: 'media-refused', mk: PrizrakClient.attMediaKind(obj), sts: obj.sts || null, filename: obj.filename ? String(obj.filename).slice(0, 120) : null }; // 2.1.65: запрещённое не качаем и не показываем
    if (obj.t === 'att') { obj._origin = obj.origin || (env.from || '').split(':')[1] || null; return { ...base, kind: 'attachment', attachment: obj, sts: obj.sts || null, silent: !!obj.silent, reply: obj.rt || null, ...fwdOut(obj.fw) }; } // _origin — домен-владелец блоба (для федеративной подкачки; при пересылке берём явный origin)
    if (obj.t === 'gift') return { ...base, kind: 'gift', gift: { emoji: obj.emoji, name: obj.name, price: obj.price, msg: obj.msg || '', anon: !!obj.anon, ...(obj.nameEn ? { nameEn: String(obj.nameEn).slice(0, 64) } : {}), ...(giftAnimOk(obj.anim) ? { anim: { h: obj.anim.h, t: obj.anim.t } } : {}) }, sts: obj.sts || null };
    if (obj.t === 'sys') { const ev = { ...base, kind: 'sys', sys: obj.sys || '', ttl: obj.ttl || '', by: obj.by || env.from, at: obj.at || obj.sts || null, sts: obj.sts || null }; if (ev.sys === 'retention' && !env.roomId) this._noteDmRetention(ev.from, ev); return ev; } // системное: «X установил автоудаление через N»
    if (obj.t === 'call') return { ...base, kind: 'call', call: obj };
    if (obj.t === 'reaction') return { ...base, kind: 'reaction', target: obj.target || null, emoji: obj.emoji || null, on: !!obj.on, paid: obj.paid || 0 };
    if (obj.t === 'pin') return { ...base, kind: 'pin', peer: env.from, target: typeof obj.target === 'string' ? obj.target.slice(0, 128) : null, on: !!obj.on, by: env.from, author: typeof obj.from === 'string' ? obj.from.slice(0, 200) : null, at: obj.at || Date.now() }; // 2.1.172: закреп в личке от собеседника
    if (obj.t === 'sync-pin') { const i = obj.inner || {}; return { ...base, kind: 'pin', peer: obj.to || null, target: typeof i.target === 'string' ? i.target.slice(0, 128) : null, on: !!i.on, by: this.userId, author: typeof i.from === 'string' ? i.from.slice(0, 200) : null, at: i.at || Date.now(), self: true }; } // копия своего закрепа с другого устройства
    if (obj.t === 'sync-sent') { if (obj.inner && obj.inner.t === 'sys' && obj.inner.sys === 'retention' && obj.to && !obj.roomId) this._noteDmRetention(obj.to, { ...obj.inner, by: obj.inner.by || this.userId }); return { ...base, kind: 'sync-sent', peer: obj.to || null, roomId: obj.roomId || base.roomId || null, inner: syncInnerFwd(obj.inner) || null, sched: !!obj.sched }; } // MD3: копия своего исходящего (личка или группа)
    if (obj.t === 'sync-read') return { ...base, kind: 'sync-read', peer: obj.peer || null }; // MD4: чат прочитан на другом устройстве
    if (obj.t === 'alias') return { ...base, kind: 'alias', peer: obj.peer || null, name: obj.name || '' };
    if (obj.t === 'avatar') return { ...base, kind: 'avatar', peer: obj.peer || null, uri: obj.uri || null }; // локальный псевдоним контакта (между своими устройствами)
    if (obj.t === 'retention') return { ...base, kind: 'retention', peer: obj.peer || null, ttl: obj.ttl || '' }; // срок автоочистки лички (между своими устройствами)
    if (obj.t === 'sync-edit') return { ...base, kind: 'sync-edit', peer: obj.to || null, roomId: obj.roomId || base.roomId || null, inner: obj.inner || null }; // копия своей правки на свои устройства
    return { ...base, kind: obj.t || 'unknown', data: obj };
  }
  // Не смогли расшифровать личное сообщение (нет сессии / чужой ключ) → сбрасываем
  // свою сессию и шлём свежий handshake-пинг, чтобы обе стороны переустановили
  // сессию. Не чаще раза в 15 с на собеседника (без циклов).
  _maybeReestablish(peerId, deviceId, roomId) {
    if (roomId || !peerId || peerId === this.userId) return;
    // Догон спящего девайса: НЕ инициируем пересборку сессии из ИСТОРИЧЕСКИХ конвертов — иначе на
    // собеседника валится буря рукопожатий/пере-доставок (это и есть «бежит переписка на другой
    // стороне», что пугает). Копим адреса и пересоберём ПО ОДНОМУ разу на пир после догона (_flushReest).
    if (!this._caughtUp) { if (!this._reestDefer) this._reestDefer = new Map(); this._reestDefer.set(this._addr(peerId, deviceId), { peerId, deviceId }); return; }
    this._doReestablish(peerId, deviceId);
  }
  // ЛЕЧЕНИЕ: msgId, которые не смогли расшифровать (сессия сломана) — при пересборке сессии просим
  // собеседника повторить ИМЕННО их (server: redeliver). Иначе после rekey переписка за день = замки.
  _noteLost(peerId, msgId) {
    if (!peerId || !msgId) return;
    this._lost ||= new Map(); let s = this._lost.get(peerId); if (!s) { s = new Set(); this._lost.set(peerId, s); }
    s.add(msgId); if (s.size > 500) { const first = s.values().next().value; s.delete(first); }
  }
  _takeLost(peerId) { const s = this._lost && this._lost.get(peerId); if (!s || !s.size) return []; const arr = [...s].slice(-200); this._lost.delete(peerId); return arr; }
  _doReestablish(peerId, deviceId) {
    const addr = this._addr(peerId, deviceId);
    const now = Date.now();
    this._reest ||= {};
    if (this._reest[addr] && now - this._reest[addr] < 6000) return;
    this._reest[addr] = now;
    this.sessions.delete(addr); delete this._peerIdk[addr]; this.pendingHandshake.delete(addr);
    // Детерминированно: пересборку инициирует РОВНО ОДНА сторона (с меньшим userId).
    // Иначе обе шлют handshake как «инициаторы» → коллизия рукопожатий → вечный тупик.
    Promise.resolve().then(async () => {
      try {
        const want = this._takeLost(peerId);
        if (this.userId < peerId) { await this._sendWrapped(peerId, want.length ? { t: 'hs', want } : { t: 'hs' }); try { this._emit({ kind: 'resend', peer: peerId }); } catch {} } // я инициатор → рукопожатие (+ список потерянных) + пере-доставка своих недавних
        else await this._rekeyRequest(peerId, want);                            // я ответчик → прошу инициатора (+ список потерянных)
      } catch {}
    });
  }
  _flushReest() {
    if (!this._reestDefer || !this._reestDefer.size) return;
    const def = this._reestDefer; this._reestDefer = new Map();
    const seen = new Set(); // по ОДНОМУ пиру, а не по каждому конверту-устройству
    for (const { peerId, deviceId } of def.values()) { if (seen.has(peerId)) continue; seen.add(peerId); this._doReestablish(peerId, deviceId); }
  }
  // Полный сброс шифрования с контактом (ручной, из UI). Стирает ратчет-сессии ко ВСЕМ
  // его устройствам и заново инициирует рукопожатие. ОДНОСТОРОННИЙ → коллизии нет,
  // одного нажатия достаточно. Сервер/админ не нужен — сессия живёт только в клиентах.
  async resetPeerSessions(peerId) {
    if (!peerId || peerId === this.userId) return false;
    this._devCache?.delete(peerId);
    let devs = []; try { devs = await this.deviceList(peerId, { maxAgeMs: 0 }); } catch {}
    const addrs = devs.length ? devs.map((d) => this._addr(peerId, d.deviceId)) : [this._addr(peerId, null)];
    for (const addr of addrs) { this.sessions.delete(addr); delete this._peerIdk[addr]; this.pendingHandshake.delete(addr); if (this._reest) delete this._reest[addr]; }
    const want = this._takeLost(peerId);
    // EK: новый свой ключ (активен сразу) + принудительная раздача + запрос ключей собеседника.
    try { await this._ekRotate(true); const devs = (await this._targetsFor(peerId)).filter((d) => this._ekCapable([d])); if (devs.length) { await this._ekShareTo(peerId, devs, { force: true }); await this._ekRequest(peerId, 'all', true); } } catch {} // 2.1.122: и при смешанном наборе устройств
    try { await this._sendWrapped(peerId, want.length ? { t: 'hs', want } : { t: 'hs' }); } catch {}
    try { this._emit({ kind: 'resend', peer: peerId }); } catch {} // пере-доставим свои недавние собеседнику
    return true;
  }
  // Открытый служебный сигнал «пересобери сессию» (без секретов) — шлёт «ответчик»
  // инициатору, чтобы тот запустил рукопожатие. Сервер просто пересылает конверт.
  async _rekeyRequest(peerId, want = []) {
    let devs = []; try { devs = await this.deviceList(peerId, { maxAgeMs: 0 }); } catch {}
    const targets = devs.length ? devs.map((d) => d.deviceId) : [null];
    for (const dev of targets) {
      const env = { type: 'message', rekey: true, to: peerId, from: this.userId }; if (this.deviceId) env.fromDevice = this.deviceId; if (dev) env.toDevice = dev; if (want && want.length) env.want = want;
      // rk1: подпись PGP-корнем — сервер не может подсунуть чужой rekey и заставить нас снести сессии.
      try { env.rkTs = Date.now(); env.rkSig = await pgpSign(this.identity.pgp.privateKey, new TextEncoder().encode(`prizrak/rekey|${this.userId}|${peerId}|${env.rkTs}`)); } catch { delete env.rkTs; delete env.rkSig; }
      try { await this._post('/_prizrak/client/v1/send', env); } catch {}
    }
  }
  // Пришёл rekey-запрос: я — инициатор, сношу сессии к собеседнику и шлю рукопожатие.
  // Запомнить подпись последнего rekey от пира (проверяется в _onRekeyRequest — там уже есть список устройств).
  _rkNote(env) { this._rkSeen ||= {}; this._rkSeen[env.from] = { ts: Number(env.rkTs) || 0, sig: typeof env.rkSig === 'string' ? env.rkSig : null, at: Date.now() }; }
  // Проверка подписи rekey: подпись верна и свежа → ок; нет подписи → ок только до RK_STRICT_AT и только если
  // ни одно устройство пира не объявляет rk1 (иначе это подделка сервера). Повтор (ts ≤ последнего) — отказ.
  async _rekeyAuthOk(peerId, devs) {
    const n = (this._rkSeen && this._rkSeen[peerId]) || null;
    const capable = Array.isArray(devs) && devs.some((d) => d && d.bundle && Array.isArray(d.bundle.caps) && d.bundle.caps.includes('rk1'));
    if (!n || !n.sig) return !capable && Date.now() < RK_STRICT_AT;
    if (Math.abs(Date.now() - n.ts) > RK_WINDOW_MS) return false;
    this._rkLast ||= {}; if (this._rkLast[peerId] && n.ts <= this._rkLast[peerId]) return false;
    const rootPgp = devs.length ? devs[0].bundle.pgpPublicKey : null;
    let pgp = rootPgp; if (!pgp) { try { const b = await this.fetchBundle(peerId); pgp = b && b.pgpPublicKey; } catch {} }
    if (!pgp) return false;
    let ok = false; try { ok = await pgpVerify(pgp, new TextEncoder().encode(`prizrak/rekey|${peerId}|${this.userId}|${n.ts}`), n.sig); } catch {}
    if (ok) this._rkLast[peerId] = n.ts;
    return ok;
  }
  async _onRekeyRequest(peerId, want = []) {
    if (!peerId || peerId === this.userId) return;
    // Не чаще раза в 15с на пира: повторные запросы сливаем (want копим) — иначе шторм рукопожатий.
    this._rkAt ||= {}; this._rkWant ||= {};
    for (const id of (want || [])) (this._rkWant[peerId] ||= new Set()).add(id);
    const now = Date.now();
    if (this._rkAt[peerId] && now - this._rkAt[peerId] < 15000) return;
    this._rkAt[peerId] = now;
    want = [...(this._rkWant[peerId] || [])].slice(0, 100); delete this._rkWant[peerId];
    this._devCache?.delete(peerId);
    let devs = []; try { devs = await this.deviceList(peerId, { maxAgeMs: 0 }); } catch {}
    if (!(await this._rekeyAuthOk(peerId, devs))) { try { this._emit({ kind: 'rekey-rejected', peer: peerId }); } catch {} return; } // подделка/повтор/без подписи от нового клиента
    const addrs = devs.length ? devs.map((d) => this._addr(peerId, d.deviceId)) : [this._addr(peerId, null)];
    for (const addr of addrs) { this.sessions.delete(addr); delete this._peerIdk[addr]; this.pendingHandshake.delete(addr); if (this._reest) delete this._reest[addr]; }
    const mine = this._takeLost(peerId); // и мои потерянные от него — в рукопожатии
    try { await this._sendWrapped(peerId, mine.length ? { t: 'hs', want: mine } : { t: 'hs' }); } catch {}
    try { this._emit({ kind: 'resend', peer: peerId, msgIds: Array.isArray(want) ? want : [] }); } catch {} // пере-доставим свои недавние + то, что он просит
  }
  // ── MD8: тихий нагон уведомлений + буфер-ретрай дешифровки ───────────────────
  // MD8-1: пометить окно «нагона» бэклога. Сервер по WS шлёт ready, затем историю
  // (since=cursor) всплеском — эти события помечаем _catchup=true (UI не шумит).
  _markConnecting() {
    this._caughtUp = false;
    this._catchupStart = Date.now();
    if (this._catchupT) clearTimeout(this._catchupT);
    this._catchupT = setTimeout(() => { this._endCatchup(); }, 3000);
    if (this._catchupT && this._catchupT.unref) this._catchupT.unref();
  }
  _bumpCatchup() {
    if (this._caughtUp) return;
    if (Date.now() - (this._catchupStart || 0) > 15000) { this._endCatchup(); return; }
    if (this._catchupT) clearTimeout(this._catchupT);
    this._catchupT = setTimeout(() => { this._endCatchup(); }, 1500);
    if (this._catchupT && this._catchupT.unref) this._catchupT.unref();
  }
  // Единая точка выдачи события в UI: проставляет _catchup во время нагона.
  _emit(d) {
    if (!d || !this._onEvent) return null;
    if (d._ignore) return null; // служебное (self-echo/selfsync-fail) — в UI не отдаём
    if (this.isPurgedEvent(d)) { this._purgeDropN = (this._purgeDropN || 0) + 1; if (this._purgeDropN <= 20 || this._purgeDropN % 100 === 0) this._log(`[purge] отброшено по метке «чат стёрт»: ${d.kind} ${d.roomId || d.peer || d.from || ''} seq=${d.seq || 0} (всего ${this._purgeDropN})`); return null; } // PURGE 2.0: старее метки «чат стёрт» — не воскрешаем; 2.1.158 — в журнал
    if (d._env) delete d._env;
    const k = d.kind;
    const msgLike = k === 'text' || k === 'attachment' || k === 'gift' || k === 'edit' || k === 'invited' || k === 'ghosts' || (d.error && !d.roomId);
    if (!this._caughtUp && msgLike) { d._catchup = true; this._bumpCatchup(); }
    try { return this._onEvent(d); } catch { return null; } // промис хоста (UI применил в памяти) — ждёт commit
  }
  // ── ДОСТАВКА 2.0: commit-конвейер «UI применил → текст на диск → состояние на диск → ack» ────
  // Каждый обработанный кадр регистрируется здесь. Порция копится commitDelayMs (в фоне хост зовёт
  // commit() сразу), затем: ждём промисы UI → persistHook (текст, потом serializeState) → ack серверу.
  // Ошибка записи → ackSeq откатывается, порция сливается с новой, повтор через 2с. Ничего не
  // подтверждается серверу, пока не записано на диск.
  _track({ seq = 0, qkind = null, qid = 0, p = null } = {}) {
    if (!this._pend) this._pend = { seq: 0, q: {}, ps: [], seenPend: [] };
    if (seq > this._pend.seq) this._pend.seq = seq;
    if (qkind && qid > 0 && !(this._pend.q[qkind] >= qid)) this._pend.q[qkind] = qid;
    if (p && typeof p.then === 'function') this._pend.ps.push(p.catch(() => {}));
    this._scheduleCommit();
  }
  _scheduleCommit(ms) {
    if (this._commitT) return;
    // На догоне бэклога (история/картинки после запуска) порции копим дольше: каждая запись состояния —
    // это сериализация и шифрование мегабайт, и делать это по пять раз в секунду незачем (2.1.147).
    const d = ms != null ? ms : (this._caughtUp ? this.commitDelayMs : Math.max(this.commitDelayMs, 1200));
    this._commitT = setTimeout(() => { this._commitT = null; this.commit().catch(() => {}); }, d);
    if (this._commitT && this._commitT.unref) this._commitT.unref();
  }
  // Потолок ack: не выше самого раннего конверта, который ещё висит в буфере нерасшифрованных
  // (иначе подтвердим то, что ещё не показали, и после краша сервер его не повторит).
  _ackCeiling(seq) { let c = seq; if (this._undec) for (const it of this._undec.values()) if (it.seq && it.seq - 1 < c) c = it.seq - 1; return c; }
  // persistHook — { saveMessages, saveState } (двухфазный, рекомендуется) или одна функция (обе фазы).
  // Фаза 1: текст сообщений на диск. Только ПОСЛЕ неё ackSeq/seen/qack становятся «committed» и попадают
  // в serializeState(). Фаза 2: состояние на диск. Затем ack серверу. Сбой фазы → порция возвращается
  // в очередь и повторяется через 2с; серверу ничего не подтверждаем.
  async commit(opts = null) {
    if (this._committing) { this._commitAgain = true; return false; }
    if (this._commitT) { clearTimeout(this._commitT); this._commitT = null; }
    if (!this._pend) return true;
    const force = !!(opts && opts.force);
    const wait = this.commitMinIntervalMs - (Date.now() - this._lastCommitAt);
    if (!force && wait > 0) { this._scheduleCommit(wait); return false; } // рано — подождём остаток интервала
    this._committing = true;
    const batch = this._pend; this._pend = null;
    const requeue = (ms) => {
      const again = this._pend || { seq: 0, q: {}, ps: [], seenPend: [] }; this._pend = again;
      if (batch.seq > again.seq) again.seq = batch.seq;
      for (const [k, v] of Object.entries(batch.q)) if (!(again.q[k] >= v)) again.q[k] = v;
      again.seenPend = [...(batch.seenPend || []), ...(again.seenPend || [])];
      this._scheduleCommit(ms);
    };
    let ok = false;
    try {
      // 2.1.195 (журнал Fox 29.09: ack застыл на 196540, каждый запуск заново разбирал тысячи строк очереди): если хоть
      // одно событие так и не подтвердилось приложением, commit ждал ВЕЧНО — ack не двигался никогда. Теперь ждём не
      // дольше 20 с, дальше фиксируем порцию (события уже применены в памяти) и пишем в журнал.
      const _psAll = Promise.all(batch.ps); let _psT = null;
      const _psDone = await Promise.race([_psAll.then(() => true), new Promise((r) => { _psT = setTimeout(() => r(false), 20000); })]);
      if (_psT) clearTimeout(_psT);
      if (!_psDone) { this._psStuck = (this._psStuck || 0) + 1; this._log(`[sync] приложение не подтвердило ${batch.ps.length} событий за 20 с — фиксируем порцию (seq≤${batch.seq}), раз ${this._psStuck}`); }
      const h = this.persistHook, two = !!(h && typeof h === 'object');
      const saveMessages = two ? h.saveMessages : h, saveState = two ? h.saveState : null;
      try { if (saveMessages) await saveMessages.call(h); } catch { requeue(2000); return false; }
      // Текст на диске → фиксируем committed-курсоры (теперь их можно писать в состояние).
      const ceil = this._ackCeiling(batch.seq);
      if (ceil > (this.ackSeq || 0)) this.ackSeq = ceil;
      for (const [k, v] of Object.entries(batch.q)) if (!(this.qack[k] >= v)) this.qack[k] = v;
      this._promoteSeen(batch.seenPend);
      try { if (saveState) await saveState.call(h); } catch { requeue(2000); return false; } // состояние не легло → повтор (ack не шлём)
      ok = true;
      this._sendAck();
    } finally {
      this._lastCommitAt = Date.now();
      this._committing = false;
      if (this._commitAgain) { this._commitAgain = false; this._scheduleCommit(0); }
    }
    return ok;
  }
  // Ack серверу (fire-and-forget, дедуп по значению; повтор — со следующим commit). Старый сервер
  // отвечает 404 → больше не шлём (гарантия тогда локальная: since=ackSeq + seen + окно ратчета).
  _sendAck() {
    if (!this.deviceId || !this.persistHook || this._noAck) return;
    const seq = this.ackSeq || 0, q = { ...this.qack };
    const sig = JSON.stringify([seq, q]); if (sig === this._ackSentSig) return;
    this._post('/_prizrak/client/v1/ack', { device: this.deviceId, seq, q })
      .then(() => { this._ackSentSig = sig; })
      .catch((e) => { if (/: 404$/.test(String(e && e.message))) this._noAck = true; });
  }
  // ack-режим: есть устройство И хост подключил persistHook (иначе — легаси-семантика since=cursor).
  _ackMode() { return !!(this.deviceId && this.persistHook); }
  _sinceForConnect() { return (this._ackMode() && this.ackSeq != null) ? this.ackSeq : this.cursor; }
  // Учёт кадра очереди (квитанция/удаление/правка/инвайт/…): qid подтверждается после записи.
  // 2.1.66: сервер сообщил судьбу моего личного сообщения: gone (адресата нет/удалён/памятный), stale (сервер получателя
  // не отвечает больше суток, ждём), expired (так и не доставлено — срок очереди вышел).
  // 2.1.68: события наследства: invite/update/ask/waiting/ready/done/returned/removed (мне как доверенному),
  // warn/waiting/cancelled/alive-by/trustee-accepted/declined (мне как владельцу), admin-veto-open/admin-done (админам).
  _loginEvent(m) {
    if (m.type === 'oauth-site') return { kind: 'oauth-site', event: m.event || null, client_id: m.client_id || null, name: m.name || '', domain: m.domain || '' };
    return { kind: 'oauth-login', provider: m.provider || null, reqId: m.reqId || null, client: m.client || {}, scopes: Array.isArray(m.scopes) ? m.scopes : [], options: Array.isArray(m.options) ? m.options : [], expiresAt: m.expiresAt || 0, qr: !!m.qr };
  }
  _legacyEvent(m) { return { kind: 'legacy', ev: String(m.ev || ''), owner: m.owner || null, duty: m.duty || null, daysLeft: m.daysLeft || null, waitUntil: m.waitUntil || null, trustee: m.trustee || null, adminHeir: m.adminHeir || null, adminNote: m.adminNote || null, why: m.why || null, at: m.at || Date.now() }; }
  _dlvEvent(m) {
    const st = ['gone', 'stale', 'expired'].includes(m.state) ? m.state : 'stale';
    if (st === 'gone' && m.peer && PrizrakClient.GONE_CODES.includes(m.code)) this._peerStateSet(m.peer, { state: m.code });
    return { kind: 'delivery-status', peer: m.peer || null, msgIds: Array.isArray(m.msgIds) ? m.msgIds.slice(0, 500) : [], state: st, code: m.code || null, at: m.at || null };
  }
  _trackQ(kind, m, p) { this._track({ qkind: kind, qid: Number(m && m.qid) || 0, p }); }
  // Приём декодированного события из realtime-пайплайна: транзиентно недешифрованную
  // личку буферизуем и ретраим (MD8-2), успех — чистим буфер по msgId и выдаём.
  // Служебные сигналы пересборки сессии (rekey/hs) на ДОГОНЕ или устаревшие (>2 мин): не обрабатываем
  // по одному — их могут быть десятки от вернувшихся устройств собеседников за ночь, и каждый = запрос
  // списка устройств + снос сессий + рукопожатие ×N + повторы. Схлопываем ПО ПИРУ и выдаём один
  // объединённый сигнал после догона (_flushSvc). Это и был «старт 20с и вылет».
  _deferSvc(d) {
    const peer = d.from; if (!peer) return;
    this._svcDefer ||= new Map();
    const cur = this._svcDefer.get(peer) || { kind: 'hs', from: peer, fromDevice: d.fromDevice || null, want: new Set() };
    if (d.kind === 'rekey') cur.kind = 'rekey';
    for (const id of (d.want || [])) cur.want.add(id);
    this._svcDefer.set(peer, cur);
    if (this._caughtUp) this._scheduleSvcFlush(1500);
  }
  _scheduleSvcFlush(ms) {
    if (this._svcT) return;
    this._svcT = setTimeout(() => { this._svcT = null; this._flushSvc(); }, ms);
    if (this._svcT && this._svcT.unref) this._svcT.unref();
  }
  _flushSvc() {
    if (!this._svcDefer || !this._svcDefer.size) return;
    const [peer, cur] = this._svcDefer.entries().next().value; this._svcDefer.delete(peer);
    try { this._emit({ from: peer, fromDevice: cur.fromDevice, kind: cur.kind, want: [...cur.want].slice(0, 100), _coalesced: true }); } catch {}
    if (this._svcDefer.size) this._scheduleSvcFlush(2500); // следующий пир — с паузой, не всё разом
  }
  _ingest(d) {
    if (!d) return null;
    if (d._ignore) return null;
    if ((d.kind === 'rekey' || d.kind === 'hs') && !d._coalesced && d.from !== this.userId) {
      const stale = d.at && (Date.now() - d.at) > 120000;
      if (!this._caughtUp || stale || (this._svcDefer && this._svcDefer.size)) { this._deferSvc(d); return null; }
    }
    // 2.1.121: групповые (ratchet) тоже в буфер: не вышло за грейс → пересборка сессии с устройством отправителя
    // + просьба повторить именно этот msgId (раньше группы сразу получали вечный «замок»).
    if (d.error && d._env && d.msgId && (!d.roomId || d._ek || d._ekBad || d.error !== 'history-quiet')) { this._bufferUndecrypt(d.msgId, d._env, d.kind === 'edit' ? { kind: 'edit' } : null, d.seq || 0, d.at || null); return undefined; } // undefined = отложено (в буфере); EK — и групповые
    if (d.msgId) this._clearUndecrypt(d.msgId);
    return this._emit(d);
  }
  // MD8-2: не показывать плашку «не удалось расшифровать» сразу — держим конверт и
  // повторяем дешифровку, пока сессия устаканивается / придёт resend. Плашку — только
  // если и после грейса не вышло. Дедуп по msgId: удачный resend снимает буфер.
  _bufferUndecrypt(msgId, env, extra, seq = 0, at = null) {
    if (!this._undec) this._undec = new Map();
    const cur = this._undec.get(msgId);
    if (cur) { cur.env = env; cur.extra = extra; if (seq > (cur.seq || 0)) cur.seq = seq; if (at && !cur.srvAt) cur.srvAt = at; return; }
    // Потолок буфера нерасшифрованных: на свежей установке (нет старых ключей) прилетают
    // тысячи неподдающихся конвертов; без предела буфер и ретрай-цикл раздуваются → OOM.
    // Переполнение — сразу показываем «замок», без бесконечных ретраев.
    if (env && (env.ek || env.kind === 'ek-share') && this._undec.size >= 200) { this._ekPend(env, seq); this._track({ seq }); return; } // EK: буфер полон → сразу в durable-очередь
    if (this._undec.size >= 200) {
      try { const d0 = this._decodeEnvelope(env, true); const ev = extra && extra.kind ? { ...d0, ...extra } : d0; ev.seq = seq || ev.seq; this._track({ seq, p: this._emit(ev) }); } catch {}
      return;
    }
    this._undec.set(msgId, { env, extra, at: Date.now(), srvAt: at || null, tries: 0, catchup: !this._caughtUp, seq, lastSig: this._sessSig(env) });
    if (!this._undecT) { this._undecT = setInterval(() => this._retryUndecrypt(), 2000); if (this._undecT.unref) this._undecT.unref(); }
  }
  // Отпечаток сессии к адресу отправителя: ретраить расшифровку имеет смысл ТОЛЬКО если сессия изменилась
  // (пришло рукопожатие/новый DH). Иначе каждый ретрай = до 1000 HMAC-выводов пропущенных ключей
  // (_skipMessageKeys) + откат — ×200 конвертов ×каждые 2с = JS-поток стоит («в чаты не войти»).
  _sessSig(env) {
    if (env && env.ek && env.ek.id) return 'ek:' + (this._ekPeerKey(env.from, env.ek.id, env.to || null) ? 1 : 0);
    if (env && env.kind === 'ek-share') return 'eks:' + (this._ekSenderIk(env.from, env.fromDevice || null) ? 1 : 0);
    const addr = env && env.fromDevice ? `${env.from}|${env.fromDevice}` : (env && env.from);
    const sess = addr && this.sessions.get(addr); if (!sess) return 'none';
    const dh = sess.DHr ? (sess.DHr[0] * 256 + sess.DHr[1]) : -1;
    return `${sess.Nr}:${sess.Ns}:${dh}:${sess.skipped ? sess.skipped.size : 0}`;
  }
  _retryUndecrypt() {
    if (!this._undec) return;
    const now = Date.now();
    let budget = 40; // не больше 40 попыток за тик — UI дышит
    for (const [msgId, it] of this._undec) {
      const sig = this._sessSig(it.env);
      const giveUp = now - it.at > 9000 || it.tries >= 4;
      if (!giveUp && it.lastSig === sig) { it.tries++; continue; } // сессия не менялась — пробовать бессмысленно
      if (!giveUp && budget-- <= 0) continue;
      it.lastSig = sig;
      const d = this._decodeEnvelope(it.env, true); // ретрай без re-establish: hs уже ушёл, не затираем свежую сессию
      if (d && !d.error) {
        this._undec.delete(msgId);
        const ev = it.extra && it.extra.kind ? { ...d, ...it.extra } : d;
        if (it.catchup) ev._catchup = true;
        ev.seq = it.seq || ev.seq; if (it.srvAt && !ev.at) ev.at = it.srvAt;
        this._markSeen(it.env);
        this._track({ seq: it.seq || 0, p: this._emit(ev) });
        this._maybeAck(d);
      } else if (giveUp && it.env && (it.env.ek || it.env.kind === 'ek-share')) {
        // EK: нет ключа — конверт НЕ теряем: в durable-очередь, ключ запрошен, придёт — расшифруем.
        this._undec.delete(msgId);
        this._ekPend(it.env, it.seq || 0, it.srvAt || null);
        this._track({ seq: it.seq || 0 }); // конверт у нас (в состоянии) → серверу можно подтвердить
      } else if (giveUp) {
        this._undec.delete(msgId);
        // Авто-починка: не расшифровали за грейс → ПРИНУДИТЕЛЬНО пересобираем сессию с этим
        // устройством (в обход анти-тросл-гейта); дальше тай-брейк сводит стороны к одной сессии.
        // msgId запоминаем — попросим повторить при пересборке (server redeliver).
        try { const en = it.env; if (en && en.from && en.from !== this.userId) { this._noteLost(en.from, msgId); if (this._reest) delete this._reest[this._addr(en.from, en.fromDevice)]; this._maybeReestablish(en.from, en.fromDevice, null); } } catch {}
        const ev = it.extra && it.extra.kind ? { ...d, ...it.extra } : d; // сдаёмся → плашка
        if (it.catchup) ev._catchup = true;
        ev.seq = it.seq || ev.seq;
        this._track({ seq: it.seq || 0, p: this._emit(ev) }); // плашка показана → подтверждаем (повтор не поможет: сессии нет)
      } else { it.tries++; }
    }
    if (this._undec.size === 0 && this._undecT) { clearInterval(this._undecT); this._undecT = null; }
  }
  _clearUndecrypt(msgId) {
    if (this._undec && this._undec.has(msgId)) this._undec.delete(msgId);
    if (this._undec && this._undec.size === 0 && this._undecT) { clearInterval(this._undecT); this._undecT = null; }
  }
  async receive() {
    const data = await this._get(`/_prizrak/client/v1/inbox?since=${this.cursor}&limit=400${this.deviceId ? `&device=${encodeURIComponent(this.deviceId)}` : ''}${this._ackMode() ? '&ack=1' : ''}`);
    const out = [];
    let _rn = 0;
    // Порционно: за один слив обрабатываем не более BATCH конвертов, курсор двигаем ТОЛЬКО
    // на обработанные — остальное подтянется следующим тиком. Так огромная очередь на
    // свежей установке (курсор=0) сливается кусками, память между тиками собирается GC, и
    // приложение не захлёбывается (иначе OOM/краш ещё до PIN).
    const BATCH = 300;
    const _all = data.messages || [];
    const _slice = _all.length > BATCH ? _all.slice(0, BATCH) : _all;
    // EK: для ek-share нужен IK устройства отправителя из реестра — подтянем заранее (HTTP-клиенты без realtime).
    try {
      const need = new Map();
      for (const m of _slice) { const e = m.envelope; if (e && e.kind === 'ek-share' && e.from !== this.userId && !this._ekSenderIk(e.from, e.fromDevice || null)) need.set(e.from + '|' + (e.fromDevice || ''), e); }
      for (const e of need.values()) { try { if (e.fromDevice) await this.deviceList(e.from, { maxAgeMs: 0 }); else { const b = await this.fetchBundle(e.from); (this._bundleCache ||= new Map()).set(e.from, b); } } catch {} }
    } catch {}
    const _mix = new Map(), _src = new Map(); let _dups = 0; // 2.1.195: состав очереди — в журнал (кто и чем заваливает)
    for (const m of _slice) { if (m.seq > this.cursor) this.cursor = m.seq;
      if (this._isSeen(m.envelope)) { _dups++; out.push({ kind: 'dup', seq: m.seq, _ignore: true, _seq: m.seq }); continue; } // повтор (at-least-once) — записан ранее
      const d = this._decodeEnvelope(m.envelope); d.at = m.at || null; if (!d.error) this._markSeen(m.envelope);
      try { const k = d.error ? 'error' : (d.kind === 'sync' || d.kind === 'self' ? (d.t || d.kind) : (d.kind || '?')) + (d.t && d.kind !== d.t ? ':' + d.t : ''); _mix.set(k, (_mix.get(k) || 0) + 1); const e = m.envelope || {}; const src = (e.from === this.userId ? 'я' : 'другие') + (e.fromDevice ? '/' + String(e.fromDevice).slice(0, 12) : ''); _src.set(src, (_src.get(src) || 0) + 1); } catch {}
      out.push(d.error ? { ...d, _env: m.envelope, seq: m.seq } : { ...d, seq: m.seq }); this._maybeAck(d);
      if ((++_rn % 25) === 0) await new Promise((r) => setTimeout(r, 0)); }
    if (_all.length > BATCH) this._moreInbox = true; else this._moreInbox = false;
    if (_all.length) this._log(`[sync] inbox по HTTP: ${_all.length} строк (обработано ${_slice.length}), cursor→${this.cursor}${this._moreInbox ? ', есть ещё' : ''}`);
    if (_slice.length >= 100) { const top = (mp) => [...mp.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, v]) => `${k}×${v}`).join(' '); this._log(`[sync] состав: ${top(_mix)}${_dups ? ` повторы×${_dups}` : ''} · от: ${top(_src)}`); }
    for (const r of (data.receipts || [])) { out.push({ kind: 'receipt', from: r.from, msgIds: r.msgIds, status: r.status, at: r.at || null, ...(r.dev ? { dev: r.dev } : {}), _q: ['receipt', r.qid] }); this._fanoutReceipt(r.from, r.msgIds, r.status, r.at); }
    for (const d of (data.deletions || [])) out.push({ kind: 'delete', msgId: d.msgId, roomId: d.roomId || null, _q: ['deletion', d.qid] });
    for (const p of (data.convPurges || [])) out.push({ kind: 'conv-purge', peer: p.peer || null, msgIds: p.msgIds || [], mediaIds: p.mediaIds || [], at: p.at || 0, seq: p.seq || 0, self: !!p.self, _q: ['convpurge', p.qid] });
    for (const e of (data.edits || [])) { const d = this._decodeEnvelope(e.envelope); out.push(d.error ? { ...d, kind: 'edit', _env: e.envelope, _q: ['edit', e.qid] } : { ...d, kind: 'edit', _q: ['edit', e.qid] }); }
    for (const room of (data.invites || [])) { const qid = room.qid; const r = { ...room }; delete r.qid; out.push({ kind: 'invited', room: r, _q: ['invite', qid] }); }
    for (const d of (data.dlv || [])) out.push({ ...this._dlvEvent(d), _q: ['dlv', d.qid] });
    for (const d of (data.legacy || [])) out.push({ ...this._legacyEvent(d), _q: ['legacy', d.qid] });
    for (const d of (data.login || [])) out.push({ ...this._loginEvent(d), _q: ['login', d.qid] });
    return out;
  }
  /** История комнаты (или вся) начиная с seq. Для отрисовки при открытии. */
  async getHistory(roomId = null, since = 0) {
    const q = roomId ? `?roomId=${encodeURIComponent(roomId)}&since=${since}` : `?since=${since}`;
    const { messages } = await this._get('/_prizrak/client/v1/history' + q);
    return messages.map((m) => ({ seq: m.seq, ...this._decodeEnvelope(m.envelope, false, { history: true }) }));
  }
  // Догрузка старого по скроллу вверх: глобально по аккаунту, seq<before, новые→старые.
  // Расшифровываем (на живой установке ключи есть — старое читается; на свежей — 🔒 до
  // восстановления из ghost-бэкапа). Клиент раскидывает по чатам сам.
  // opts.quiet (2.1.151): «тихое» чтение старой истории (догрузка вниз). Без побочных эффектов: не шлём
  // ek-request за неизвестными старыми ключами, не пересобираем и НЕ ТРОГАЕМ ratchet-сессии (старый handshake
  // из истории раньше мог подменить живую сессию), не отвечаем на старые ek-request/rekey. Не расшифровалось —
  // строка просто пропускается. Без этого глубокая догрузка 2.1.149 устраивала шторм запросов ключей и
  // пересборок сессий — телефон «постоянно что-то делал» и отвечал на тапы с задержкой в секунды.
  async getHistoryBefore(beforeSeq, limit = 40, opts = null) {
    const quiet = !!(opts && opts.quiet);
    // 2.1.57: opts.roomId — листать одну группу (сервер отдаёт её строки + своё отправленное). Старый сервер
    // параметр игнорирует и отдаёт общую ленту — приложение всё равно отбирает строки чата само.
    const dev = (this.deviceId ? `&device=${encodeURIComponent(this.deviceId)}` : '') + (opts && opts.roomId ? `&roomId=${encodeURIComponent(opts.roomId)}` : '');
    const bef = beforeSeq > 0 ? Math.max(1, Math.floor(beforeSeq)) : 999999999; // 0 → с самого свежего
    const { messages } = await this._get(`/_prizrak/client/v1/history?before=${bef}&limit=${limit}${dev}`);
    return (messages || []).map((m) => { const d = { seq: m.seq, at: m.at, ...this._decodeEnvelope(m.envelope, quiet, { history: true, quiet }) }; if (this.isPurgedEvent(d)) d._ignore = true; return d; }); // PURGE 2.0: стёртое не отдаём
  }
  // Волна 1 (26.09): страница ОДНОГО чата вокруг точки (сервер ≥2.1.69). peer — личка, roomId — комната;
  // before/after — seq, around — seq или msgId (прыжок к закрепу/цитате/поиску: одна страница, а не вся история).
  // Ответ: {rows (по seq ↑, расшифрованные, «тихо»), oldest, newest, found, seq, head}. Старый сервер без peer/around
  // игнорирует параметры и отдаёт общую ленту — тогда rows фильтрует хост, а oldest/newest = undefined.
  async getHistoryPage({ peer = null, roomId = null, before = 0, after = 0, around = null, limit = 40, lb = 20, la = 20, quiet = true } = {}) {
    const qs = new URLSearchParams();
    if (roomId) qs.set('roomId', roomId); else if (peer) qs.set('peer', peer);
    const modern = (around != null && around !== '') || after > 0;
    if (around != null && around !== '') { qs.set('around', String(around)); qs.set('lb', String(lb)); qs.set('la', String(la)); }
    else if (after > 0) { qs.set('after', String(Math.floor(after))); }
    // before= ставим ВСЕГДА: старый сервер (<2.1.69) не знает peer/around/after и без before отдал бы ВСЮ ленту с нуля;
    // с before он вернёт свежую страницу (ограниченную), а по отсутствию oldest/newest мы поймём, что сервер старый.
    qs.set('before', String(modern ? 999999999 : (before > 0 ? Math.max(1, Math.floor(before)) : 999999999))); qs.set('limit', String(limit));
    if (this.deviceId) qs.set('device', this.deviceId);
    const d = await this._get(`/_prizrak/client/v1/history?${qs.toString()}`);
    const legacy = d.oldest == null;
    if (legacy && modern) return { rows: [], oldest: undefined, newest: undefined, found: false, seq: 0, head: 0, legacy: true }; // старый сервер: around/after не умеет
    const rows = (d.messages || []).map((m) => { const x = { seq: m.seq, at: m.at, ...this._decodeEnvelope(m.envelope, quiet, { history: true, quiet }) }; if (this.isPurgedEvent(x)) x._ignore = true; return x; });
    return { rows, oldest: d.oldest, newest: d.newest, found: d.found, seq: d.seq || 0, head: d.head || 0, legacy };
  }
  // account_data: мои настройки (имена/аватары/папки/ретеншн) одним блобом. Чистый возврат
  // на входе вместо реконструкции из истории. Мягкая деградация: старый сервер → null.
  async getSelfSettings() { try { const d = await this._get('/_prizrak/client/v1/self/settings'); return (d && d.settings) || null; } catch { return null; } }
  async putSelfSettings(settings) { try { const s2 = { ...(settings || {}) }; const b = this._ekBackupBlob(); if (b) s2.ekBackup = b; await this._post('/_prizrak/client/v1/self/settings', { settings: s2 }); return true; } catch { return false; } }
  // Свежий вход (курсор ещё 0): не глотаем весь бэклог как «очередь». Узнаём head, грузим
  // свежее окно (последние N) и ставим cursor=head — дальше приходит только новое. Старый
  // сервер без head → тихо возвращаемся к прежнему поведению (страховка: потолок WS-догона).
  async _freshLoginInit() {
    if (!this._purgesLoaded) { this._purgesLoaded = true; try { await this.loadPurges(); } catch {} try { await this.loadDmRetention(); } catch {} } // PURGE 2.0: метки стёртых чатов — до любого догона; + общий срок автоудаления
    if (this._freshDone || (this.cursor || 0) > 0) return;
    this._freshDone = true;
    const dev = this.deviceId ? `&device=${encodeURIComponent(this.deviceId)}` : '';
    try {
      const d = await this._get(`/_prizrak/client/v1/inbox?since=0&limit=1${dev}`);
      if (!d || typeof d.head !== 'number' || d.head <= 0) return;
      try {
        const recent = await this.getHistoryBefore(d.head + 1, 60);
        recent.sort((a, b) => (a.seq || 0) - (b.seq || 0));
        for (const x of recent) if (x && !x._ignore && this._onEvent) this._track({ p: this._emit({ ...x, _catchup: true }) }); // через commit → текст ляжет на диск
      } catch {}
      this.cursor = d.head; if (this.ackSeq == null || d.head > this.ackSeq) this.ackSeq = d.head;
      this._log(`[sync] свежий вход: голова ленты ${d.head}, cursor/ack = ${d.head}`);
    } catch {}
  }

  // ── Верификация контактов (защита от MITM) ────────────────────────────────
  async getSafetyNumber(userId) {
    if (userId === this.userId) return { userId, fingerprint: this.identity.fingerprint, self: true };
    const bundle = await this._get(`/_prizrak/client/v1/bundle?userId=${encodeURIComponent(userId)}`); // без закрепления: показать и НОВЫЙ код
    return { userId, fingerprint: fingerprintOf(bundle.pgpPublicKey), pinned: (this.pins && this.pins[userId]) || null };
  }
  async markVerified(userId) { const b = await this._get(`/_prizrak/client/v1/bundle?userId=${encodeURIComponent(userId)}`); const fingerprint = fingerprintOf(b.pgpPublicKey); this.verified[userId] = fingerprint; this.pins[userId] = fingerprint; return fingerprint; }
  unverify(userId) { delete this.verified[userId]; }
  /** 'verified' | 'unverified' | 'changed' (ключ собеседника сменился — тревога). */
  async verificationStatus(userId) {
    const { fingerprint } = await this.getSafetyNumber(userId);
    if (!this.verified[userId]) return { status: 'unverified', fingerprint };
    return { status: this.verified[userId] === fingerprint ? 'verified' : 'changed', fingerprint };
  }
  async contactShare(userId) { return this._get(`/_prizrak/client/v1/contact/share?userId=${encodeURIComponent(userId || this.userId)}`); }

  // ── Конфиденциальность (чёрный список, «Группы и каналы», «Звонки») ────────
  async getPrivacy() { const d = await this._get('/_prizrak/client/v1/privacy'); const pv = d.privacy || { blocked: [], groups: 'all', groupsAllow: [], calls: 'all', callsAllow: [] }; this._noteMediaPriv(pv); return pv; }
  async setPrivacy(privacy) { const d = await this._post('/_prizrak/client/v1/privacy', { privacy }); this._noteMediaPriv(d.privacy || privacy); return d.privacy; }
  // ── 2.1.65 (Fox 25.09): запрет приёма медиа в ЛИЧНЫХ сообщениях ────────────────────────────────
  // Типы: voice (голосовые), photo (фото), video (видео и кружочки), file (прочие файлы).
  // Получатель: privacy.mediaDeny {voice,photo,video,file} + mediaAllow [userId] — кому можно всегда.
  // Отправитель спрашивает сервер получателя ДО загрузки (media-policy) и объясняет отказ.
  // Получатель сам не качает запрещённое (от старых клиентов) — событие 'media-refused' вместо вложения.
  static attMediaKind(att) {
    if (!att) return 'file';
    if (att.voice) return 'voice';
    if (att.videoNote) return 'video';
    const m = String(att.mime || '').toLowerCase();
    if (m.startsWith('image/')) return 'photo';
    if (m.startsWith('video/')) return 'video';
    return 'file';
  }
  static mediaKindWordRu(k) { return { voice: 'голосовые', photo: 'фото', video: 'видео', file: 'файлы' }[k] || 'такие вложения'; }
  _noteMediaPriv(pv) {
    if (!pv || typeof pv !== 'object') return;
    const deny = {}; for (const k of ['voice', 'photo', 'video', 'file']) deny[k] = !!(pv.mediaDeny && pv.mediaDeny[k]);
    this._mediaPriv = { deny, allow: Array.isArray(pv.mediaAllow) ? pv.mediaAllow.slice(0, 500) : [] };
  }
  /** Я не принимаю такое вложение от from? (только личка, не свои устройства) */
  mediaRefused(from, att) {
    const p = this._mediaPriv; if (!p || !from || from === this.userId) return false;
    const k = PrizrakClient.attMediaKind(att);
    return !!p.deny[k] && !p.allow.includes(from);
  }
  /** Что мне можно прислать peer: {voice,photo,video,file} или null (неизвестно — не мешаем). Кэш 30 с. */
  // 2.1.150 (Fox 28.09): превью ссылки/картинки строит МОЙ homeserver (сервер ≥ 2.1.71), приложение на чужие сайты не
  // ходит. Ответ — готовая карточка {url, site, title, desc, image?, kind?} или null; старый сервер (404) → null.
  async linkPreview(url) {
    if (this._linkPreviewOff) return null;
    try { const d = await this._get(`/_prizrak/client/v1/link-preview?url=${encodeURIComponent(String(url || ''))}`, 'app'); return (d && d.preview) || null; }
    catch (e) { if (e && e.status === 404) this._linkPreviewOff = true; return null; }
  }
  async mediaPolicy(peer, { fresh = false } = {}) {
    if (!peer || peer === this.userId || PrizrakClient.isRoomId(peer)) return null;
    this._mpCache = this._mpCache || new Map();
    const c = this._mpCache.get(peer);
    if (!fresh && c && Date.now() - c.at < 30000) return c.allow;
    let allow = null;
    try { const d = await this._get(`/_prizrak/client/v1/media-policy?userId=${encodeURIComponent(peer)}`); allow = d && d.allow ? d.allow : null; } catch { allow = null; } // старый сервер (нет маршрута) — неизвестно
    this._mpCache.set(peer, { at: Date.now(), allow });
    return allow;
  }
  /** Бросает ошибку с code='media-blocked', если peer не принимает этот тип вложений. */
  async assertMediaAllowed(peer, att) {
    const allow = await this.mediaPolicy(peer);
    const k = PrizrakClient.attMediaKind(att);
    if (allow && allow[k] === false) {
      const e = new Error(`Собеседник не принимает ${PrizrakClient.mediaKindWordRu(k)} в личных сообщениях`);
      e.code = 'media-blocked'; e.kind = k; throw e;
    }
  }

  // ── Профили и аватары ─────────────────────────────────────────────────────
  async getProfile(userId) { return this._get(`/_prizrak/client/v1/profile?userId=${encodeURIComponent(userId)}`); }
  async setProfile(fields) { return this._post('/_prizrak/client/v1/profile', fields); }
  async setRoomProfile(roomId, fields) { return this._post('/_prizrak/client/v1/rooms/profile', { roomId, ...fields }); }
  /** Настройки группы: {privacy, perms, permExceptions, slowModeSec, historyVisible}. */
  async setRoomSettings(roomId, settings) {
    const r = await this._post('/_prizrak/client/v1/rooms/settings', { roomId, settings });
    // Канал стал частным: прежний ключ знал сервер — выпускаем новый и раздаём только подписчикам (К5).
    try { if (settings && settings.privacy === 'private' && r && r.type === 'channel') await this.rotateChannel(roomId); } catch {}
    return r;
  }
  /** G5: поиск публичных групп по подстроке (через свой сервер → реестр). */
  async searchGroups(q) { const d = await this._get(`/_prizrak/client/v1/groups/search?q=${encodeURIComponent(q)}`); return d.results || []; }
  async roomShare(roomId) { return this._get(`/_prizrak/client/v1/rooms/share?roomId=${encodeURIComponent(roomId)}`); }
  /** Диагностика доставки канала/группы (владелец/админ): до кого сервер достаёт. */
  async roomDiag(roomId) { return this._get(`/_prizrak/client/v1/rooms/diag?roomId=${encodeURIComponent(roomId)}`); }
  /** Превью комнаты по ссылке-приглашению (до вступления): { id, type, name, members, privacy } или null. */
  async previewByLink(link) {
    const { roomId, name } = parseJoinLink(link);
    let r = null; try { r = await this.getRoom(roomId); } catch {}
    if (!r) return name ? { id: roomId, name, type: 'group' } : null;
    const cnt = r.type === 'channel' ? (r.subscribers || []).length : (r.members || []).length;
    return { id: r.id, type: r.type, name: displayRoomName(r), description: r.description || '', members: cnt, privacy: r.privacy };
  }
  /** Принимает и https://…/?join=<id>, и prizrak://join/<id>, и join/<id>. */
  async joinByLink(link) {
    const { roomId: id } = parseJoinLink(link);
    try { const r = await this.join(id); if (r && looksLikeRoomId(r.name)) r.name = displayRoomName(r); return r; }
    catch (e) {
      const dom = (id.split(':')[1] || '').trim(), myDom = (this.userId.split(':')[1] || '').trim();
      if (dom && myDom && dom !== myDom) throw new Error(`Эта комната на сервере «${dom}». Присоединяться пока можно только к комнатам своего сервера («${myDom}»).`);
      throw e;
    }
  }

  // ── Ретеншн и админ-хранилище ────────────────────────────────────────────
  async setRoomRetention(roomId, retention) { return this._post('/_prizrak/client/v1/rooms/retention', { roomId, retention }); }
  async adminStorage() { return this._get('/_prizrak/client/v1/admin/storage'); }
  /** 21.09: панель администратора — сведения о сервере, принудительное обновление, зеркало обновлений. */
  async adminInfo() { return this._get('/_prizrak/client/v1/admin/info'); }
  async adminSetCluster(opts) { return this._post('/_prizrak/client/v1/admin/cluster', opts || {}); }   // удалённая настройка кластера админом (мобила/десктоп)
  async adminClusterDnsPeers() { return this._get('/_prizrak/client/v1/admin/cluster/dns-peers'); }   // подтянуть IP-ноды из A-записей домена
  async adminUpdateCheck() { return this._post('/_prizrak/client/v1/admin/update-check', {}); }
  async adminSetUpdateMirror(mirror) { return this._post('/_prizrak/client/v1/admin/update-mirror', { mirror }); }
  async adminSetUdp(opts) { return this._post('/_prizrak/client/v1/admin/udp', opts || {}); }   // 2.1.25: адрес UDP для звонков
  /** 21.09: холодное хранилище (Prizrak-Drive за homeserver'ом) и свои диски сервера. */
  async adminTier() { return this._get('/_prizrak/client/v1/admin/tier'); }
  async adminSetTier(o) { return this._post('/_prizrak/client/v1/admin/tier', o || {}); }
  async adminTierRun() { return this._post('/_prizrak/client/v1/admin/tier/run', {}); }
  async adminDrives() { return this._get('/_prizrak/client/v1/admin/drives'); }
  async adminDriveAdd(id, label) { return this._post('/_prizrak/client/v1/admin/drives', { add: { id, label } }); }
  async adminDriveRemove(id) { return this._post('/_prizrak/client/v1/admin/drives', { remove: id }); }
  async adminDriveCheck(id) { return this._post('/_prizrak/client/v1/admin/drives', { check: id }); }
  async adminDriveLabel(id, label) { return this._post('/_prizrak/client/v1/admin/drives', { label: { id, label } }); }
  async adminSetStorage(opts) { return this._post('/_prizrak/client/v1/admin/storage', opts); }

  // ── Real-time (WebSocket пуш, с fallback на опрос) ──────────────────────────
  // Импорт 'ws' ленивый: если пакет недоступен (напр. не попал в сборку) —
  // не падаем, а мгновенно переключаемся на HTTP-опрос. Приложение работает в
  // обоих режимах.
  // Одноразовое восстановление МОИХ настроек (имена/аватары/ретеншн/папки/прочитано) из
  // истории: служебные self-sync сообщения могли быть отброшены потолком догона, а курсор уже
  // промотан за них. Пробегаем историю с нуля, но берём ТОЛЬКО self-sync (их мало, они лёгкие —
  // симметричный ключ), тяжёлый поток чужих сообщений полностью пропускаем. Курсор НЕ трогаем.
  async _resyncSelfSettings() {
    if (this._selfResynced) return; this._selfResynced = true;
    try {
      const data = await this._get(`/_prizrak/client/v1/inbox?since=0&self=1${this.deviceId ? `&device=${encodeURIComponent(this.deviceId)}` : ''}`);
      const list = data && data.messages ? data.messages : [];
      let n = 0;
      for (const m of list) {
        const env = m && m.envelope;
        if (!(env && env.selfsync && m.from === this.userId)) continue; // только СВОИ служебные
        try { const d = this._decodeEnvelope(env, true); if (d && !d.error && !d._ignore && this._onEvent) this._onEvent(d); } catch {}
        if ((++n % 25) === 0) await new Promise((r) => setTimeout(r, 0));
      }
    } catch {}
  }

  async connectRealtime(onEvent) {
    this._rtStop = false;
    this._onEvent = onEvent;
    this.getPrivacy().catch(() => {}); // 2.1.65: свежий запрет приёма медиа (кэш — в состоянии)
    this._cuN = 0; // счётчик обработанных за догон (жёсткий потолок против флуда бэклога)
    this._cursorFrozen = false; // 2.1.88: заморозка курсора при пропуске кадра (добор по HTTP без потерь)
    await this._freshLoginInit(); // свежий вход → cursor=head + свежее окно (без флуда бэклога)
    this._ekStart(); // EK: ключ эпохи, бэкап, ротация, повтор запросов
    this._markConnecting(); // MD8-1: окно тихого нагона бэклога
    this._reannounceDevice(); // самолечение: пере-регистрируем устройство (сервер мог быть передеплоен и потерять реестр)
    { const t = setTimeout(() => { if (!this._rtStop) this.ensureDeviceListed().catch(() => {}); }, 3000); if (t && t.unref) t.unref(); } // 2.1.151: мы в подписанном списке устройств? нет → переподписать
    this._devCache?.delete(this.userId); // сбросить кэш СВОИХ устройств — self-sync сразу увидит пере-зарегистрированное устройство (свежие ключи)
    this._startSafetyPoll(); // страховочный опрос ПОВЕРХ WS — ловит «повисшие» сообщения,
                             // если WS молча пропустил событие (федерация, спящий сокет и т.п.)
    this._dropWs(); // 2.1.120: повторный вызов не оставляет висеть прежний сокет (и его onDown)
    // ДОСТАВКА 2.0: since = ЗАПИСАННЫЙ курсор (ackSeq), не «увиденный»; ack=1 включает серверный повтор неподтверждённого.
    const wsUrl = this.baseUrl.replace(/^http/, 'ws') + `/_prizrak/ws?token=${this.token}&since=${this._sinceForConnect()}${this.deviceId ? `&device=${encodeURIComponent(this.deviceId)}` : ''}${this._ackMode() ? '&ack=1' : ''}`;
    this._log(`[sync] подключение: since=${this._sinceForConnect()} (cursor=${this.cursor || 0}, ack=${this.ackSeq == null ? '-' : this.ackSeq}) device=${this.deviceId || '-'} ack-режим=${this._ackMode() ? 1 : 0}`);
    const handleRaw = (raw) => {
      try { this.traffic.add('app', typeof raw === 'string' ? _utf8Len(raw) + 6 : (raw.byteLength || raw.length || 0) + 6, 0); } catch {} // кадр WS (+заголовок кадра)
      let m; try { m = JSON.parse(typeof raw === 'string' ? raw : raw.toString()); } catch { return; }
      if (m.type === 'account' && m.event === 'session-revoked') { if (!this._authLost) { this._authLost = true; this._rtStop = true; try { this.ws && this.ws.close(); } catch {} this._emit({ kind: 'session-revoked', at: Number(m.at) || Date.now(), reason: (m.reason === 'account-deleted' || m.reason === 'account-legacy') ? m.reason : 'device-revoked' }); } return; } // 2.1.54: это устройство отозвали с другого — выходим сразу
      if (m.type === 'peer-gone' && m.userId) { this._peerStateSet(m.userId, { state: m.state || 'user-deleted', ...(m.at ? { deletedAt: m.at } : {}) }); this._emit({ kind: 'peer-gone', userId: m.userId, state: m.state || 'user-deleted', at: Number(m.at) || Date.now() }); return; } // 2.1.67
      if (m.type === 'account') { this._emit({ kind: 'account', event: m.event, deviceId: m.deviceId || null, name: m.name || '', ...(m.deleteAt !== undefined ? { deleteAt: m.deleteAt } : {}), ...(m.info && typeof m.info === 'object' ? { info: m.info } : {}), at: Number(m.at) || Date.now() }); return; } // системные события аккаунта (новое устройство, смена пароля)
      if (m.type === 'message') {
        // НАДЁЖНОСТЬ (2.1.88): курсор seq двигаем ТОЛЬКО на реально обработанный кадр и только
        // пока он непрерывен. Потолок догона на свежем входе/большом бэклоге всё ещё нужен (иначе
        // OOM ещё до PIN), НО пропуск больше НЕ теряет: как только упёрлись в бюджет и пропускаем
        // кадр — ЗАМОРАЖИВАЕМ курсор и добираем остаток по HTTP (`receive()` пейсит и двигает
        // курсор только на обработанное, `_moreInbox` продолжает). Раньше курсор проскакивал мимо
        // пропущенного → сервер его больше не слал → потеря навсегда (главная причина «потеряшек»).
        // Self-sync (имена/аватары/ретеншн/папки) лёгкие — их не режем; но курсор на них тоже НЕ
        // двигаем, пока он заморожен (иначе перепрыгнём необработанную личку).
        const _selfmsg = m.envelope && m.envelope.selfsync && m.from === this.userId;
        if (this._isSeen(m.envelope)) { // повтор (at-least-once): уже записан → только курсор/ack
          if (!this._cursorFrozen && m.seq > this.cursor) this.cursor = m.seq;
          if (!this._cursorFrozen) this._track({ seq: m.seq });
          return;
        }
        const overBudget = !_selfmsg && !this._caughtUp && (this._cuN = (this._cuN || 0) + 1) > 200; // 200: дальше — HTTP порциями с паузами (UI дышит)
        if (overBudget) { this._cursorFrozen = true; this._kickDrain(); }
        else {
          const d = this._decodeEnvelope(m.envelope); if (d.error) d._env = m.envelope; d.seq = m.seq; d.at = m.at || null;
          if (!d.error) this._markSeen(m.envelope);
          const p = this._ingest(d); this._maybeAck(d);
          if (!this._cursorFrozen && m.seq > this.cursor) this.cursor = m.seq;
          if (p !== undefined && !this._cursorFrozen) this._track({ seq: m.seq, p }); // undefined = в буфере нерасшифрованных (ack позже)
          else if (p !== undefined) this._track({ p });
        }
      }
      else if (m.type === 'receipt') { this._trackQ('receipt', m, this._emit({ kind: 'receipt', from: m.from, msgIds: m.msgIds, status: m.status, at: m.at || null, ...(m.dev ? { dev: m.dev } : {}) })); this._fanoutReceipt(m.from, m.msgIds, m.status, m.at); }
      else if (m.type === 'ghosts') this._emit({ kind: 'ghosts', ...m });
      else if (m.type === 'ready') this._emit({ kind: 'ready' });
      else if (m.type === 'self-signal') this._onSelfSignal(m); // 2.1.150: эфемерный сигнал своего устройства
      else if (m.type === 'pong') { this._alive = true; this._hbPongSeen = true; if (m.t) this._noteRtt(Date.now() - Number(m.t)); } // волна 1: прикладной пинг (RN)
      else if (m.type === 'backlog') { if (m.more) this._kickDrain(); } // сервер отдал порцию, ещё есть → добираем по HTTP
      else if (m.type === 'delete') this._trackQ('deletion', m, this._emit({ kind: 'delete', msgId: m.msgId, roomId: m.roomId }));
      else if (m.type === 'dlv') this._trackQ('dlv', m, this._emit(this._dlvEvent(m)));
      else if (m.type === 'legacy') this._trackQ('legacy', m, this._emit(this._legacyEvent(m)));
      else if (m.type === 'oauth-login' || m.type === 'oauth-site') this._trackQ('login', m, this._emit(this._loginEvent(m)));
      else if (m.type === 'conv-purge') this._trackQ('convpurge', m, this._emit({ kind: 'conv-purge', peer: m.peer || null, msgIds: m.msgIds || [], mediaIds: m.mediaIds || [], at: m.at || 0, seq: m.seq || 0, self: !!m.self }));
      else if (m.type === 'edit') {
        const overBudget = !this._caughtUp && (this._cuN = (this._cuN || 0) + 1) > 200;
        if (overBudget) { this._cursorFrozen = true; this._kickDrain(); }
        else { const d = this._decodeEnvelope(m.envelope); if (d.error) d._env = m.envelope; const p = this._ingest({ ...d, kind: 'edit' });
          if (!this._cursorFrozen && m.seq > this.cursor) this.cursor = m.seq;
          if (p !== undefined) this._trackQ('edit', m, p); } }
      else if (m.type === 'channel-edit') { this._handleChannelPost(m.roomId, m.post, (d) => this._emit({ ...d, kind: 'edit', roomId: m.roomId })); }
      else if (m.type === 'role') this._emit({ kind: 'role', roomId: m.roomId, role: m.role });
      else if (m.type === 'owner') this._emit({ kind: 'owner', roomId: m.roomId });
      else if (m.type === 'kicked') this._emit({ kind: 'kicked', roomId: m.roomId });
      else if (m.type === 'invited') this._trackQ('invite', m, this._emit({ kind: 'invited', room: m.room }));
      else if (m.type === 'room-pruned' && m.roomId) { this._emit({ kind: 'room-pruned', roomId: m.roomId, upTo: Number(m.upTo) || 0, before: Number(m.before) || 0, msgIds: Array.isArray(m.msgIds) ? m.msgIds : null }); } // 2.1.81 (G1): журнал комнаты подрезан по сроку автоудаления
      else if (m.type === 'room-settings') { try { if (m.room) { this._noteSecRoom(m.room); if (this._secRooms && this._secRooms.has(m.roomId)) this._secHealSoon(m.roomId); } } catch {} this._emit({ kind: 'room-settings', roomId: m.roomId, room: m.room }); }
      else if (m.type === 'group-lock-req') this._emit({ kind: 'group-lock-req', roomId: m.roomId, from: m.from, appPw: !!m.appPw }); // 2.1.80
      else if (m.type === 'group-lock-reset') this._emit({ kind: 'group-lock-reset', roomId: m.roomId, seq: Number(m.seq) || 0, by: m.by || null }); // 2.1.80
      else if (m.type === 'channel-post') { this._handleChannelPost(m.roomId, m.post, (d) => this._emit(d)); }
      else if (m.type === 'channel-comment' || m.type === 'channel-comment-edit') { // 2.1.83: комментарии к постам
        (async () => { try { await this.ensureChannelKeys(m.roomId); const d = await this._openComment(m.roomId, m.thread, m.post || {}); if (d) this._emit({ ...d, kind: m.type === 'channel-comment' ? 'comment' : 'comment-edit', ckind: d.kind, roomId: m.roomId, thread: m.thread, ...(m.count != null ? { count: m.count } : {}) }); } catch {} })();
      }
      else if (m.type === 'channel-comment-del') { this._emit({ kind: 'comment-del', roomId: m.roomId, thread: m.thread, msgId: m.msgId, count: m.count }); }
      else if (m.type === 'channel-reaction') this._emit({ kind: 'channel-reaction', roomId: m.roomId, msgId: m.msgId, counts: m.counts, paid: m.paid });
      else if (m.type === 'channel-keyreq') { this._trackQ('keyReq', m, (m.from ? this.grantKeysTo(m.roomId, m.from).then((n) => { if (!n) return this.isGkRoom(m.roomId) ? this.gkHeal(m.roomId) : this.resyncChannelKeys(m.roomId); }) : this.resyncChannelKeys(m.roomId)).catch((e) => { try { this._log && this._log(`[gk] запрос ключа ${m.roomId} от ${m.from}: ${(e && e.message) || e}`); } catch {} })); }
      else if (m.type === 'channel-keys-granted' && m.roomId && m.sec) { this.ensureSecKeys(m.roomId, m.sec, true).then(() => this._emit({ kind: 'gk-key', roomId: m.roomId, sec: m.sec })).catch(() => {}); } // 2.1.80: ключ подпапки пришёл
      else if (m.type === 'channel-keys-granted' && m.roomId) { this._gkRooms && this._gkRooms.add(m.roomId); this.ensureChannelKeys(m.roomId).then(() => this._emit({ kind: 'gk-key', roomId: m.roomId })).catch(() => {}); } // 2.1.77: ключ группы пришёл — приложение догоняет журнал // подписчику не хватает ключа — раздаём (00G: в группе — только ему)
    };
    const _gkKick = () => { clearTimeout(this._gkHealT); this._gkHealT = setTimeout(() => { this.gkHealAll().catch(() => {}); }, 8000); if (this._gkHealT && this._gkHealT.unref) this._gkHealT.unref(); }; // 2.1.77: на связи — до-раздать ключи групп, где они у меня есть
    const onDown = () => { this._stopHeartbeat(); this._setOnline(false); if (!this._rtStop) { this._startPolling(onEvent); this._scheduleReconnect(); } };
    // 1) Нативный WebSocket (React Native / браузер): API в browser-стиле, без ping —
    //    живость обеспечивает страховочный опрос.
    const NativeWS = (typeof globalThis !== 'undefined' && typeof globalThis.WebSocket === 'function' && !globalThis.process?.versions?.node) ? globalThis.WebSocket : null;
    if (NativeWS) {
      try {
        const ws = new NativeWS(wsUrl);
        this.ws = ws; this._alive = true;
        ws.onopen = () => { this._stopFastPoll(); this._alive = true; this._startHeartbeat(); this._setOnline(true); _gkKick(); };
        ws.onmessage = (ev) => { this._alive = true; handleRaw(ev.data); };
        ws.onerror = onDown;
        ws.onclose = onDown;
        return ws;
      } catch { this._startPolling(onEvent); this._scheduleReconnect(); return null; }
    }
    // 2) Node (десктоп/сервер): пакет 'ws' с ping/pong-heartbeat.
    try {
      const mod = await import('ws');
      const WS = mod.default || mod;
      this.ws = new WS(wsUrl);
      this._alive = true;
      this.ws.on('pong', () => { this._alive = true; }); // сервер жив
      this.ws.on('open', () => { this._stopFastPoll(); this._alive = true; this._startHeartbeat(); this._setOnline(true); _gkKick(); }); // WS жив — частый fallback-опрос не нужен
      this.ws.on('message', (d) => { this._alive = true; handleRaw(d); });
      this.ws.on('error', onDown);
      this.ws.on('close', onDown);
      return this.ws;
    } catch {
      this._startPolling(onEvent); this._scheduleReconnect(); // 'ws' недоступен — опрос + попытки поднять WS
    }
  }
  // Один «слив» входящих (без гонок: параллельные вызовы не плодят дубли).
  async _drainOnce() {
    if (this._draining || this._rtStop) return;
    this._draining = true;
    try {
      const _list = await this.receive();
      let _in = 0;
      for (const m of _list) {
        const q = m._q; if (q) delete m._q;
        if (m.kind === 'dup') { this._track({ seq: m._seq }); continue; }
        const p = this._ingest(m);
        if (p === undefined && m.seq) { /* в буфере нерасшифрованных — подтвердим, когда разрешится */ }
        else this._track({ seq: m.seq || 0, qkind: q ? q[0] : null, qid: q ? Number(q[1]) || 0 : 0, p });
        if ((++_in % 25) === 0) await new Promise((r) => setTimeout(r, 0)); }
    }
    catch {} finally { this._draining = false; }
    // Если в очереди осталось ещё (бэклог рвём порциями) — продолжаем догон с небольшой
    // паузой, чтобы UI дышал. История на сервере не трогается — просто читаем её кусками.
    if (this._moreInbox && !this._rtStop) { setTimeout(() => this._drainOnce(), 200); }
    else if (this._cursorFrozen) { this._cursorFrozen = false; } // HTTP-догон опустошил очередь → курсор снова непрерывен, WS-live может двигать его дальше
  }
  // 2.1.88: пнуть HTTP-догон (когда WS-потолок пропустил кадр и заморозил курсор).
  _kickDrain() { if (!this._draining && !this._rtStop) this._drainOnce(); }
  // Медленный опрос-страховка (работает ВСЕГДА, даже при живом WS).
  _startSafetyPoll() {
    if (this._safety || this._rtStop) return;
    this._safety = setInterval(() => { this._drainOnce(); }, 15000);
  }
  // Частый опрос-fallback (пока WS не работает).
  _startPolling(onEvent) {
    if (this._onEvent !== onEvent && onEvent) this._onEvent = onEvent;
    if (this._poll || this._rtStop) return;
    this._poll = setInterval(() => { this._drainOnce(); }, 1500);
  }
  _stopFastPoll() { if (this._poll) { clearInterval(this._poll); this._poll = null; } }
  // Heartbeat: раз в 20 сек шлём ping. Если к следующему тику НЕ пришёл pong —
  // соединение «зомби» (Mac уснул, сеть моргнула, close не прилетел) → рвём и
  // переподключаемся, восстанавливая живой приём (сообщения, входящие звонки).
  // Волна 1 (26.09): один heartbeat для обоих транспортов. Node — протокольный ping; React Native (ws.ping нет) —
  // прикладной {type:'ping'} (сервер ≥2.1.69 отвечает pong; старый сервер молчит — тогда живость по любому кадру и
  // страховочному опросу, как раньше). Любой входящий кадр = жив. Не смогли отправить пинг → рвём сразу.
  _startHeartbeat() {
    this._stopHeartbeat();
    this._hbAt = Date.now(); this._hbPongSeen = false;
    this._hb = setInterval(() => {
      if (!this.ws || this.ws.readyState !== 1) return;
      // Нет ответа за интервал → зомби. На RN со СТАРЫМ сервером (pong не приходит вовсе) не рвём — иначе
      // переподключались бы каждые 30 с; там живость, как раньше, по кадрам и страховочному опросу.
      if (this._alive === false && (typeof this.ws.ping === 'function' || this._hbPongSeen)) { this._dropDead(); return; }
      this._alive = false;
      const t = Date.now(); this._hbAt = t;
      if (typeof this.ws.ping === 'function') { try { this.ws.ping(); } catch { this._dropDead(); } }
      else { try { this.ws.send(JSON.stringify({ type: 'ping', t })); } catch { this._dropDead(); } }
    }, 30000);
    if (this._hb.unref) this._hb.unref();
  }
  _dropDead() { try { this.ws && (this.ws.terminate ? this.ws.terminate() : this.ws.close()); } catch {} }
  /** Оценка RTT по прикладному pong — питает адаптивный таймаут HTTP-запросов (см. _timedFetch). */
  _noteRtt(ms) { if (!(ms >= 0) || ms > 120000) return; this._rtt = this._rtt ? Math.round(this._rtt * 0.7 + ms * 0.3) : ms; }
  _stopHeartbeat() { if (this._hb) { clearInterval(this._hb); this._hb = null; } }
  // ── Состояние связи с домашним сервером (для индикатора в UI) ────────────────
  // online = живой WebSocket. Переходы дедуплицируются и эмитятся событием {kind:'conn'}.
  _setOnline(on) {
    on = !!on;
    if (this._online === on) return;
    this._online = on; this._onlineSince = Date.now();
    try { this._emit({ kind: 'conn', online: on, since: this._onlineSince }); } catch {}
  }
  /** {online, since} — текущее состояние связи. */
  connState() { return { online: !!this._online && !!this.ws && this.ws.readyState === 1, since: this._onlineSince || 0 }; }
  /** Сведения о сервере для карточки: версия, домен, адрес, регистрация, срок хранения, ping (мс). */
  async serverInfo() {
    const t0 = Date.now();
    let cfg = null, err = null;
    try { cfg = await this._get('/_prizrak/client/v1/config'); } catch (e) { err = e && e.message || String(e); }
    const ping = Date.now() - t0;
    const st = this.connState();
    return { ok: !!cfg, error: err, ping, online: st.online, since: st.since, baseUrl: this.baseUrl, domain: cfg ? cfg.domain : (this.userId || '').split(':')[1] || '',
      version: cfg ? cfg.version : null, registrationEnabled: cfg ? !!cfg.registrationEnabled : null, requiresInvite: cfg ? !!cfg.requiresInvite : null,
      historyRetention: cfg ? cfg.historyRetention : null, relayUrl: cfg ? (cfg.relayUrl || null) : null };
  }
  // Быстрая проверка «жив ли WS» (напр. при фокусе окна / возврате сети). Если сокет
  // не OPEN — пересоздаём; если OPEN — сразу пингуем, чтобы поймать зомби без ожидания тика.
  pokeConnection() {
    if (this._rtStop) return;
    this._drainOnce(); // сразу подтянуть накопившиеся сообщения — не ждём тик поллинга/WS
    if (!this.ws || this.ws.readyState !== 1) { this.forceReconnect(); return; }
    this._alive = false; try { this.ws.ping(); } catch { this.forceReconnect(); }
  }
  // Принудительно пересоздать соединение (напр. при пробуждении Mac из сна).
  forceReconnect() {
    if (this._rtStop) return;
    this._stopHeartbeat();
    this._dropWs();
    this._startPolling(this._onEvent); // пока WS поднимается — быстрый опрос
    if (this._reconnectT) { clearTimeout(this._reconnectT); this._reconnectT = null; }
    this.connectRealtime(this._onEvent).catch(() => {});
  }
  // Переподключение WS: не остаёмся навсегда на опросе, пробуем вернуть live-сокет.
  _scheduleReconnect() {
    if (this._rtStop || this._reconnectT) return;
    this._reconnectT = setTimeout(async () => {
      this._reconnectT = null;
      if (this._rtStop) return;
      if (this.serverChoice) { try { await this._failoverIfDown(); } catch {} } // выбранная нода умерла → ближайшая/авто
      this._dropWs();
      this.connectRealtime(this._onEvent).catch(() => {});
    }, 5000);
  }
  // 2.1.120: безопасно выбросить текущий сокет. Раньше при переподключении снимали ВСЕ обработчики и звали
  // close(): если сокет ещё соединялся (сервер/сеть медленные дольше 5 с), пакет 'ws' бросает
  // «WebSocket was closed before the connection was established» как событие 'error' — а слушателя уже нет →
  // uncaught exception в main-процессе десктопа (окно «A JavaScript error occurred»). Теперь: снять обработчики,
  // оставить «глушилку» ошибок и рвать через terminate(). Старый сокет больше не дёргает onDown нового.
  _dropWs() {
    const ws = this.ws; this.ws = null;
    if (!ws) return;
    try {
      if (typeof ws.removeAllListeners === 'function') { ws.removeAllListeners(); ws.on('error', () => {}); }
      else { ws.onopen = null; ws.onmessage = null; ws.onerror = null; ws.onclose = null; }
      if (typeof ws.terminate === 'function') ws.terminate(); else ws.close();
    } catch {}
  }
  disconnectRealtime() {
    this._rtStop = true;
    if (this._ekT) clearInterval(this._ekT); this._ekT = null;
    if (this._poll) clearInterval(this._poll); this._poll = null;
    if (this._safety) clearInterval(this._safety); this._safety = null;
    if (this._reconnectT) clearTimeout(this._reconnectT); this._reconnectT = null;
    this._stopHeartbeat();
    this._dropWs();
  }
}
