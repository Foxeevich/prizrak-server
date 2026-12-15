// udp-quic.js — UDP-транспорт для звонков (десктоп/node), формат 1:1 с Android (QuicMimic.java + Rendezvous.java).
// ──────────────────────────────────────────────────────────────────────────
// Зачем: нынешний звонок идёт по TCP (stealth/WS к relay). TCP для живого медиа —
// это head-of-line blocking: потеря одного пакета задерживает всё, что за ним, и
// голос «залипает». UDP таких задержек не даёт — потерянный кадр просто пропущен.
//
// Это ТОЛЬКО транспорт. Медиа как было E2E-зашифровано ключом звонка (protectPacket),
// так и остаётся — ни relay, ни этот слой разговор не видят.
//
// Формат на проводе (совпадает с QuicMimic.java, поэтому desktop↔Android работают):
//   Внешний кадр: [0]=0x40 (QUIC short header) | [1..8]=connId(8) | [9..10]=pktNum(BE16)
//                 | [11]=innerType | [12..]=тело.
//   innerType: 0=media, 1=probe, 2=probe-ack.
//   connId = первые 8 байт ключа звонка (mediaKey) — одинаков у обоих, секретен (из E2E-ключа).
//   Тело media (innerType 0) — чанки по 1100 Б: [0]=msgId&255 | [1]=(msgId>>8)&255
//                 | [2]=индекс чанка | [3]=число чанков | [4..]=данные; сборка по msgId.
//
// Пути связи (по приоритету): прямой P2P по UDP через дырокол (мин. задержка);
// если симметричный NAT и дырокол не прошёл — UDP-реле (reflektor по connId, см. udp-relay.js).
// E2E от этого не зависит. «Наш STUN» (rendezvous.js) только сообщает наш публичный адрес.
// ──────────────────────────────────────────────────────────────────────────
import dgram from 'node:dgram';
import os from 'node:os';

const SHORT_HEADER = 0x40;
const INNER_MEDIA = 0, INNER_PROBE = 1, INNER_PROBE_ACK = 2;
const MAX_CHUNK = 1100;

// ── Кадр QUIC-mimic ─────────────────────────────────────────────────────────
export function wrapQuic(connId, pktNum, innerType, body = null, off = 0, len = body ? body.length : 0) {
  const out = Buffer.allocUnsafe(12 + len);
  out[0] = SHORT_HEADER;
  for (let i = 0; i < 8; i++) out[1 + i] = connId[i];
  out[9] = (pktNum >>> 8) & 0xff; out[10] = pktNum & 0xff;
  out[11] = innerType & 0xff;
  if (len > 0 && body) for (let i = 0; i < len; i++) out[12 + i] = body[off + i];   // body: Buffer | Uint8Array
  return out;
}
export function quicMatches(buf, len, connId) {
  if (len < 12 || buf[0] !== SHORT_HEADER) return false;
  for (let i = 0; i < 8; i++) if (buf[1 + i] !== connId[i]) return false;
  return true;
}
export const quicInnerType = (buf) => buf[11] & 0xff;
export function quicBody(buf, len) { const n = Math.max(0, len - 12); const b = Buffer.allocUnsafe(n); for (let i = 0; i < n; i++) b[i] = buf[12 + i]; return b; }

// 2.1.92: измерить RTT до rendezvous каждой ноды (probe→probe-ack) и вернуть ноды, отсортированные по скорости —
// чтобы клиент выбрал БЛИЖАЙШУЮ/самую быструю UDP-ноду звонков. Недостижимые уходят в конец (rtt=null).
// Полностью безопасно: при любом сбое/в браузере (нет dgram) вызывающий просто оставит порядок сервера.
export async function pingNodes(nodes, { timeoutMs = 800 } = {}) {
  const list = (Array.isArray(nodes) ? nodes : []).filter((n) => n && n.host);
  if (list.length <= 1) return list.map((n) => ({ ...n, rtt: 0 }));
  let sock; try { sock = dgram.createSocket('udp4'); } catch { return list.map((n) => ({ ...n, rtt: 0 })); }
  const entries = list.map((n) => { const connId = Buffer.allocUnsafe(8); for (let k = 0; k < 8; k++) connId[k] = (Math.random() * 256) | 0; return { n, connId, sentAt: 0, rtt: Infinity }; });
  await new Promise((resolve) => {
    let fin = false; const finish = () => { if (fin) return; fin = true; resolve(); };
    sock.on('message', (msg) => {
      if (msg.length < 12 || quicInnerType(msg) !== INNER_PROBE_ACK) return;
      for (const e of entries) { if (e.rtt === Infinity && quicMatches(msg, msg.length, e.connId)) { e.rtt = Date.now() - e.sentAt; break; } }
      if (entries.every((e) => e.rtt !== Infinity)) finish();
    });
    sock.on('error', finish);
    try {
      sock.bind(() => { for (const e of entries) { try { e.sentAt = Date.now(); sock.send(wrapQuic(e.connId, 0, INNER_PROBE), Number(e.n.rzPort) || 8811, String(e.n.host)); } catch {} } });
    } catch { finish(); }
    setTimeout(finish, timeoutMs);
  });
  try { sock.close(); } catch {}
  return entries.slice().sort((a, b) => a.rtt - b.rtt).map((e) => ({ ...e.n, rtt: e.rtt === Infinity ? null : e.rtt }));
}

// ── Сборка медиа-кадров из чанков (как Reasm в Rendezvous.java) ─────────────
export class Reasm {
  constructor() { this.map = new Map(); this.order = []; }
  accept(body) {
    if (!body || body.length < 4) return null;
    const msgId = (body[0] & 255) | ((body[1] & 255) << 8);
    const idx = body[2] & 255, total = body[3] & 255;
    if (!(total > 0 && idx < total)) return null;
    const dataLen = body.length - 4;
    if (total === 1) { const out = Buffer.allocUnsafe(dataLen); body.copy(out, 0, 4); return out; }
    let msg = this.map.get(msgId);
    if (!msg || msg.total !== total) { msg = { total, parts: new Array(total).fill(null), got: 0 }; this.map.set(msgId, msg); this.order.push(msgId); if (this.order.length > 64) { const old = this.order.shift(); this.map.delete(old); } }
    if (!msg.parts[idx]) { const p = Buffer.allocUnsafe(dataLen); body.copy(p, 0, 4); msg.parts[idx] = p; msg.got++; }
    if (msg.got !== msg.total) return null;
    let n = 0; for (const p of msg.parts) n += p.length;
    const out = Buffer.allocUnsafe(n); let o = 0; for (const p of msg.parts) { p.copy(out, o); o += p.length; }
    this.map.delete(msgId); const oi = this.order.indexOf(msgId); if (oi >= 0) this.order.splice(oi, 1);
    return out;
  }
}

function localCandidates(port) {
  const out = [];
  try {
    const ifs = os.networkInterfaces();
    for (const name of Object.keys(ifs)) for (const ni of ifs[name] || []) {
      if (ni.family !== 'IPv4' && ni.family !== 4) continue;
      if (ni.internal) continue;
      out.push(ni.address + ':' + port);
    }
  } catch {}
  return out;
}

/**
 * UDP-линк звонка. Поднимает сокет, пробивает прямой путь к собеседнику (дырокол),
 * при неудаче шлёт через UDP-реле. Интерфейс совместим с TCP-линком call.js.
 * @param {object} o
 *  - connId: Uint8Array(8) — первые 8 байт mediaKey.
 *  - reflectHost/reflectPort: «наш STUN» (rendezvous), по умолчанию порт 8811.
 *  - relay: {host, port} UDP-реле (опц.) — запасной путь при симметричном NAT.
 *  - onFrame(payload): собранный медиа-кадр (ещё E2E-зашифрован).
 *  - onReady(path): появился рабочий UDP-путь ('direct' | 'relay').
 *  - onClose(reason), log(msg)
 */
export function createUdpLink(o = {}) {
  const connId = o.connId instanceof Uint8Array ? o.connId.subarray(0, 8) : Buffer.from(o.connId || []).subarray(0, 8);
  const reflectPort = Number(o.reflectPort || 8811);
  const log = o.log || (() => {});
  const relay = o.relay && o.relay.host && o.relay.port ? { host: o.relay.host, port: Number(o.relay.port) } : null;
  const sock = dgram.createSocket('udp4');
  const reasm = new Reasm();
  const targets = new Map();       // "ip:port" → {address, port}
  let reflectAddr = null, relayAddr = null;
  let peerAddr = null;             // подтверждённый прямой адрес
  let path = null;                 // 'direct' | 'relay'
  let pktNum = 0, msgCounter = 0;
  let localCands = [], reflexive = null;
  let closed = false, readyFired = false;
  let punchTimer = null, relayTimer = null, relayKeepalive = null;

  const key = (a) => a.address + ':' + a.port;
  const toAddr = (s) => { const i = String(s).lastIndexOf(':'); if (i < 0) return null; const host = s.slice(0, i), port = Number(s.slice(i + 1)); if (!host || !port) return null; return { address: host, port }; };
  const sendRaw = (buf, addr) => { try { sock.send(buf, addr.port, addr.address); } catch {} };
  const sendCtrl = (addr, type) => { const n = pktNum++; sendRaw(wrapQuic(connId, n & 0xffff, type), addr); };

  function fireReady(p) { if (readyFired) return; readyFired = true; path = p; try { o.onReady && o.onReady(p); } catch {} }

  function isRelayFrom(a) { return relayAddr && a.address === relayAddr.address && a.port === relayAddr.port; }
  function rx(data, rinfo) {
    if (!quicMatches(data, data.length, connId)) return;    // не наш звонок — игнор (reasm защищён)
    const type = quicInnerType(data);
    const from = { address: rinfo.address, port: rinfo.port };
    if (type === INNER_PROBE_ACK) {
      if (reflectAddr && rinfo.address === reflectAddr.address && rinfo.port === reflectAddr.port) {
        const body = quicBody(data, data.length).toString('utf8').trim();   // наш публичный адрес
        if (body && body !== reflexive) { reflexive = body; log('reflexive ' + body); }
        return;
      }
      // ответ ЧЕРЕЗ реле → собеседник тоже на реле (двусторонняя проверка — иначе не слали бы в пустоту)
      if (isRelayFrom(from)) { fireReady('relay'); return; }
      // ответ собеседника на наш probe → прямой путь подтверждён
      if (!peerAddr) { peerAddr = from; log('direct подтверждён ' + key(from)); stopPunch(); }
      fireReady('direct');
      return;
    }
    if (type === INNER_PROBE) {
      // пробивка от собеседника (напрямую или отражённая реле) → отвечаем ack
      sendCtrl(from, INNER_PROBE_ACK);
      if (isRelayFrom(from)) { fireReady('relay'); return; }   // собеседник пришёл через реле
      if (!targets.has(key(from))) targets.set(key(from), from);
      if (!peerAddr) { peerAddr = from; log('direct по входящему probe ' + key(from)); stopPunch(); }
      fireReady('direct');
      return;
    }
    if (type === INNER_MEDIA) {
      // медиа: напрямую или от реле (реле не меняет connId) — любой кадр подтверждает путь
      if (!readyFired) fireReady(isRelayFrom(from) ? 'relay' : 'direct');
      const asm = reasm.accept(quicBody(data, data.length));
      if (asm) { try { o.onFrame && o.onFrame(asm); } catch {} }
    }
  }

  function startPunch() {
    if (punchTimer || closed) return;
    punchTimer = setInterval(() => {
      if (closed || peerAddr) return stopPunch();
      for (const a of targets.values()) sendCtrl(a, INNER_PROBE);
    }, 250);
  }
  function stopPunch() { if (punchTimer) { clearInterval(punchTimer); punchTimer = null; } }

  function startRelayFallback() {
    if (!relay || relayTimer || closed) return;
    // Если за relayAfterMs прямой путь не подтвердился — пробуем UDP-реле. Готовность реле НЕ объявляем сразу:
    // только когда придёт ответ ЧЕРЕЗ реле (значит, собеседник тоже на реле). Иначе бы слали в пустоту тем,
    // кто UDP не умеет (напр. Android) — и звук пропал бы. Нет ответа → остаёмся на TCP-реле (в call.js).
    relayTimer = setTimeout(() => {
      relayTimer = null;
      if (closed || peerAddr) return;
      relayAddr = toAddr(relay.host + ':' + relay.port);
      if (!relayAddr) return;
      log('дырокол не прошёл — проверяем UDP-реле ' + key(relayAddr));
      // пинаем реле: оно узнает наш адрес и свяжет плечи по connId; ответный probe-ack подтвердит путь
      relayKeepalive = setInterval(() => { if (closed || peerAddr) return clearInterval(relayKeepalive); sendCtrl(relayAddr, INNER_PROBE); }, 1000);
      sendCtrl(relayAddr, INNER_PROBE);
    }, Number(o.relayAfterMs || 3500));
  }

  return {
    async begin() {
      await new Promise((res) => { sock.once('listening', res); sock.bind(); });
      sock.on('message', (d, ri) => { try { rx(d, ri); } catch {} });
      sock.on('error', () => {});
      const port = sock.address().port;
      localCands = localCandidates(port);
      try { reflectAddr = toAddr(o.reflectHost + ':' + reflectPort); } catch {}
      if (reflectAddr) for (let i = 0; i < 3; i++) sendCtrl(reflectAddr, INNER_PROBE);   // спросить наш публичный адрес
      startRelayFallback();
      return this;
    },
    candidates() { const a = localCands.slice(); if (reflexive) a.push(reflexive); return a.join('\n'); },
    reflexive() { return reflexive; },
    addPeerCandidates(str) {
      for (const line of String(str || '').split(/[\n,]/)) { const a = toAddr(line.trim()); if (a && !targets.has(key(a))) targets.set(key(a), a); }
      if (targets.size) startPunch();
    },
    /** Отправить E2E-кадр по UDP (чанки + QUIC-mimic). Пишет на прямой адрес, иначе на реле. */
    send(bytes) {
      const dst = peerAddr || relayAddr; if (!dst || closed) return;
      const buf = bytes instanceof Uint8Array ? bytes : Buffer.from(bytes);
      const msgId = (msgCounter++) & 0xffff;
      const total = Math.min(255, Math.max(1, Math.ceil(buf.length / MAX_CHUNK)));
      for (let i = 0; i < total; i++) {
        const off = i * MAX_CHUNK, n = Math.min(MAX_CHUNK, buf.length - off);
        const body = Buffer.allocUnsafe(n + 4);
        body[0] = msgId & 0xff; body[1] = (msgId >>> 8) & 0xff; body[2] = i; body[3] = total;
        for (let j = 0; j < n; j++) body[4 + j] = buf[off + j];
        sendRaw(wrapQuic(connId, (pktNum++) & 0xffff, INNER_MEDIA, body), dst);
      }
    },
    sendFrame(bytes) { this.send(bytes); },   // совместимость с интерфейсом TCP-линка
    backlogBytes() { return 0; },
    path() { return path; },
    confirmed() { return !!peerAddr || path === 'relay'; },
    close() {
      closed = true; stopPunch();
      if (relayTimer) clearTimeout(relayTimer); if (relayKeepalive) clearInterval(relayKeepalive);
      try { sock.close(); } catch {}
    },
  };
}
