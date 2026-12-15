// legacy.mjs — 2.1.68: «цифровое наследство»: назначение (2–3 лица, с другого сервера тоже), согласие, молчание →
// вопрос → 2 подтверждения → ожидание → исполнение наследником (дата смерти), памятный аккаунт, письмо, вето админов.
process.env.PRIZRAK_LEGACY_MONTH_MS = '300';   // «месяц» = 0.3 с → 3 мес. = 0.9 с
process.env.PRIZRAK_LEGACY_WAIT_MS = '400';
import { createServer } from '../src/server.js';
import { PrizrakClient } from '../../client/src/client.js';
import { makeRoom, addParticipant } from '../src/rooms.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };
const errOf = async (f) => { try { await f(); return null; } catch (e) { return e; } };
const dirA = mkdtempSync(join(tmpdir(), 'lgA-')), dirB = mkdtempSync(join(tmpdir(), 'lgB-'));
const PA = 8981, PB = 8982, DA = 'la.invalid', DB = 'lb.invalid';
const BA = `http://127.0.0.1:${PA}`, BB = `http://127.0.0.1:${PB}`;
const resolver = { [DA]: BA, [DB]: BB };
const today = new Date().toISOString().slice(0, 10);
let A, B;
try {
  A = await createServer({ domain: DA, port: PA, ports: [PA], storePath: join(dirA, 'store.json'), resolver });
  B = await createServer({ domain: DB, port: PB, ports: [PB], storePath: join(dirB, 'store.json'), resolver });
  const mk = async (name, dom, base) => { const c = await new PrizrakClient({ name, userId: `${name}:${dom}`, baseUrl: base, deviceId: name + '-dev' }).init(); await c.register('password-123'); await c.publishDevice(); return c; };
  const fox = await mk('fox', DA, BA), ann = await mk('ann', DA, BA), bob = await mk('bob', DA, BA), boss = await mk('boss', DA, BA), carl = await mk('carl', DA, BA), zed = await mk('zed', DB, BB);
  A.store.setAdmin(fox.userId, true); A.store.setAdmin(boss.userId, true);
  A.store.credit(fox.userId, 50, { kind: 'test' });
  const G = makeRoom({ type: 'group', name: 'G', creator: fox.userId, domain: DA }); addParticipant(G, bob.userId); A.store.saveRoom(G);

  let e = await errOf(() => fox.legacySet({ trustees: [{ userId: ann.userId, role: 'heir' }] })); ok(e && /2 или 3/.test(e.message), 'одного — мало');
  e = await errOf(() => fox.legacySet({ trustees: [{ userId: ann.userId, role: 'heir' }, { userId: fox.userId }] })); ok(e && /Себя/.test(e.message), 'себя — нельзя');
  e = await errOf(() => fox.legacySet({ trustees: [{ userId: ann.userId, role: 'heir' }, { userId: bob.userId, role: 'heir' }] })); ok(e && /ровно одного/.test(e.message), 'два наследника — нельзя');
  e = await errOf(() => fox.legacySet({ trustees: [{ userId: ann.userId, role: 'heir' }, { userId: zed.userId }], give: { admin: true }, adminHeir: zed.userId })); ok(e && /этого сервера/.test(e.message), 'наследник админства — только со своего сервера');
  const cfg = { trustees: [{ userId: ann.userId, role: 'heir' }, { userId: zed.userId, role: 'witness' }, { userId: bob.userId, role: 'witness' }], silenceMonths: 3, mode: 'memorial', give: { rooms: true, wallet: true, admin: true }, adminHeir: ann.userId };
  const s1 = await fox.legacySet(cfg);
  ok(s1.ok && s1.legacy.trustees.every((t) => t.status === 'pending') && !s1.legacy.armed, 'настроено; все ждут согласия');
  await sleep(300);
  ok((await ann.legacyDuties()).some((d) => d.owner === fox.userId && d.role === 'heir' && d.status === 'pending'), 'наследник видит приглашение');
  ok((await zed.legacyDuties()).some((d) => d.owner === fox.userId && d.role === 'witness'), 'свидетель на другом сервере видит приглашение (федерация)');
  await ann.legacyRespond(fox.userId, 'accept');
  const rz = await zed.legacyRespond(fox.userId, 'accept'); ok(rz.ok && rz.status === 'accepted', 'согласие с другого сервера');
  await bob.legacyRespond(fox.userId, 'decline');
  const g1 = await fox.legacyGet(); ok(g1.legacy.armed && g1.legacy.trustees.find((t) => t.userId === bob.userId).status === 'declined', 'двое согласились — включено; bob отказался');
  await fox.legacySeal(ann.userId, 'Пароль от сервера — в сейфе. Домен продлевать в ноябре.');
  // молчание
  await A.runLegacy(); ok((await fox.legacyGet()).legacy.proc.stage === 'idle', 'пока молчание не вышло — тишина');
  await sleep(1000); await A.runLegacy();
  ok((await fox.legacyGet()).legacy.proc.stage === 'asked', 'молчание вышло — вопрос доверенным');
  await sleep(200);
  ok((await zed.legacyDuties()).find((d) => d.owner === fox.userId).stage === 'asked', 'вопрос дошёл до свидетеля на другом сервере');
  e = await errOf(() => bob.legacyRespond(fox.userId, 'confirm')); ok(e && e.status === 409, 'отказавшийся не подтверждает');
  e = await errOf(() => ann.legacyRespond(fox.userId, 'execute', { diedOn: today })); ok(e && e.status === 409, 'рано исполнять');
  await ann.legacyRespond(fox.userId, 'confirm');
  ok((await fox.legacyGet()).legacy.proc.stage === 'asked', 'одного подтверждения мало');
  const c2 = await zed.legacyRespond(fox.userId, 'confirm'); ok(c2.stage === 'waiting', 'второе подтверждение (с другого сервера) — 30 дней ожидания');
  const v = await boss.adminLegacyVeto(fox.userId); ok(v.ok, 'другой админ отменил передачу админства');
  e = await errOf(() => ann.legacyRespond(fox.userId, 'execute', { diedOn: today })); ok(e && e.status === 409 && /ожидания/.test(e.message), 'во время ожидания — нельзя');
  await sleep(450); await A.runLegacy();
  ok((await fox.legacyGet()).legacy.proc.stage === 'ready', 'ожидание вышло — наследник может исполнить');
  e = await errOf(() => zed.legacyRespond(fox.userId, 'execute', { diedOn: today })); ok(e && e.status === 403, 'свидетель не исполняет');
  e = await errOf(() => ann.legacyRespond(fox.userId, 'execute', { diedOn: '2999-01-01' })); ok(e && /будущем/.test(e.message), 'дата в будущем — нельзя');
  const ex = await ann.legacyRespond(fox.userId, 'execute', { diedOn: today });
  ok(ex.ok && ex.mode === 'memorial' && ex.adminNote === 'vetoed', 'исполнено: памятный, админство не передано (вето)');
  const t = A.store.getTombstone(fox.userId); ok(t && t.state === 'memorial' && t.diedOn === today && t.heir === ann.userId && t.witnesses.length === 2, 'служебная запись: памятный, дата, наследник, свидетели');
  ok(A.store.getRoom(G.id).owner === ann.userId && A.store.getRoom(G.id).members.includes(fox.userId), 'группа — наследнику, памятный остаётся в участниках');
  ok(A.store.wallet(ann.userId).balance >= 50 && A.store.wallet(fox.userId).balance === 0, '👻 перешли наследнику');
  ok(!A.store.getAccount(fox.userId).isAdmin && !A.store.getAccount(ann.userId).isAdmin, 'админство снято с ушедшего, наследнику не выдано (вето)');
  const pr = await (await fetch(`${BB}/_prizrak/client/v1/profile?userId=${encodeURIComponent(fox.userId)}`)).json();
  ok(pr.memorial === true && pr.diedOn === today && pr.displayName, 'профиль по федерации: R.I.P и дата, имя как было');
  ok((await zed.peerState(fox.userId, { fresh: true })).state === 'user-memorial', 'писать памятному нельзя (410)');
  e = await errOf(() => new PrizrakClient({ name: 'x', userId: fox.userId, baseUrl: BA }).init().then((c) => c.login('password-123'))); ok(e && e.status === 410, 'войти в памятный нельзя');
  const L = await ann.legacyOpenSealed(fox.userId); ok(/в сейфе/.test(L.letter), 'наследник открыл запечатанное письмо');
  e = await errOf(() => zed.legacyRespond(fox.userId, 'sealed')); ok(e && e.status === 403, 'свидетелю письмо не отдают');
  const fx = await ann.legacyRespond(fox.userId, 'fix-died-on', { diedOn: today }); ok(fx.ok, 'наследник может поправить дату (30 дней)');
  await sleep(200); ok((await zed.legacyDuties()).find((d) => d.owner === fox.userId).stage === 'done', 'свидетель на другом сервере видит «исполнено»');
  // отмены: «жив» от доверенного и возвращение владельца
  await carl.legacySet({ trustees: [{ userId: ann.userId, role: 'heir' }, { userId: bob.userId }], silenceMonths: 3 });
  await ann.legacyRespond(carl.userId, 'accept'); await bob.legacyRespond(carl.userId, 'accept');
  await sleep(1000); await A.runLegacy(); ok((await carl.legacyGet()).legacy.proc.stage === 'asked', 'carl: вопрос');
  const al = await bob.legacyRespond(carl.userId, 'alive'); ok(al.cancelled && (await carl.legacyGet()).legacy.proc.stage === 'idle', '«жив» — процедура остановлена');
  await sleep(1000); await A.runLegacy(); ok((await carl.legacyGet()).legacy.proc.stage === 'asked', 'после нового срока — снова вопрос');
  A.store.setLastSeen(carl.userId, Date.now()); await A.runLegacy();
  ok((await carl.legacyGet()).legacy.proc.stage === 'idle', 'владелец вернулся — отмена');
  await carl.legacyAway(Date.now() + 3600e3); await sleep(1000); await A.runLegacy();
  ok((await carl.legacyGet()).legacy.proc.stage === 'idle', '«я в отъезде» — отсчёт на паузе');
  await carl.legacyOff(); await sleep(100);
  ok(!(await ann.legacyDuties()).some((d) => d.owner === carl.userId), 'выключил — у доверенных пропало');
} catch (e) { fail++; console.log('  ✗ исключение:', e.stack || e.message); }
finally { try { A?.closeAll?.(); } catch {} try { B?.closeAll?.(); } catch {} try { rmSync(dirA, { recursive: true, force: true }); rmSync(dirB, { recursive: true, force: true }); } catch {} }
console.log(`\nlegacy: ${pass} ok, ${fail} fail`);
process.exit(fail ? 1 : 0);
