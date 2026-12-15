// chat-bg.mjs — 2.1.86 (Fox 04.10: «фон чата — на все свои устройства»). Общий фон и фон чата расходятся по своим
// устройствам self-sync'ом; своя картинка — зашифрованная загрузка себе, второе устройство скачивает её по ссылке.
//   node test/chat-bg.mjs
process.env.PRIZRAK_STATS_URL = 'off';
process.env.PRIZRAK_BACKUPS = 'off';
import { createServer } from '../src/server.js';
import { PrizrakClient } from '../../client/src/client.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dir = mkdtempSync(join(tmpdir(), 'bg-')); const PORT = 8996, D = 'bg.invalid', BASE = `http://127.0.0.1:${PORT}`; let hs;
try {
  hs = await createServer({ domain: D, port: PORT, ports: [PORT], storePath: join(dir, 'store.json'), resolver: { [D]: BASE } });
  const fox = await new PrizrakClient({ name: 'fox', userId: `fox:${D}`, baseUrl: BASE, deviceId: 'fox-pc' }).init(); await fox.register('password-123');
  const bob = await new PrizrakClient({ name: 'bob', userId: `bob:${D}`, baseUrl: BASE, deviceId: 'bob-d' }).init(); await bob.register('password-123');
  const fox2 = await new PrizrakClient({ name: 'fox', userId: fox.userId, baseUrl: BASE, deviceId: 'fox-phone' }).init(); await fox2.login('password-123');
  const got = []; await fox2.connectRealtime((ev) => got.push(ev)); const bobGot = []; await bob.connectRealtime((ev) => bobGot.push(ev)); await sleep(200);
  const wait = async (pred, ms = 3000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const x = got.find(pred); if (x) return x; await sleep(50); } return null; };
  await fox.setChatBg('global', { type: 'preset', id: 'ocean' });
  let e = await wait((x) => x.kind === 'chat-bg' && x.scope === 'global');
  ok(e && e.bg && e.bg.type === 'preset' && e.bg.id === 'ocean' && e.at > 0, 'общий фон (градиент) пришёл на второе устройство');
  const jpg = new Uint8Array(70000); for (let i = 0; i < jpg.length; i++) jpg[i] = (i * 7) & 255;
  const r = await fox.setChatBg(bob.userId, { type: 'img', ref: 'i1', dim: 0.2 }, jpg);
  ok(r.bg && r.bg.type === 'img' && r.bg.media && r.bg.media.mediaId && r.bg.media.key, 'картинка загружена зашифрованно, в синке — ссылка и ключ');
  e = await wait((x) => x.kind === 'chat-bg' && x.scope === bob.userId);
  ok(e && e.bg && e.bg.type === 'img' && e.bg.ref === 'i1' && e.bg.dim === 0.2 && e.bg.media.mediaId === r.bg.media.mediaId, 'фон чата с картинкой пришёл на телефон');
  const u8 = await fox2.fetchChatBgImage(e.bg);
  ok(u8 && u8.length === jpg.length && u8[1234] === jpg[1234], 'телефон скачал и расшифровал картинку');
  await fox.setChatBg(bob.userId, null);
  e = await wait((x) => x.kind === 'chat-bg' && x.scope === bob.userId && !x.bg);
  ok(!!e, '«как общий» (снять фон чата) — тоже уходит');
  await sleep(300);
  ok(!bobGot.some((x) => x.kind === 'chat-bg'), 'собеседнику ничего не уходит');
  ok(PrizrakClient.cleanChatBg({ type: 'img', ref: 'x' }) === null && PrizrakClient.cleanChatBg({ type: 'preset', id: 'a'.repeat(100) }) === null, 'мусор в синке отбрасывается');
} catch (e) { fail++; console.log('  ✗ исключение:', e && e.stack || e); }
finally { try { hs && hs.closeAll && hs.closeAll(); } catch {} try { rmSync(dir, { recursive: true, force: true }); } catch {} }
console.log(`chat-bg: ${pass} ok, ${fail} fail`); process.exit(fail ? 1 : 0);
