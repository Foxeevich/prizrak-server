// pins.mjs — 2.1.68: закреплённые сообщения в группах/каналах (права, порядок, открепление, по HTTP).
process.env.PRIZRAK_STATS_URL = 'off';
import { makeRoom, addParticipant, setRole, pinMessage, canPin, publicView } from '../src/rooms.js';
import { canPin as canPinC } from '../../client/src/room-rights.js';
import { createServer } from '../src/server.js';
import { PrizrakClient } from '../../client/src/client.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };
const throws = (fn, re, m) => { try { fn(); ok(false, m + ' (не бросило)'); } catch (e) { ok(re.test(e.message), m + ' — ' + e.message); } };
const fox = 'fox:x.org', ann = 'ann:x.org', bob = 'bob:x.org', out = 'out:x.org';
const g = makeRoom({ type: 'group', name: 'G', creator: fox, domain: 'x.org' }); addParticipant(g, ann); addParticipant(g, bob);
ok(canPin(g, ann) && canPinC(publicView(g), ann), 'по умолчанию участники группы закрепляют (сервер и клиент согласны)');
g.perms = { ...(g.perms || {}), pinMessages: false };
ok(!canPin(g, ann) && !canPinC(publicView(g), ann) && canPin(g, fox), 'право выключено — участник нет, владелец да');
throws(() => pinMessage(g, ann, 'm1'), /запрещено/, 'участнику без права — отказ');
ok(!canPin(g, out), 'посторонний — нет');
pinMessage(g, fox, 'm1', { from: bob }); pinMessage(g, fox, 'm2'); pinMessage(g, fox, 'm1');
ok(g.pinned.map((x) => x.msgId).join() === 'm2,m1' && g.pinned[1].by === fox, 'повторное закрепление поднимает наверх, без дублей');
pinMessage(g, fox, 'm2', { unpin: true }); ok(g.pinned.map((x) => x.msgId).join() === 'm1', 'открепление');
ok(publicView(g).pinned.length === 1, 'в publicView есть список');
const c = makeRoom({ type: 'channel', name: 'C', creator: fox, domain: 'x.org' }); addParticipant(c, ann); addParticipant(c, bob); setRole(c, fox, bob, 'admin');
ok(canPin(c, bob) && !canPin(c, ann) && canPinC(publicView(c), bob) && !canPinC(publicView(c), ann), 'канал: админ да, подписчик нет');
// по HTTP
const dir = mkdtempSync(join(tmpdir(), 'pins-')); const PORT = 8983, D = 'pn.invalid', BASE = `http://127.0.0.1:${PORT}`; let hs;
try {
  hs = await createServer({ domain: D, port: PORT, ports: [PORT], storePath: join(dir, 'store.json'), resolver: { [D]: BASE } });
  const mk = async (name) => { const cl = await new PrizrakClient({ name, userId: `${name}:${D}`, baseUrl: BASE, deviceId: name + '-d' }).init(); await cl.register('password-123'); return cl; };
  const f = await mk('fox'), a = await mk('ann');
  const room = makeRoom({ type: 'group', name: 'H', creator: f.userId, domain: D }); addParticipant(room, a.userId); hs.store.saveRoom(room);
  const r = await a.pinRoomMessage(room.id, 'x1', { from: f.userId });
  ok(r.pinned && r.pinned[0].msgId === 'x1' && r.pinned[0].by === a.userId, 'HTTP: участник закрепил');
  const r2 = await f.pinRoomMessage(room.id, 'x1', { unpin: true }); ok(r2.pinned.length === 0, 'HTTP: владелец открепил');
} catch (e) { fail++; console.log('  ✗', e.message); } finally { try { hs?.closeAll?.(); } catch {} rmSync(dir, { recursive: true, force: true }); }
console.log(`\npins: ${pass} ok, ${fail} fail`); process.exit(fail ? 1 : 0);
