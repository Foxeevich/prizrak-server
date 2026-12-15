// call.js — клиентская сторона звонка (аудио/видео) БЕЗ STUN.
// Медиа идёт SRTP-подобными пакетами (20мс Opus-кадры) с низкой задержкой,
// защищёнными AEAD на ключе звонка, ВНУТРИ stealth-туннеля к relay.
import { connectStealth } from '../../transport/src/stealth.js';
import { protectPacket, unprotectPacket, JitterBuffer } from '../../transport/src/srtp.js';
import { randomBytes } from '../../crypto/src/index.js';

// Счётчик трафика звонков (кадры к relay и от него, до/после stealth-обёртки — по размеру кадра).
// Приложение забирает дельту через takeCallTraffic() и пишет в TrafficMeter категорией 'call'.
const _callTraffic = { rx: 0, tx: 0 };
const FRAME_OVERHEAD = 8; // рамка кадра в stealth/WS (оценка)
export function takeCallTraffic() { const d = { rx: _callTraffic.rx, tx: _callTraffic.tx }; _callTraffic.rx = 0; _callTraffic.tx = 0; return d; }

export function parseRelay(relayUrl) {
  const s = String(relayUrl || '');
  if (/^wss?:\/\//i.test(s)) return { ws: true, url: s }; // relay через WebSocket (за Cloudflare на 443)
  const bare = s.replace(/^stealth:\/\//, '');
  const [host, port] = bare.split(':');
  return { host: host || '127.0.0.1', port: Number(port || 8810) };
}

// WS-транспорт к relay (за Cloudflare на 443). Каждый WS-бинарный месседж = один кадр.
// TLS терминирует Cloudflare; пары по callId делает сервер. Формат кадров не меняется.
async function connectRelayWs(url, onFrame) {
  const mod = await import('ws');
  const WS = mod.default || mod;
  const ws = new WS(url, { perMessageDeflate: false });
  await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', (e) => reject(e instanceof Error ? e : new Error('ws error'))); });
  ws.on('message', (data) => { try { onFrame(data instanceof Uint8Array ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data)); } catch {} });
  ws.on('error', () => {});
  return {
    sendFrame: (bytes) => { try { ws.send(bytes, { binary: true }); } catch {} },
    close: () => { try { ws.close(); } catch {} },
    backlogBytes: () => ws.bufferedAmount || 0,
  };
}

// Управляющий подканал (совместимо с мобилкой Packet.java): CTRL=7, подтипы PLI/NACK/REPORT/CAND.
const CTRL = 7, CTRL_PLI = 1, CTRL_NACK = 2, CTRL_REPORT = 3, CTRL_CAND = 4;

export class Call {
  constructor({ callId, mediaKey, relay, relays, ticket, onMedia, onRaw, onCtrl, udp = null }) {
    this.callId = callId; this.mediaKey = mediaKey; this.relay = relay; this.ticket = ticket || null; // билет реле (см. client.relayTicket)
    this.relays = Array.isArray(relays) && relays.length ? relays : (relay ? [relay] : []); // кандидаты relay (URL-строки или legacy-объект)
    this.onMedia = onMedia; this.onRaw = onRaw; this.onCtrl = onCtrl;
    this.relayUsed = null;
    this.conn = null; this.idx = 0; this.rawIn = 0; this.badIn = 0; // диагностика приёма
    const s = randomBytes(4); this.ssrc = new DataView(s.buffer, s.byteOffset).getUint32(0);
    // Управляющие пакеты — на ОТДЕЛЬНОМ ssrc/idx (как у мобилки), иначе их idx сталкивались бы
    // с медиа-idx в джиттере и рвали/задерживали видео. Перехватываем их ДО джиттера.
    this.ctrlSsrc = (this.ssrc + 1) >>> 0; this.ctrlIdx = 0;
    this.jitter = new JitterBuffer((payload) => this.onMedia && this.onMedia(payload));
    // 2.1.212: UDP-режим (по тумблеру в настройках). udp = { reflect, reflectPort, relay:{host,port} } или null.
    // Включается ТОЛЬКО если обе стороны его объявили (мы шлём свои кандидаты лишь при udp, собеседник — тоже).
    // E2E не меняется. Пока UDP не подтвердится — медиа идёт по TCP-реле (мгновенный дозвон, совместимость).
    this.udpCfg = udp && udp.reflect ? udp : null;
    this._udp = null; this._udpReady = false; this._udpLog = (typeof udp?.log === 'function') ? udp.log : (() => {});
    this._candTimer = null; this._candSent = 0; this._udpRxAt = 0; this._udpWatch = null;
    this.path = 'relay'; this.onPath = typeof udp?.onPath === 'function' ? udp.onPath : null;
  }

  _setPath(p) { if (this.path === p) return; this.path = p; this._udpLog('путь звонка: ' + p); try { this.onPath && this.onPath(p); } catch {} }

  // Разбор кадра, пришедшего по ЛЮБОМУ транспорту (TCP-реле или UDP): расшифровать, CTRL — в обработчик, медиа — в джиттер.
  _rxFrame(payload, viaUdp) {
    this.rawIn++; _callTraffic.rx += (payload ? payload.length : 0) + FRAME_OVERHEAD; try { this.onRaw && this.onRaw(); } catch {}
    try {
      const pkt = unprotectPacket(this.mediaKey, payload);
      if (viaUdp) { this._udpRxAt = Date.now(); if (!this._udpReady) this._enableUdp(); }   // кадры по UDP пошли — путь жив
      if (pkt.payload && pkt.payload.length && pkt.payload[0] === CTRL) { try { this.onCtrl && this.onCtrl(pkt.payload); } catch {} return; }
      this.jitter.push(pkt);
    } catch { this.badIn++; /* чужой/битый пакет */ }
  }

  async connect() {
    const onFrame = (payload) => this._rxFrame(payload, false);   // кадр с TCP-реле
    // Перебираем кандидатов relay по порядку (авто-443 → запасные порты/stealth),
    // первый дозвонившийся побеждает. Короткий таймаут на каждый, чтобы быстро падать на фоллбэк.
    let lastErr = null;
    for (const cand of this.relays) {
      const r = (typeof cand === 'string') ? parseRelay(cand) : cand;
      try {
        this.conn = await this._openRelay(r, onFrame, 6000);
        this.relayUsed = (typeof cand === 'string') ? cand : (r.url || (r.host + ':' + r.port));
        { const jf = Buffer.from(JSON.stringify(this.ticket ? { callId: this.callId, ticket: this.ticket } : { callId: this.callId })); _callTraffic.tx += jf.length + FRAME_OVERHEAD; this.conn.sendFrame(jf); } // присоединиться к звонку
        this._startUdp();   // 2.1.212: если включён UDP-режим — поднять UDP-линк и начать обмен кандидатами
        return this;
      } catch (e) { lastErr = e; try { this.conn && this.conn.close && this.conn.close(); } catch {} this.conn = null; }
    }
    throw lastErr || new Error('нет доступного relay');
  }

  // 2.1.212: поднять UDP-линк (прямой P2P / UDP-реле). TCP-реле остаётся живым запасным путём.
  async _startUdp() {
    if (!this.udpCfg || this._udp) return;
    let createUdpLink;
    try { ({ createUdpLink } = await import('../../transport/src/udp-quic.js')); } catch { this._udpLog('UDP-транспорт недоступен в этой сборке'); return; }
    const connId = this.mediaKey.subarray(0, 8);
    this._udp = createUdpLink({
      connId, reflectHost: this.udpCfg.reflect, reflectPort: this.udpCfg.reflectPort || 8811,
      relay: this.udpCfg.relay || null, log: (m) => this._udpLog('[udp] ' + m),
      onFrame: (p) => this._rxFrame(p, true),
      onReady: () => { this._udpLog('UDP-путь готов'); this._sendCandidates(); this._enableUdp(); },   // путь подтверждён — начинаем слать по UDP сразу
    });
    try { await this._udp.begin(); } catch { this._udp = null; return; }
    // Разошлём свои кандидаты (локальные + reflexive) по управляющему каналу; повторим несколько раз.
    this._candSent = 0;
    const tick = () => { if (!this._udp || this._udpReady || this._candSent >= 6) { if (this._candTimer) { clearInterval(this._candTimer); this._candTimer = null; } return; } this._sendCandidates(); this._candSent++; };
    setTimeout(() => { this._sendCandidates(); this._candTimer = setInterval(tick, 800); }, 400);
    // Сторож: если UDP был готов, но кадры перестали приходить (>2.5 c) — вернуться на TCP-реле (кадры снова пойдут → вернёмся на UDP).
    this._udpWatch = setInterval(() => {
      if (!this._udpReady) return;
      if (Date.now() - this._udpRxAt > 2500) { this._udpReady = false; this._setPath('relay'); this._udpLog('UDP затих — возврат на TCP-реле'); }
    }, 1000);
  }
  _enableUdp() { if (this._udpReady || !this._udp) return; this._udpReady = true; this._udpRxAt = Date.now(); this._setPath(this._udp.path() === 'relay' ? 'udp-relay' : 'udp'); }
  _sendCandidates() {
    if (!this._udp) return;
    const cands = this._udp.candidates(); if (!cands) return;
    const body = Buffer.from(cands, 'utf8');
    const pkt = new Uint8Array(2 + body.length); pkt[0] = CTRL; pkt[1] = CTRL_CAND; pkt.set(body, 2);
    this.sendCtrl(pkt);   // кандидаты идут по НАДЁЖНОМУ TCP-каналу (UDP ещё не поднят)
  }
  // Вызывается обработчиком onCtrl (в main/клиенте), когда пришёл CTRL_CAND от собеседника.
  addPeerCandidates(payloadAfterType) {
    if (!this._udp) return;
    try { const str = Buffer.from(payloadAfterType).toString('utf8'); this._udp.addPeerCandidates(str); } catch {}
  }
  _openRelay(r, onFrame, timeoutMs) {
    const attempt = r.ws
      ? connectRelayWs(r.url, onFrame)
      : connectStealth({ host: r.host, port: r.port, servername: 'cdn.example-static.net', psk: r.psk || 'prizrak-relay', onFrame });
    let to;
    const timeout = new Promise((_, rej) => { to = setTimeout(() => rej(new Error('relay timeout')), timeoutMs); });
    return Promise.race([attempt, timeout]).then((conn) => { clearTimeout(to); return conn; }, (e) => { clearTimeout(to); throw e; });
  }

  /** Отправить 20мс-кадр медиа (Opus). SRTP-защита + отправка: по UDP, если путь активен, иначе по TCP-реле. */
  sendMedia(payload) {
    if (!this.conn) throw new Error('звонок не подключён');
    const bytes = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
    const idx = this.idx++;
    const frame = protectPacket(this.mediaKey, { idx, timestamp: (idx * 20) >>> 0, ssrc: this.ssrc, payload: bytes });
    _callTraffic.tx += frame.length + FRAME_OVERHEAD;
    if (this._udpReady && this._udp) { try { this._udp.send(frame); return; } catch {} }   // 2.1.212: активный UDP-путь
    this.conn.sendFrame(frame);
  }

  /** Управляющий пакет (отдельные ssrc/idx). */
  sendCtrl(payload) {
    if (!this.conn) return;
    const idx = this.ctrlIdx++;
    const frame = protectPacket(this.mediaKey, { idx, timestamp: idx >>> 0, ssrc: this.ctrlSsrc, payload });
    try { _callTraffic.tx += frame.length + FRAME_OVERHEAD; this.conn.sendFrame(frame); } catch {}
  }
  /** Запросить у собеседника ключевой кадр (PLI) — напр., пока не получили опорный кадр. */
  requestKeyframe() { this.sendCtrl(new Uint8Array([CTRL, CTRL_PLI])); }

  hangup() {
    try { this.jitter.flush(); } catch {}
    if (this._candTimer) { clearInterval(this._candTimer); this._candTimer = null; }
    if (this._udpWatch) { clearInterval(this._udpWatch); this._udpWatch = null; }
    try { this._udp && this._udp.close(); } catch {} this._udp = null; this._udpReady = false;
    try { this.conn?.close(); } catch {} this.conn = null;
  }
  /** Диагностика для раздела «Настройка звонков»: активный путь и подтверждён ли UDP. */
  transportInfo() { return { path: this.path, udp: !!this.udpCfg, udpActive: this._udpReady, udpPath: this._udp ? this._udp.path() : null, relayUsed: this.relayUsed }; }
}
