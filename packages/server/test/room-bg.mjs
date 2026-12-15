// room-bg.mjs — 2.1.86 (Fox 04.10: «общий фон группы — задаёт владелец, видят все участники»). Градиент и картинка;
// ключ картинки запечатан ключом группы (сервер его не видит); участник открывает, посторонний — нет; снять фон;
// право — владелец/админ/участник с «Изменением профиля группы», остальным 403.
//   node test/room-bg.mjs
process.env.PRIZRAK_STATS_URL = 'off';
process.env.PRIZRAK_BACKUPS = 'off';
import { createServer } from '../src/server.js';
import { PrizrakClient } from '../../client/src/client.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };
const err = async (f) => { try { await f(); return null; } catch (e) { return e; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dir = mkdtempSync(join(tmpdir(), 'rbg-')); const PORT = 8997, D = 'rbg.invalid', BASE = `http://127.0.0.1:${PORT}`; let hs;
try {
  hs = await createServer({ domain: D, port: PORT, ports: [PORT], storePath: join(dir, 'store.json'), resolver: { [D]: BASE } });
  const mk = async (name) => { const cl = await new PrizrakClient({ name, userId: `${name}:${D}`, baseUrl: BASE, deviceId: name + '-d' }).init(); await cl.register('password-123'); return cl; };
  const fox = await mk('fox'), ann = await mk('ann'), bob = await mk('bob'), out = await mk('out');
  const annEv = []; await ann.connectRealtime((ev) => annEv.push(ev)); await sleep(200);
  const g = await fox.createGroup('Укромное место', { gk: true });
  for (const c of [ann, bob]) await fox.invite(g.id, c.userId);
  await sleep(300);
  let r = await fox.setRoomBg(g.id, { type: 'preset', id: 'forest' });
  ok(r && r.bg && r.bg.type === 'preset' && r.bg.id === 'forest', 'владелец поставил градиент — в снимке комнаты');
  const t0 = Date.now(); let got = null; while (Date.now() - t0 < 3000 && !got) { got = annEv.find((x) => x.kind === 'room-settings' && x.room && x.room.bg && x.room.bg.id === 'forest'); if (!got) await sleep(50); }
  ok(!!got, 'участник получил фон сразу (room-settings)');
  const jpg = new Uint8Array(50000); for (let i = 0; i < jpg.length; i++) jpg[i] = (i * 13) & 255;
  r = await fox.setRoomBg(g.id, { type: 'img', dim: 0.3 }, jpg);
  ok(r.bg && r.bg.type === 'img' && r.bg.media && r.bg.media.ek && !r.bg.media.key && r.bg.dim === 0.3, 'картинка: ключ запечатан ключом группы, открытого ключа на сервере нет');
  const room = await ann.getRoom(g.id);
  const u8 = await ann.fetchRoomBgImage(room);
  ok(u8 && u8.length === jpg.length && u8[777] === jpg[777], 'участник открыл картинку фона');
  const stranger = { ...room }; const e0 = await err(async () => { const x = await out.fetchRoomBgImage(stranger); if (x) throw new Error('got'); });
  ok(!e0 || /got/.test(e0.message) === false, 'посторонний без ключа группы картинку не откроет');
  await fox.setRoomSettings(g.id, { perms: { changeInfo: false } });
  let e = await err(() => bob.setRoomBg(g.id, { type: 'preset', id: 'ocean' }));
  ok(e && /нельзя менять/.test(e.message), 'без права «Изменение профиля группы» участник фон не меняет: ' + (e && e.message));
  await fox.setRoomSettings(g.id, { perms: { changeInfo: true } });
  r = await bob.setRoomBg(g.id, { type: 'preset', id: 'ocean' });
  ok(r.bg && r.bg.id === 'ocean', 'с правом «Изменение профиля группы» — может');
  r = await fox.setRoomBg(g.id, null);
  ok(!r.bg, 'владелец снял фон');
  e = await err(() => fox.setRoomProfile(g.id, { bg: { type: 'img', dim: 0, media: {} } }));
  ok(!!e, 'мусорный фон — отказ');
} catch (e) { fail++; console.log('  ✗ исключение:', e && e.stack || e); }
finally { try { hs && hs.closeAll && hs.closeAll(); } catch {} try { rmSync(dir, { recursive: true, force: true }); } catch {} }
console.log(`room-bg: ${pass} ok, ${fail} fail`); process.exit(fail ? 1 : 0);
