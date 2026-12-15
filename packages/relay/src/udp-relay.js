// udp-relay.js — UDP-ретранслятор медиа звонков (запасной путь при симметричном NAT).
// ──────────────────────────────────────────────────────────────────────────
// Когда прямой P2P по UDP не пробивается (симметричный NAT у обоих), плечи звонка
// шлют медиа сюда, а реле пересылает датаграммы между ними. Пара определяется по
// connId (первые 8 байт ключа звонка) — он секретен (выведен из E2E-ключа), поэтому
// «присоединиться» к чужому звонку нельзя, не зная ключа. Реле видит ТОЛЬКО шифртекст.
//
// Форма пакетов — та же QUIC-mimic, что у клиента (udp-quic.js) и Android:
//   [0]=0x40 | [1..8]=connId | [9..10]=pktNum | [11]=innerType | [12..]=тело.
// Реле не разбирает тело — просто зеркалит целую датаграмму второму плечу этой пары.
// Первые два разных адреса на connId становятся парой; третий — отбрасывается.
// ──────────────────────────────────────────────────────────────────────────
import dgram from 'node:dgram';

const SHORT_HEADER = 0x40;
const PAIR_TTL_MS = 60 * 1000;       // пара без трафика минуту — забываем

export function createUdpRelay({ port = 8812, host = '0.0.0.0' } = {}) {
  const sock = dgram.createSocket('udp4');
  const pairs = new Map();           // connId(hex) → { a, b, at }

  const addrEq = (x, y) => x && y && x.address === y.address && x.port === y.port;

  sock.on('message', (msg, rinfo) => {
    try {
      if (msg.length < 12 || msg[0] !== SHORT_HEADER) return;     // не наш/не QUIC-подобный — игнор
      const cid = msg.subarray(1, 9).toString('hex');
      const from = { address: rinfo.address, port: rinfo.port };
      let p = pairs.get(cid);
      const now = Date.now();
      if (!p) { p = { a: from, b: null, at: now }; pairs.set(cid, p); return; } // первое плечо — запомнили адрес
      p.at = now;
      if (addrEq(p.a, from)) { if (p.b) sock.send(msg, p.b.port, p.b.address); return; }
      if (p.b && addrEq(p.b, from)) { sock.send(msg, p.a.port, p.a.address); return; }
      if (!p.b) { p.b = from; sock.send(msg, p.a.port, p.a.address); return; } // второе плечо — связали пару
      // третий адрес на том же connId — игнорируем (не множим утечку)
    } catch { /* мусор/скан — не роняем сокет */ }
  });
  sock.on('error', () => {});

  const sweep = setInterval(() => { const t = Date.now(); for (const [k, v] of pairs) if (t - v.at > PAIR_TTL_MS) pairs.delete(k); }, 30000);
  if (sweep.unref) sweep.unref();

  return new Promise((resolve, reject) => {
    sock.once('error', reject);
    sock.bind(port, host, () => {
      sock.removeListener('error', reject);
      const bound = sock.address().port;    // при port=0 — реальный выбранный порт
      console.log(`[udp-relay] UDP-ретранслятор медиа слушает :${bound}`);
      resolve({ socket: sock, port: bound, pairs, close: () => { try { clearInterval(sweep); sock.close(); } catch {} } });
    });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  createUdpRelay({ port: Number(process.env.PRIZRAK_UDP_RELAY_PORT || 8812) });
}
