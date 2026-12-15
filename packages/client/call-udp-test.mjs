// call-udp-test.mjs — 2.1.212: класс Call реально апгрейдит звонок с TCP-реле на UDP.
// Поднимает TCP-реле + rendezvous, создаёт два Call с UDP-конфигом, гоняет обмен кандидатами
// по управляющему каналу (как pipeCtrl в main) и проверяет: путь стал 'udp', медиа идёт по UDP,
// при выключенном тумблере у одной стороны UDP НЕ включается (совместимость). Запуск: node call-udp-test.mjs.
import { Call } from './src/call.js';
import { createRelay } from '../relay/src/relay.js';
import { createRendezvous } from '../relay/src/rendezvous.js';
import { randomBytes } from '../crypto/src/index.js';

let ok = true; const check = (c, m) => { console.log((c ? 'ok  ' : 'FAIL') + ' ' + m); if (!c) ok = false; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// CAND-маршрутизация как в main.js pipeCtrl: [7,4,...] → addPeerCandidates.
const ctrlTo = (dst) => (p) => { try { if (p && p[0] === 7 && p[1] === 4) dst().addPeerCandidates(p.subarray(2)); } catch {} };

async function scenario(bothUdp) {
  const relay = await createRelay({ psk: 'prizrak-relay', port: 0, host: '127.0.0.1', verify: null });
  const rz = await createRendezvous({ port: 0, host: '127.0.0.1' });
  const mediaKey = randomBytes(32);
  const relays = ['stealth://127.0.0.1:' + relay.port];
  const udpCfg = { reflect: '127.0.0.1', reflectPort: rz.port, relay: null };   // только прямой P2P (на localhost проходит)
  const gotA = [], gotB = [];
  let A, B;
  A = new Call({ callId: 'call1', mediaKey, relays, ticket: null, onMedia: (p) => gotA.push(Buffer.from(p).toString()), onCtrl: (p) => ctrlTo(() => A)(p), udp: { ...udpCfg } });
  B = new Call({ callId: 'call1', mediaKey, relays, ticket: null, onMedia: (p) => gotB.push(Buffer.from(p).toString()), onCtrl: (p) => ctrlTo(() => B)(p), udp: bothUdp ? { ...udpCfg } : null });
  await A.connect(); await B.connect();
  // ждём апгрейд
  for (let i = 0; i < 50 && !(A.path === 'udp' && B.path === 'udp'); i++) await sleep(100);
  // гоняем медиа
  for (let i = 0; i < 5; i++) { A.sendMedia(Buffer.from('a' + i)); B.sendMedia(Buffer.from('b' + i)); await sleep(30); }
  await sleep(300);
  const info = { A: A.transportInfo(), B: B.transportInfo() };
  A.hangup(); B.hangup(); relay.server.close(); rz.socket.close();
  return { info, gotA, gotB };
}

// 1. Обе стороны с UDP → апгрейд на прямой P2P, медиа доходит.
{
  const { info, gotA, gotB } = await scenario(true);
  check(info.A.path === 'udp' && info.B.path === 'udp', 'оба перешли на UDP (path=udp)');
  check(info.A.udpActive && info.B.udpActive, 'UDP-путь активен с обеих сторон');
  check(gotB.some((x) => x === 'a4') && gotA.some((x) => x === 'b4'), 'медиа доходит в UDP-режиме');
}
// 2. У собеседника тумблер выключен → UDP не поднимается, звонок идёт по TCP-реле (совместимость).
{
  const { info, gotA, gotB } = await scenario(false);
  check(info.A.path === 'relay' && !info.A.udpActive, 'при одностороннем тумблере остаёмся на TCP-реле');
  check(gotB.some((x) => x === 'a4') && gotA.some((x) => x === 'b4'), 'медиа доходит и по TCP-реле');
}

console.log(ok ? 'ВСЕ OK' : 'ЕСТЬ ОШИБКИ'); process.exit(ok ? 0 : 1);
