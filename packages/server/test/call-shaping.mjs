// call-shaping.mjs — 2.1.82 (Fox 03.10: «во время звонка заливаешь фото — звук как зажёванная пластинка»):
// пока идёт звонок, вложение грузится одним соединением кусками по 64 КБ с паузами, темп — по задержке звонка.
//   node test/call-shaping.mjs
process.env.PRIZRAK_STATS_URL = 'off';
import { createServer } from '../src/server.js';
import { PrizrakClient } from '../../client/src/client.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };
const dir = mkdtempSync(join(tmpdir(), 'shp-')); const PORT = 8995, D = 'shp.invalid', BASE = `http://127.0.0.1:${PORT}`; let hs;
try {
  hs = await createServer({ domain: D, port: PORT, ports: [PORT], storePath: join(dir, 'store.json'), resolver: { [D]: BASE } });
  const mk = async (name) => { const cl = await new PrizrakClient({ name, userId: `${name}:${D}`, baseUrl: BASE, deviceId: name + '-d' }).init(); await cl.register('password-123'); return cl; };
  const fox = await mk('fox'), ann = await mk('ann');
  const watch = (cl) => { const st = { inFlight: 0, max: 0, sizes: [] }; const orig = cl._postRaw.bind(cl); cl._postRaw = async (path, u8, cat) => { if (path.includes('/media/chunk')) { st.inFlight++; st.max = Math.max(st.max, st.inFlight); st.sizes.push(u8.length); } try { return await orig(path, u8, cat); } finally { if (path.includes('/media/chunk')) st.inFlight--; } }; return st; };
  const bytes = (n, s) => { const u = new Uint8Array(n); for (let i = 0; i < n; i++) u[i] = (i * 31 + s) & 255; return u; };

  console.log('1. Без звонка — как раньше');
  let st = watch(fox); const big = bytes(3 * 1024 * 1024, 1);
  let t0 = Date.now(); let up = await fox.sendAttachment(ann.userId, big, { filename: 'a.jpg', mime: 'image/jpeg' });
  ok(st.max > 1 && Math.max(...st.sizes) >= 256 * 1024, `параллельно (${st.max} соединений), куски ≥ 256 КБ, ${Date.now() - t0} мс`);

  console.log('2. Звонок: одно соединение, 64 КБ, ~128 КБ/с');
  fox.setCallShaping({ video: false });
  st = watch(fox); const ph = bytes(400 * 1024, 2);
  t0 = Date.now(); up = await fox.sendAttachment(ann.userId, ph, { filename: 'p.jpg', mime: 'image/jpeg' }); const dt = Date.now() - t0;
  ok(st.max === 1, 'одно соединение');
  ok(st.sizes.slice(1).every((n) => n <= 64 * 1024), 'куски ≤ 64 КБ');
  ok(dt >= 2200 && dt < 8000, `темп ≈ 128 КБ/с: 400 КБ за ${dt} мс`);
  ok(up.meta && up.meta.enc === 2, 'файл < 1 МБ в звонке — тоже частями (enc 2, без hex всего файла)');
  const got = await ann.fetchAttachment({ ...up.meta });
  ok(got && Buffer.compare(Buffer.from(got), Buffer.from(ph)) === 0, 'получатель открывает файл байт-в-байт');

  console.log('3. Задержка звонка выросла → темп падает');
  let rtt = 300; fox.setCallShaping({ video: false, rtt: () => rtt, base: () => 60 });
  fox._shapeSt = null; await fox._shapePause(64 * 1024, 0); const r1 = fox._shapeSt.rate;
  for (let i = 0; i < 3; i++) await fox._shapePause(1, 0);
  ok(fox._shapeSt.rate < r1 && fox._shapeSt.rate >= 24 * 1024, `темп снижен: ${Math.round(r1 / 1024)} → ${Math.round(fox._shapeSt.rate / 1024)} КБ/с`);
  rtt = 70; const r2 = fox._shapeSt.rate; for (let i = 0; i < 3; i++) await fox._shapePause(1, 0);
  ok(fox._shapeSt.rate > r2, 'задержка вернулась — темп растёт');

  console.log('4. Звонок кончился посреди загрузки — остаток обычным насосом');
  fox.setCallShaping({ video: false }); st = watch(fox); setTimeout(() => fox.setCallShaping(null), 700);
  t0 = Date.now(); up = await fox.sendAttachment(ann.userId, big, { filename: 'b.jpg', mime: 'image/jpeg' });
  ok(Date.now() - t0 < 15000 && st.max > 1, `досылка быстрее (${Date.now() - t0} мс, до ${st.max} соединений)`);
  const got2 = await ann.fetchAttachment({ ...up.meta });
  ok(got2 && Buffer.compare(Buffer.from(got2), Buffer.from(big)) === 0, 'файл цел');
} catch (e) { fail++; console.log('  ✗', e && e.stack || e); } finally { try { hs?.closeAll?.(); } catch {} rmSync(dir, { recursive: true, force: true }); }
console.log(`\ncall-shaping: ${pass} ok, ${fail} fail`); process.exit(fail ? 1 : 0);
