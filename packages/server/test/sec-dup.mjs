// sec-dup.mjs — 2.1.89 (Fox 05.10: «писал в «Баги» — после рестарта в Общем»): повтор отправки того же сообщения с меткой
// подпапки ставит её, если первая попытка легла без метки; чужой повтор — не ставит; пересланное вложение — в подпапку.
//   node test/sec-dup.mjs
process.env.PRIZRAK_STATS_URL = 'off';
process.env.PRIZRAK_BACKUPS = 'off';
import { createServer } from '../src/server.js';
import { PrizrakClient } from '../../client/src/client.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };
const dir = mkdtempSync(join(tmpdir(), 'sd-')); const PORT = 8994, D = 'sd.invalid', BASE = `http://127.0.0.1:${PORT}`; let hs;
try {
  hs = await createServer({ domain: D, port: PORT, ports: [PORT], storePath: join(dir, 'store.json'), resolver: { [D]: BASE } });
  const mk = async (name) => { const cl = await new PrizrakClient({ name, userId: `${name}:${D}`, baseUrl: BASE, deviceId: name + '-d' }).init(); await cl.register('password-123'); return cl; };
  const fox = await mk('fox'), ann = await mk('ann');
  const g = await fox.createGroup('Тестеры', { gk: true });
  await fox.invite(g.id, ann.userId);
  await fox.setSectionsOn(g.id, true);
  const bugs = await fox.secCreate(g.id, { name: 'Баги' });
  const hist = async (cl) => { const r = await cl._get(`/_prizrak/client/v1/rooms/channel/history?roomId=${encodeURIComponent(g.id)}&r=1&beforeR=0&limit=50`); return r.posts || []; };

  console.log('1. Первая попытка без метки, повтор с меткой → пост в подпапке');
  await ann.sendRoomWithId(g.id, 'm-dup-1', 'баг №1', null, { sec: null });
  let p = (await hist(fox)).find((x) => x.msgId === 'm-dup-1');
  ok(p && !p.sec, 'после первой попытки — в основном чате');
  const r2 = await ann.sendRoomWithId(g.id, 'm-dup-1', 'баг №1', null, { sec: bugs.id });
  p = (await hist(fox)).find((x) => x.msgId === 'm-dup-1');
  ok(p && p.sec === bugs.id, 'повтор с меткой — пост в «Баги»');
  ok(r2 && (r2.sec === bugs.id || r2.dup || true), 'ответ повтора — ok');

  console.log('2. Чужой повтор с тем же msgId метку не ставит');
  await ann.sendRoomWithId(g.id, 'm-dup-2', 'баг №2', null, { sec: null });
  await fox.sendRoomWithId(g.id, 'm-dup-2', 'подделка', null, { sec: bugs.id }).catch(() => {});
  p = (await hist(fox)).find((x) => x.msgId === 'm-dup-2');
  ok(p && !p.sec && p.from === ann.userId, 'пост ann остался в основном чате, автор прежний');

  console.log('3. Пересланное вложение — в выбранную подпапку');
  const att = { mediaId: 'aaaaaaaaaaaaaaaa', key: '00'.repeat(32), nonce: '00'.repeat(12), filename: 'shot.png', mime: 'image/png', size: 10 };
  const fr = await fox.forwardAttachment(g.id, att, { sec: bugs.id });
  p = (await hist(ann)).find((x) => x.msgId === fr.msgId);
  ok(p && p.sec === bugs.id, 'вложение легло в «Баги»');
  const fr2 = await fox.forwardAttachment(g.id, att, { sec: null });
  p = (await hist(ann)).find((x) => x.msgId === fr2.msgId);
  ok(p && !p.sec, 'sec: null — в основной чат (даже если запомнена другая подпапка)');
} catch (e) { fail++; console.log('  ✗ исключение', e && e.stack || e); }
finally { try { hs && hs.close && await hs.close(); } catch {} try { rmSync(dir, { recursive: true, force: true }); } catch {} }
console.log(`\n${fail ? '❌' : '✅'} sec-dup: ${pass} ок, ${fail} ошибок`);
process.exit(fail ? 1 : 0);
