// fav-edit.mjs — 2.1.86 (Fox 04.10: «свои сообщения в Избранном можно редактировать всегда»).
// Правка старше 48 ч: себе (Избранное, свои устройства) — можно; собеседнику — по-прежнему 403.
//   node test/fav-edit.mjs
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
const dir = mkdtempSync(join(tmpdir(), 'fe-')); const PORT = 8995, D = 'fe.invalid', BASE = `http://127.0.0.1:${PORT}`; let hs;
try {
  hs = await createServer({ domain: D, port: PORT, ports: [PORT], storePath: join(dir, 'store.json'), resolver: { [D]: BASE } });
  const mk = async (name, dev = name + '-d') => { const cl = await new PrizrakClient({ name, userId: `${name}:${D}`, baseUrl: BASE, deviceId: dev }).init(); await cl.register('password-123'); return cl; };
  const fox = await mk('fox'), bob = await mk('bob');
  const fox2 = await new PrizrakClient({ name: 'fox', userId: fox.userId, baseUrl: BASE, deviceId: 'fox-d2' }).init(); await fox2.login('password-123');
  const own = []; await fox2.connectRealtime((ev) => own.push(ev)); await sleep(200);
  await fox.sendTextWithId(bob.userId, 'old1', 'старое сообщение');
  // делаем вид, что сообщению месяц
  const orig = hs.store.messageMeta.bind(hs.store);
  hs.store.messageMeta = (id) => { const m = orig(id); return m && (id === 'old1' || id === 'fav1') ? { ...m, at: Date.now() - 30 * 86400e3 } : (id === 'fav1' ? { from: fox.userId, at: Date.now() - 30 * 86400e3 } : m); };
  const e = await err(() => fox.editText(bob.userId, 'old1', 'правка через месяц'));
  ok(e && /48/.test(e.message), 'собеседнику через месяц — нельзя (окно 48 ч): ' + (e && e.message));
  const r = await fox.editText(fox.userId, 'fav1', 'Избранное: правка через месяц');
  ok(r && r.msgId === 'fav1', 'себе (Избранное) через месяц — можно');
  const t0 = Date.now(); let got = null; while (Date.now() - t0 < 3000 && !got) { got = own.find((x) => (x.kind === 'sync-edit' && x.inner && x.inner.msgId === 'fav1') || (x.kind === 'edit' && x.msgId === 'fav1')); if (!got) await sleep(50); }
  ok(!!got, 'правка дошла до второго своего устройства');
  const solo = await mk('solo');
  const r2 = await solo.editText(solo.userId, 'fav2', 'одно устройство');
  ok(r2 && r2.msgId === 'fav2', 'одно устройство — правка в Избранном без ошибки');
} catch (e) { fail++; console.log('  ✗ исключение:', e && e.stack || e); }
finally { try { hs && hs.closeAll && hs.closeAll(); } catch {} try { rmSync(dir, { recursive: true, force: true }); } catch {} }
console.log(`fav-edit: ${pass} ok, ${fail} fail`); process.exit(fail ? 1 : 0);
