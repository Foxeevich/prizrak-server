// gone-recipient.mjs — 2.1.66: получателя нет / удалил аккаунт / памятный / сервер получателя лежит.
// Раньше: локально и по федерации конверт клался «никому» (отправителю ✓✓), без ключей — «отправлено» молча,
// мёртвый сервер — вечные 🕐. Теперь: 404/410 с кодом, без очереди; мёртвый сервер — очередь + «stale» через сутки.
process.env.PRIZRAK_FED_STALE_MS = '1500';
import { createServer } from '../src/server.js';
import { PrizrakClient } from '../../client/src/client.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };
const dirA = mkdtempSync(join(tmpdir(), 'goneA-')), dirB = mkdtempSync(join(tmpdir(), 'goneB-'));
const PA = 8993, PB = 8994, DA = 'ga.invalid', DB = 'gb.invalid';
const BA = `http://127.0.0.1:${PA}`, BB = `http://127.0.0.1:${PB}`;
const resolver = { [DA]: BA, [DB]: BB };
const errOf = async (f) => { try { await f(); return null; } catch (e) { return e; } };
let A, B;
try {
  A = await createServer({ domain: DA, port: PA, ports: [PA], storePath: join(dirA, 'store.json'), resolver });
  B = await createServer({ domain: DB, port: PB, ports: [PB], storePath: join(dirB, 'store.json'), resolver });
  const mk = async (name, dom, base) => { const c = await new PrizrakClient({ name, userId: `${name}:${dom}`, baseUrl: base, deviceId: name + '-dev' }).init(); await c.register('password-123'); await c.publishDevice(); return c; };
  const fox = await mk('fox', DA, BA), ann = await mk('ann', DA, BA), eve = await mk('eve', DA, BA), bob = await mk('bob', DB, BB), zed = await mk('zed', DB, BB);

  // 1) локально: такого пользователя нет
  let e = await errOf(() => fox.sendTextWithId(`nobody:${DA}`, 'm1', 'привет'));
  ok(e && e.code === 'no-such-user' && e.gone, 'локальный несуществующий → no-such-user: ' + (e && e.message));
  ok((await fox.peerState(`nobody:${DA}`, { fresh: true })).state === 'no-such-user', 'peerState локального несуществующего');
  // 2) по федерации: на сервере B такого нет
  e = await errOf(() => fox.sendTextWithId(`ghost:${DB}`, 'm2', 'привет'));
  ok(e && e.code === 'no-such-user', 'несуществующий на другом сервере → no-such-user: ' + (e && e.message));
  ok((await fox.peerState(`ghost:${DB}`, { fresh: true })).state === 'no-such-user', 'peerState удалённого несуществующего');
  ok((await fox.peerState(bob.userId, { fresh: true })).state === 'ok', 'peerState живого — ok');
  // сырой конверт мимо ключей (старая сессия) — сервер не кладёт «никому» и не отвечает ✓
  const raw = await fetch(`${BA}/_prizrak/client/v1/send`, { method: 'POST', headers: fox._headers(), body: JSON.stringify({ type: 'message', to: `ghost:${DB}`, msgId: 'raw1', payload: 'x' }) });
  const rawD = await raw.json();
  ok(raw.status === 404 && rawD.code === 'no-such-user', 'конверт «никому» на чужой сервер: 404 no-such-user, без очереди');
  ok(!A.store.outboxAll().length, 'очередь федерации пуста');
  // 3) удалил аккаунт — живая сессия есть, конверт уходит, а сервер получателя отвечает 410
  await bob.sendTextWithId(ann.userId, 'b1', 'привет, Анна');
  await fox.sendTextWithId(ann.userId, 'f1', 'привет, Анна');
  A.store.putTombstone(ann.userId, { reason: 'self', state: 'deleted', at: 1700000000000 });
  e = await errOf(() => bob.sendTextWithId(ann.userId, 'b2', 'ты тут?'));
  ok(e && e.code === 'user-deleted' && e.deletedAt === 1700000000000, 'по федерации в удалённый аккаунт → user-deleted: ' + (e && e.message));
  e = await errOf(() => fox.sendTextWithId(ann.userId, 'f2', 'ты тут?'));
  ok(e && e.code === 'user-deleted', 'локально в удалённый аккаунт → user-deleted');
  const hb = await fetch(`${BA}/_prizrak/client/v1/bundle?userId=${encodeURIComponent(ann.userId)}`, { headers: fox._headers() });
  ok(hb.status === 410 && (await hb.json()).code === 'user-deleted', 'bundle удалённого → 410');
  const st = await bob.peerState(ann.userId, { fresh: true });
  ok(st.state === 'user-deleted' && st.deletedAt === 1700000000000, 'peerState удалённого по федерации (с датой)');
  e = await errOf(() => bob.sendAttachment(ann.userId, new Uint8Array([1, 2, 3]), { filename: 'a.jpg', mime: 'image/jpeg' }));
  ok(e && e.code === 'user-deleted', 'вложение удалённому — отказ до загрузки');
  // 4) памятный
  A.store.putTombstone(eve.userId, { reason: 'legacy', state: 'memorial', diedOn: '2026-09-01' });
  const sm = await bob.peerState(eve.userId, { fresh: true });
  ok(sm.state === 'user-memorial' && sm.diedOn === '2026-09-01', 'памятный: user-memorial + дата смерти');
  e = await errOf(() => fox.sendTextWithId(eve.userId, 'f3', 'помним'));
  ok(e && e.code === 'user-memorial', 'писать памятному нельзя');
  // 5) квитанции/доставка до удалённого — gaps с пометкой gone
  const gp = await fox.deliveryGaps(ann.userId, ['f1']);
  ok(gp && gp.gone === 'user-deleted', 'delivery-gaps сообщает gone');
  // 6) сервер получателя лежит → очередь, через «сутки» (тест: 1.5 с) — stale; ожил и сказал «нет такого» → dlv gone
  await fox.sendTextWithId(zed.userId, 'z0', 'привет'); // сессия есть
  B.closeAll(); await sleep(300);
  const r1 = await fox.sendTextWithId(zed.userId, 'z1', 'ты где?');
  ok(r1.queued && !r1.stale, 'сервер лежит: сообщение в очереди');
  ok((await fox.peerState(zed.userId, { fresh: true })).state === 'unreachable', 'peerState: сервер недоступен');
  await sleep(1700);
  const r2 = await fox.sendTextWithId(zed.userId, 'z2', 'алло');
  ok(r2.queued && r2.stale, 'сервер молчит дольше порога → stale');
  await A.drainOutbox();
  let evs = await fox.receive();
  const stEv = evs.filter((x) => x.kind === 'delivery-status' && x.state === 'stale');
  ok(stEv.some((x) => x.msgIds.includes('z1') && x.peer === zed.userId), 'отправителю — «сервер получателя не отвечает» (dlv stale)');
  // сервер ожил, а zed тем временем удалил аккаунт
  B = await createServer({ domain: DB, port: PB, ports: [PB], storePath: join(dirB, 'store.json'), resolver });
  B.store.putTombstone(zed.userId, { reason: 'self', state: 'deleted' });
  await sleep(200);
  await A.drainOutbox();
  ok(!A.store.outboxAll().some((x) => x.body && x.body.to === zed.userId), 'очередь к удалённому снята');
  evs = await fox.receive();
  ok(evs.some((x) => x.kind === 'delivery-status' && x.state === 'gone' && x.code === 'user-deleted' && x.msgIds.includes('z2')), 'отправителю — «аккаунт удалён» (dlv gone)');
  ok((await fox.peerState(zed.userId)).state === 'user-deleted', 'кэш состояния обновлён событием');
  // живые не задеты
  const rOk = await fox.sendTextWithId(bob.userId, 'ok1', 'всё хорошо');
  ok(rOk.delivered, 'живому по федерации — как обычно');
} catch (e) { fail++; console.log('  ✗ исключение:', e.stack || e.message); }
finally { try { A?.closeAll?.(); } catch {} try { B?.closeAll?.(); } catch {} try { rmSync(dirA, { recursive: true, force: true }); rmSync(dirB, { recursive: true, force: true }); } catch {} }
console.log(`\ngone-recipient: ${pass} ok, ${fail} fail`);
process.exit(fail ? 1 : 0);
