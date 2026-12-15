// journal-g1g2.mjs — 2.1.81: журнал комнаты (группа на общем ключе / канал).
//   G1 — автоудаление комнаты чистит и посты журнала (channel_posts), участникам онлайн — событие room-pruned;
//   G2 — история страницами НАЗАД: before + limit (последние посты сразу, старее — по прокрутке).
//   node test/journal-g1g2.mjs
process.env.PRIZRAK_STATS_URL = 'off';
import { createServer } from '../src/server.js';
import { PrizrakClient } from '../../client/src/client.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dir = mkdtempSync(join(tmpdir(), 'jrn-')); const PORT = 8993, D = 'jrn.invalid', BASE = `http://127.0.0.1:${PORT}`; let hs;
try {
  hs = await createServer({ domain: D, port: PORT, ports: [PORT], storePath: join(dir, 'store.json'), resolver: { [D]: BASE } });
  const mk = async (name) => { const cl = await new PrizrakClient({ name, userId: `${name}:${D}`, baseUrl: BASE, deviceId: name + '-d' }).init(); await cl.register('password-123'); return cl; };
  const fox = await mk('fox'), ann = await mk('ann');
  const room = await fox.createGroup('Журнал', { gk: true });
  await fox.invite(room.id, ann.userId);
  const N = 230;
  for (let i = 0; i < N; i++) await fox.sendToRoom(room.id, 'пост ' + i);
  const ch = await fox.createChannel ? await fox.createChannel('Канал', { privacy: 'private' }).catch(() => null) : null;

  console.log('1. G2: страницы назад');
  const p1 = await ann.getChannelHistoryBefore(room.id, 0, 100);
  const texts = (a) => a.filter((x) => x && x.text).map((x) => x.text);
  ok(p1.length === 100 && texts(p1)[99] === 'пост ' + (N - 1) && texts(p1)[0] === 'пост ' + (N - 100), 'первая страница — последние 100 постов по возрастанию');
  ok(p1.more === true && p1.prev > 0 && !p1.legacy, 'есть старее, prev = ' + p1.prev);
  const p2 = await ann.getChannelHistoryBefore(room.id, p1.prev, 100);
  ok(p2.length === 100 && texts(p2)[99] === 'пост ' + (N - 101) && p2.more === true, 'вторая страница — без пропусков и повторов');
  const p3 = await ann.getChannelHistoryBefore(room.id, p2.prev, 100);
  ok(p3.length === N - 200 && texts(p3)[0] === 'пост 0' && p3.more === false, 'третья — до самого начала, more=false');
  const all = [...p3, ...p2, ...p1]; ok(new Set(all.map((x) => x.msgId)).size === N, 'все ' + N + ' постов, без дублей');
  const fw = await ann.getChannelHistory(room.id, p1[0].seq - 1);
  ok(fw.length === 100, 'догон вперёд (since) работает как раньше');

  console.log('2. G1: автоудаление комнаты чистит журнал');
  const evs = []; await ann.connectRealtime((e) => { if (e && e.kind === 'room-pruned') evs.push(e); }); await sleep(300);
  await fox.setRoomRetention(room.id, '15m');
  const old = Date.now() - 3600e3; const cut = all[49].seq;
  hs.store.db.prepare('UPDATE channel_posts SET at=? WHERE roomId=? AND seq<=?').run(old, room.id, cut); // первые 50 «старше часа»
  const r = hs.pruneAll();
  ok(r.journal === 50, 'удалено 50 постов журнала (' + r.journal + ')');
  await sleep(400);
  const e = evs[0];
  ok(e && e.roomId === room.id && !e.upTo && Array.isArray(e.msgIds) && e.msgIds.length === 50, 'участнику онлайн — room-pruned поимённо {msgIds} (2.1.82: без «всё до номера»)');
  const rest = await ann.getChannelHistoryBefore(room.id, 0, 1000);
  ok(rest.length === N - 50 && texts(rest)[0] === 'пост 50', 'в журнале остались только свежие');
  ok(hs.pruneAll().journal === 0, 'повторная чистка — ничего');
  await fox.setRoomRetention(room.id, 'forever');
  hs.store.db.prepare('UPDATE channel_posts SET at=? WHERE roomId=?').run(old, room.id);
  ok(hs.pruneAll().journal === 0, 'срок «вечно» — журнал не трогаем');
  if (ch && ch.id) {
    await fox.postChannel(ch.id, 'старый'); await fox.postChannel(ch.id, 'новый');
    await fox.setRoomRetention(ch.id, '1d');
    const s0 = (await fox.getChannelHistory(ch.id, 0))[0].seq;
    hs.store.db.prepare('UPDATE channel_posts SET at=? WHERE roomId=? AND seq<=?').run(Date.now() - 3 * 86400e3, ch.id, s0);
    ok(hs.pruneAll().journal === 1 && (await fox.getChannelHistory(ch.id, 0)).length === 1, 'канал: старый пост удалён по сроку');
  }
} catch (e) { fail++; console.log('  ✗', e && e.stack || e); } finally { try { hs?.closeAll?.(); } catch {} rmSync(dir, { recursive: true, force: true }); }
console.log(`\njournal-g1g2: ${pass} ok, ${fail} fail`); process.exit(fail ? 1 : 0);
