// udp-quic-test.mjs — 2.1.212: UDP-транспорт звонков (desktop/node) взаимодействует сам с собой
// и совпадает по формату с Android (QuicMimic). Проверяет: сборку чанков, прямой P2P через
// rendezvous, запасной путь через UDP-реле. Запуск: node udp-quic-test.mjs (≈6 с).
import { createUdpLink, Reasm, wrapQuic, quicMatches, quicBody, quicInnerType } from './src/udp-quic.js';
import { createRendezvous } from '../relay/src/rendezvous.js';
import { createUdpRelay } from '../relay/src/udp-relay.js';

let ok = true; const check = (c, m) => { console.log((c ? 'ok  ' : 'FAIL') + ' ' + m); if (!c) ok = false; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const connId = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]);

// 1. Сборка чанков совпадает с форматом Android (msgId LE в [0..1], idx [2], total [3]).
{
  const asm = new Reasm();
  const big = Buffer.alloc(2500); for (let i = 0; i < big.length; i++) big[i] = i & 0xff;
  // разложим как клиент: 3 чанка по 1100
  const parts = []; const MAX = 1100; const total = Math.ceil(big.length / MAX);
  for (let i = 0; i < total; i++) { const off = i * MAX, n = Math.min(MAX, big.length - off); const b = Buffer.alloc(n + 4); b[0] = 7; b[1] = 0; b[2] = i; b[3] = total; big.copy(b, 4, off, off + n); parts.push(b); }
  let out = null; for (const p of parts) out = asm.accept(p) || out;
  check(out && out.equals(big), 'reasm собирает многочанковый кадр без потерь');
  check(quicMatches(wrapQuic(connId, 5, 0, Buffer.from([9, 9])), 14, connId) && quicInnerType(wrapQuic(connId, 5, 2)) === 2, 'wrap/match/innerType — формат QUIC-mimic');
}

// 2. Прямой P2P через rendezvous (оба на localhost → дырокол подтверждается).
{
  const rz = await createRendezvous({ port: 0, host: '127.0.0.1' });
  const got = { a: [], b: [] };
  const A = createUdpLink({ connId, reflectHost: '127.0.0.1', reflectPort: rz.port, onFrame: (p) => got.a.push(p), relayAfterMs: 99999 });
  const B = createUdpLink({ connId, reflectHost: '127.0.0.1', reflectPort: rz.port, onFrame: (p) => got.b.push(p), relayAfterMs: 99999 });
  await A.begin(); await B.begin();
  await sleep(300);
  A.addPeerCandidates(B.candidates()); B.addPeerCandidates(A.candidates());
  for (let i = 0; i < 40 && !(A.confirmed() && B.confirmed()); i++) await sleep(100);
  check(A.confirmed() && B.confirmed(), 'прямой P2P подтверждён с обеих сторон');
  check(A.path() === 'direct' && B.path() === 'direct', 'путь = direct');
  A.send(Buffer.from('hello-from-A')); B.send(Buffer.from('hello-from-B'));
  await sleep(300);
  check(got.b.some((p) => p.toString() === 'hello-from-A'), 'B получил кадр A по прямому UDP');
  check(got.a.some((p) => p.toString() === 'hello-from-B'), 'A получил кадр B по прямому UDP');
  A.close(); B.close(); rz.socket.close();
}

// 3. Запасной путь через UDP-реле (нет кандидатов → дырокол невозможен → реле).
{
  const relay = await createUdpRelay({ port: 0, host: '127.0.0.1' });
  const got = { a: [], b: [] };
  const relayCfg = { host: '127.0.0.1', port: relay.port };
  const A = createUdpLink({ connId, reflectHost: '127.0.0.1', reflectPort: 59999, relay: relayCfg, relayAfterMs: 300, onFrame: (p) => got.a.push(p) });
  const B = createUdpLink({ connId, reflectHost: '127.0.0.1', reflectPort: 59999, relay: relayCfg, relayAfterMs: 300, onFrame: (p) => got.b.push(p) });
  await A.begin(); await B.begin();
  // кандидаты не добавляем — прямой путь невозможен, оба уйдут на реле
  await sleep(800);
  check(A.path() === 'relay' && B.path() === 'relay', 'оба перешли на UDP-реле');
  A.send(Buffer.from('relay-A')); B.send(Buffer.from('relay-B'));
  await sleep(500);
  check(got.b.some((p) => p.toString() === 'relay-A'), 'B получил кадр A через реле');
  check(got.a.some((p) => p.toString() === 'relay-B'), 'A получил кадр B через реле');
  A.close(); B.close(); relay.close();
}

// 4. Собеседник НЕ участвует в UDP (напр. Android) → реле не должно «активироваться» (иначе слали бы в пустоту).
{
  const relay = await createUdpRelay({ port: 0, host: '127.0.0.1' });
  let ready = false;
  const A = createUdpLink({ connId, reflectHost: '127.0.0.1', reflectPort: 59999, relay: { host: '127.0.0.1', port: relay.port }, relayAfterMs: 200, onReady: () => { ready = true; }, onFrame: () => {} });
  await A.begin();
  await sleep(1200);   // ждём дольше relayAfterMs — ответа через реле нет, пары нет
  check(!ready && A.path() === null && !A.confirmed(), 'без ответа собеседника UDP НЕ активируется (остаёмся на TCP-реле)');
  A.close(); relay.close();
}

console.log(ok ? 'ВСЕ OK' : 'ЕСТЬ ОШИБКИ'); process.exit(ok ? 0 : 1);
