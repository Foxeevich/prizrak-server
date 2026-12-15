// account-delete.mjs — 2.1.67: самоудаление аккаунта (отсрочка, отмена, передача комнат, полная очистка,
// служебная запись: 410, ник занят навсегда, профиль «удалён») + удаление админом + «последнего админа нельзя».
process.env.PRIZRAK_DELETE_GRACE_MS = '800';
import { createServer } from '../src/server.js';
import { PrizrakClient } from '../../client/src/client.js';
import { makeRoom, addParticipant, setRole } from '../src/rooms.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };
const errOf = async (f) => { try { await f(); return null; } catch (e) { return e; } };
const dirA = mkdtempSync(join(tmpdir(), 'delA-')), dirB = mkdtempSync(join(tmpdir(), 'delB-'));
const PA = 8995, PB = 8996, DA = 'da.invalid', DB = 'db.invalid';
const BA = `http://127.0.0.1:${PA}`, BB = `http://127.0.0.1:${PB}`;
const resolver = { [DA]: BA, [DB]: BB };
let A, B;
try {
  A = await createServer({ domain: DA, port: PA, ports: [PA], storePath: join(dirA, 'store.json'), resolver, admins: ['boss'] });
  B = await createServer({ domain: DB, port: PB, ports: [PB], storePath: join(dirB, 'store.json'), resolver });
  const mk = async (name, dom, base) => { const c = await new PrizrakClient({ name, userId: `${name}:${dom}`, baseUrl: base, deviceId: name + '-dev' }).init(); await c.register('password-123'); await c.publishDevice(); return c; };
  const boss = await mk('boss', DA, BA), fox = await mk('fox', DA, BA), ann = await mk('ann', DA, BA), bob = await mk('bob', DA, BA), carl = await mk('carl', DA, BA), zed = await mk('zed', DB, BB);
  // комнаты: G — ann админ (авто → ann), H — выбор «передать bob», C — канал без никого (удалится), R — чужая (на B)
  const G = makeRoom({ type: 'group', name: 'G', creator: fox.userId, domain: DA }); addParticipant(G, bob.userId); addParticipant(G, ann.userId); setRole(G, fox.userId, ann.userId, 'admin'); A.store.saveRoom(G);
  const H = makeRoom({ type: 'group', name: 'H', creator: fox.userId, domain: DA }); addParticipant(H, ann.userId); addParticipant(H, bob.userId); setRole(H, fox.userId, ann.userId, 'admin'); A.store.saveRoom(H);
  const C = makeRoom({ type: 'channel', name: 'C', creator: fox.userId, domain: DA }); A.store.saveRoom(C);
  const M = makeRoom({ type: 'group', name: 'M', creator: ann.userId, domain: DA }); addParticipant(M, fox.userId); A.store.saveRoom(M);
  const R = makeRoom({ type: 'group', name: 'R', creator: zed.userId, domain: DB }); addParticipant(R, fox.userId); B.store.saveRoom(R);
  await ann.sendTextWithId(fox.userId, 'a1', 'привет, фокс');
  await fox.setProfile?.({ displayName: 'Фокс' }).catch?.(() => {});

  let e = await errOf(() => fox.requestAccountDeletion('wrong-pass'));
  ok(e && e.status === 401, 'неверный пароль — отказ');
  const r1 = await fox.requestAccountDeletion('password-123', { rooms: [{ roomId: H.id, action: 'transfer', to: bob.userId }], remoteRooms: [R.id] });
  ok(r1.ok && r1.deleteAt > Date.now(), 'удаление назначено с отсрочкой');
  ok((await fox.accountDeletionStatus()).deleteAt === r1.deleteAt, 'статус: срок виден');
  await fox.cancelAccountDeletion();
  ok((await fox.accountDeletionStatus()).deleteAt === null, 'отмена работает');
  await sleep(1000); await A.runAccountDeletions();
  ok(!!A.store.getAccount(fox.userId), 'после отмены ничего не удалено');
  const lg = await fox.login('password-123'); ok(lg.ok && !lg.deleteAt, 'вход без пометки удаления');
  await fox.requestAccountDeletion('password-123', { rooms: [{ roomId: H.id, action: 'transfer', to: bob.userId }, { roomId: C.id, action: 'delete' }], remoteRooms: [R.id] });
  const lg2 = await new PrizrakClient({ name: 'fox', userId: fox.userId, baseUrl: BA, deviceId: 'fox-dev2' }).init().then((c) => c.login('password-123'));
  ok(lg2.deleteAt > 0, 'при входе приложение узнаёт о назначенном удалении');
  await sleep(1000);
  const done = await A.runAccountDeletions();
  ok(done.length === 1 && done[0].ok && done[0].userId === fox.userId, 'срок вышел — аккаунт удалён');
  const g = A.store.getRoom(G.id), h = A.store.getRoom(H.id), m = A.store.getRoom(M.id), r = B.store.getRoom(R.id);
  ok(g.owner === ann.userId && !g.members.includes(fox.userId), 'G: владелец — старший админ ann, fox ушёл');
  ok(h.owner === bob.userId && !h.members.includes(fox.userId), 'H: по выбору — владелец bob');
  ok(A.store.getRoom(C.id) === null, 'канал без участников удалён');
  ok(!m.members.includes(fox.userId) && m.owner === ann.userId, 'чужая локальная группа M: просто вышел');
  ok(!r.members.includes(fox.userId), 'группа на другом сервере: вышел по федерации');
  ok(!A.store.getAccount(fox.userId) && !A.store.getUser(fox.userId) && !A.store.getDevices(fox.userId).length, 'аккаунт, ключи, устройства стёрты');
  ok(A.store.historySince(fox.userId, 0).length === 0, 'история стёрта');
  ok(A.store.historySince(ann.userId, 0).length >= 0 && A.store.getAccount(ann.userId), 'собеседники не задеты');
  const t = A.store.getTombstone(fox.userId); ok(t && t.state === 'deleted' && t.reason === 'self', 'служебная запись: удалён сам');
  e = await errOf(() => new PrizrakClient({ name: 'x', userId: fox.userId, baseUrl: BA }).init().then((c) => c.login('password-123')));
  ok(e && e.status === 410, 'войти в удалённый нельзя (410)');
  e = await errOf(() => new PrizrakClient({ name: 'x', userId: fox.userId, baseUrl: BA }).init().then((c) => c.register('another-pass-1')));
  ok(e && e.status === 409 && /удалён/.test(e.message), 'ник занят навсегда: ' + (e && e.message));
  e = await errOf(() => ann.sendTextWithId(fox.userId, 'a2', 'ты тут?'));
  ok(e && e.code === 'user-deleted', 'писать удалённому нельзя');
  const pr = await (await fetch(`${BB}/_prizrak/client/v1/profile?userId=${encodeURIComponent(fox.userId)}`)).json();
  ok(pr.deleted === true && !pr.avatar && !pr.displayName, 'профиль по федерации: «удалён», без имени и аватара');
  const sts = await zed.peerStates([fox.userId, ann.userId, `nobody:${DA}`]);
  ok(sts[fox.userId].state === 'user-deleted' && sts[ann.userId].state === 'ok' && sts[`nobody:${DA}`].state === 'no-such-user', 'пачкой по федерации: удалён / ok / нет такого');
  // админ удаляет пользователя сразу
  e = await errOf(() => boss.adminDeleteUser(boss.userId)); ok(e && /Настройки/.test(e.message), 'себя через админку — нельзя');
  e = await errOf(() => ann.adminDeleteUser(carl.userId)); ok(e && e.status === 403, 'не админ — нельзя');
  const ad = await boss.adminDeleteUser(carl.userId);
  ok(ad.ok && A.store.getTombstone(carl.userId).reason === 'admin', 'админ удалил carl');
  // последнего админа удалить нельзя
  e = await errOf(() => boss.requestAccountDeletion('password-123'));
  ok(e && e.code === 'last-admin', 'единственный админ не может удалиться: ' + (e && e.message));
  A.store.setAdmin(ann.userId, true);
  const rb = await boss.requestAccountDeletion('password-123');
  ok(rb.ok && rb.warnings.some((w) => w.code === 'cfg-admin'), 'когда есть другой админ — можно; предупреждение про admins в конфиге');
  await boss.cancelAccountDeletion();
} catch (e) { fail++; console.log('  ✗ исключение:', e.stack || e.message); }
finally { try { A?.closeAll?.(); } catch {} try { B?.closeAll?.(); } catch {} try { rmSync(dirA, { recursive: true, force: true }); rmSync(dirB, { recursive: true, force: true }); } catch {} }
console.log(`\naccount-delete: ${pass} ok, ${fail} fail`);
process.exit(fail ? 1 : 0);
