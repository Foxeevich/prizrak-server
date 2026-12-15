// sections.mjs — 2.1.80: подпапки (разделы) в группах на общем ключе и каналах + «Закрыть группу паролем».
// Настоящий сервер + клиенты: дерево ≤3, имя зашифровано ключом группы, закрытая подпапка со своим ключом,
// фильтр истории/рассылки для недопущенных, новый допущенный видит всю историю, потеря доступа → новая эпоха,
// перенос сообщения, правка в закрытой, удаление ветки, подпапки в канале, запрос/сброс пароля группы.
//   node test/sections.mjs
process.env.PRIZRAK_STATS_URL = 'off';
import { createServer } from '../src/server.js';
import { PrizrakClient } from '../../client/src/client.js';
import { makeRoom, addParticipant, setRole, publicView } from '../src/rooms.js';
import { createSection, canReadSec, secOpen, readersOf, closedReadersSnapshot, markStaleAfter } from '../src/sections.js';
import { canReadSec as canReadSecC } from '../../client/src/room-rights.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };
const rejects = async (fn, re, m) => { try { await fn(); ok(false, m + ' (не отказало)'); } catch (e) { ok(re.test(String(e.message)), m + ' — ' + e.message); } };

console.log('1. Модель (без сети)');
{
  const o = 'o:x', a = 'a:x', m = 'm:x', z = 'z:x';
  const g = makeRoom({ type: 'group', name: 'G', creator: o, domain: 'x', gk: true }); addParticipant(g, a); addParticipant(g, m); addParticipant(g, z); setRole(g, o, a, 'admin'); setRole(g, o, m, 'moderator');
  g.sectionsOn = true;
  const meta = { ct: 'aa', nonce: 'bb', epoch: 1 };
  const s1 = createSection(g, { meta, rule: { minRole: 'admin' } });
  const s2 = createSection(g, { parentId: s1.id, meta });
  const s3 = createSection(g, { parentId: s2.id, meta });
  let deep = null; try { createSection(g, { parentId: s3.id, meta }); } catch (e) { deep = e.message; }
  ok(/не больше 3/.test(deep || ''), 'вложенность ≤ 3 (' + deep + ')');
  ok(!secOpen(g, s2.id) && canReadSec(g, s2.id, a) && !canReadSec(g, s2.id, z) && !canReadSec(g, s2.id, m), 'подпапка не открытее родителя: «Админы+» → и вложенная закрыта для участника и модератора');
  ok(s1.keyStale === true, 'новая закрытая помечена «нужен ключ» (первый допущенный выпустит)');
  const pv = publicView(g);
  ok(pv.sectionsOn && pv.sections.length === 3 && canReadSecC(pv, s1.id, a) === canReadSec(g, s1.id, a) && canReadSecC(pv, s1.id, z) === false, 'клиент и сервер согласны о доступе');
  ok(readersOf(g, s1.id).sort().join() === [o, a].sort().join(), 'читатели «Админы+»: владелец и админ');
  s1.keyStale = false; const snap = closedReadersSnapshot(g); setRole(g, o, a, 'member');
  ok(markStaleAfter(g, snap) && s1.keyStale, 'админа понизили → у подпапки новая эпоха перед следующей отправкой');
}

const dir = mkdtempSync(join(tmpdir(), 'sec-')); const PORT = 8991, D = 'sec.invalid', BASE = `http://127.0.0.1:${PORT}`; let hs;
try {
  hs = await createServer({ domain: D, port: PORT, ports: [PORT], storePath: join(dir, 'store.json'), resolver: { [D]: BASE } });
  const mk = async (name) => { const cl = await new PrizrakClient({ name, userId: `${name}:${D}`, baseUrl: BASE, deviceId: name + '-d' }).init(); await cl.register('password-123'); return cl; };
  const fox = await mk('fox'), ann = await mk('ann'), bob = await mk('bob'), eve = await mk('eve');

  console.log('2. Группа на общем ключе: включение и дерево');
  const room = await fox.createGroup('Команда', { gk: true });
  for (const c of [ann, bob, eve]) await fox.invite(room.id, c.userId);
  await fox.setRoomRole(room.id, bob.userId, 'admin');
  await rejects(() => fox.secCreate(room.id, { name: 'Проекты' }), /выключены/, 'пока подпапки выключены — создать нельзя');
  await rejects(() => ann.setSectionsOn(room.id, true), /владелец или админ/, 'включить может только владелец/админ');
  await fox.setSectionsOn(room.id, true);
  const proj = await fox.secCreate(room.id, { name: 'Проекты' });
  const design = await fox.secCreate(room.id, { name: 'Дизайн', parentId: proj.id });
  await rejects(() => ann.secCreate(room.id, { name: 'моя' }), /владелец и админы/, 'участник подпапки не создаёт');
  const secs = await ann.sectionsOf(room.id);
  ok(secs.find((s) => s.id === proj.id)?.name === 'Проекты' && secs.find((s) => s.id === design.id)?.parentId === proj.id, 'участник видит дерево и имена (расшифрованы ключом группы)');
  const raw = hs.store.getRoom(room.id).sections.find((s) => s.id === proj.id);
  ok(raw.meta && !JSON.stringify(raw).includes('Проекты'), 'сервер имени подпапки не знает (только шифртекст)');

  console.log('3. Открытая подпапка');
  await ann.sendRoomWithId(room.id, 'm-root', 'в основной чат');
  await ann.sendRoomWithId(room.id, 'm-proj', 'в Проекты', null, { sec: proj.id });
  const h1 = await eve.getChannelHistory(room.id, 0);
  const byId = (h, id) => h.find((x) => x.msgId === id);
  ok(byId(h1, 'm-root') && !byId(h1, 'm-root').sec, 'сообщение основного чата — без подпапки');
  ok(byId(h1, 'm-proj')?.sec === proj.id && byId(h1, 'm-proj').text === 'в Проекты', 'сообщение подпапки помечено ею и читается');

  console.log('4. Закрытая подпапка «Админы+»');
  const adm = await fox.secCreate(room.id, { name: 'Админка', rule: { minRole: 'admin', allow: [] } });
  await bob.sendRoomWithId(room.id, 'm-adm1', 'секрет 1', null, { sec: adm.id });
  const hFox = await fox.getChannelHistory(room.id, 0);
  ok(byId(hFox, 'm-adm1')?.text === 'секрет 1', 'админ пишет, владелец читает');
  const hAnn = await ann.getChannelHistory(room.id, 0);
  ok(!byId(hAnn, 'm-adm1') && byId(hAnn, 'm-proj'), 'участник закрытого не получает вовсе (а открытое — да)');
  await rejects(() => ann.sendRoomWithId(room.id, 'm-x', 'хочу', null, { sec: adm.id }), /доступа|ключ/i, 'участник в закрытую не пишет');
  await rejects(() => ann._secOp(room.id, 'sec-keys', { id: adm.id }), /Нет доступа/, 'и ключа закрытой не получает');
  const post = hs.store.channelHistory(room.id, 0).find((x) => x.msgId === 'm-adm1');
  ok(post.sec === adm.id && post.sk === 1, 'в журнале: метка подпапки и «ключ подпапки»');

  console.log('5. Новый допущенный видит всю историю; потеря доступа → новая эпоха');
  await fox.secUpdate(room.id, adm.id, { rule: { minRole: 'admin', allow: [ann.userId] } });
  await fox.secHeal(room.id);
  const hAnn2 = await ann.getChannelHistory(room.id, 0);
  ok(byId(hAnn2, 'm-adm1')?.text === 'секрет 1', 'ann добавлена в список → читает и старое');
  const ep0 = hs.store.getRoom(room.id).sections.find((s) => s.id === adm.id).keyEpoch;
  await fox.secUpdate(room.id, adm.id, { rule: { minRole: 'admin', allow: [] } });
  { const s0 = hs.store.getRoom(room.id).sections.find((s) => s.id === adm.id); ok(s0.keyStale === true || s0.keyEpoch > ep0, 'ann убрали → новая эпоха ключа (сразу у админа или перед следующей отправкой): ' + ep0 + ' → ' + s0.keyEpoch + (s0.keyStale ? ' (помечена)' : '')); }
  await fox.sendRoomWithId(room.id, 'm-adm2', 'секрет 2', null, { sec: adm.id });
  const sx = hs.store.getRoom(room.id).sections.find((s) => s.id === adm.id);
  ok(sx.keyEpoch === ep0 + 1 && !sx.keyStale, 'эпоха сменена ровно один раз (' + ep0 + ' → ' + sx.keyEpoch + ')');
  const hAnn3 = await ann.getChannelHistory(room.id, 0);
  ok(!byId(hAnn3, 'm-adm2') && !byId(hAnn3, 'm-adm1'), 'ann больше ничего из закрытой не получает');
  const keysAnn = Object.keys(ann.channelKeys[PrizrakClient.secKeyRoom(room.id, adm.id)] || {});
  ok(!keysAnn.includes(String(sx.keyEpoch)), 'и ключа новой эпохи у неё нет (были: ' + keysAnn.join(',') + ')');
  const hBob = await bob.getChannelHistory(room.id, 0);
  await bob.ensureSecKeys(room.id, adm.id, true);
  const hBob2 = await bob.getChannelHistory(room.id, 0);
  ok(byId(hBob2, 'm-adm2')?.text === 'секрет 2', 'второй админ читает новое (ключ новой эпохи ему выдан)' + (byId(hBob, 'm-adm2') ? '' : ''));

  console.log('6. Понижение админа → новая эпоха; правка в закрытой');
  await fox.setRoomRole(room.id, bob.userId, 'member');
  ok(hs.store.getRoom(room.id).sections.find((s) => s.id === adm.id).keyStale === true, 'bob понижен → «новый ключ»');
  await fox.editRoom(room.id, 'm-adm2', 'секрет 2 (правка)', null, { sec: adm.id });
  const hFox2 = await fox.getChannelHistory(room.id, 0);
  ok(byId(hFox2, 'm-adm2')?.text === 'секрет 2 (правка)', 'правка в закрытой — её ключом, читается');
  ok(!byId(await bob.getChannelHistory(room.id, 0), 'm-adm2'), 'bob после понижения закрытого не видит');

  console.log('7. Перенос сообщения между подпапками');
  const pr = hs.store.getChannelPost(room.id, 'm-proj');
  await fox.moveToSection(room.id, 'm-proj', pr.seq, adm.id);
  const hEve = await eve.getChannelHistory(room.id, 0);
  ok(!byId(hEve, 'm-proj'), 'перенесли в закрытую — участник больше не видит');
  const hFox3 = await fox.getChannelHistory(room.id, 0);
  ok(byId(hFox3, 'm-proj')?.sec === adm.id && byId(hFox3, 'm-proj').text === 'в Проекты' && !byId(hFox3, 'm-proj').error, 'у владельца — в новой подпапке, подпись автора (ann) сходится');
  await fox.moveToSection(room.id, 'm-proj', pr.seq, null);
  ok(byId(await eve.getChannelHistory(room.id, 0), 'm-proj') && !byId(await eve.getChannelHistory(room.id, 0), 'm-proj').sec, 'обратно в основной чат — снова видно всем');
  await rejects(() => ann.moveToSection(room.id, 'm-root', hs.store.getChannelPost(room.id, 'm-root').seq, proj.id), /владелец и админы|Нет доступа/, 'участник не переносит');

  console.log('8. Удаление ветки');
  await ann.sendRoomWithId(room.id, 'm-des', 'в Дизайн', null, { sec: design.id });
  const del = await fox.secDelete(room.id, proj.id);
  ok(del.deleted.length === 2 && del.posts >= 1, 'удалены «Проекты» и вложенный «Дизайн» (постов: ' + del.posts + ')');
  ok(!byId(await fox.getChannelHistory(room.id, 0), 'm-des'), 'посты удалённой ветки из журнала ушли');
  await rejects(() => ann.sendRoomWithId(room.id, 'm-y', 'x', null, { sec: design.id }), /не найдена|удален/i, 'писать в удалённую — нельзя');

  console.log('9. Канал с подпапками');
  const ch = await fox.createChannel('Новости');
  for (const c of [ann, eve]) await fox.invite(ch.id, c.userId);
  await fox.setSectionsOn(ch.id, true);
  const s1 = await fox.secCreate(ch.id, { name: 'Анонсы' });
  const s2 = await fox.secCreate(ch.id, { name: 'Для своих', rule: { minRole: 'owner', allow: [ann.userId] } });
  await fox.postChannel(ch.id, 'анонс', null, { sec: s1.id });
  await fox.postChannel(ch.id, 'только своим', null, { sec: s2.id });
  const ca = await ann.getChannelHistory(ch.id, 0), ce = await eve.getChannelHistory(ch.id, 0);
  ok(ca.some((x) => x.text === 'анонс' && x.sec === s1.id) && ca.some((x) => x.text === 'только своим' && x.sec === s2.id), 'канал: допущенный подписчик читает обе');
  ok(ce.some((x) => x.text === 'анонс') && !ce.some((x) => x.text === 'только своим'), 'канал: остальные — только открытую');
  await rejects(() => ann.postChannel(ch.id, 'я', null, { sec: s1.id }), /нельзя|прав|канал/i, 'подписчик в канал не пишет и в подпапку тоже');

  console.log('10. Выключение подпапок: спрятать (данные остаются) или удалить все');
  await fox.setSectionsOn(room.id, false);
  ok(hs.store.getRoom(room.id).sections.length === 1 && !(await ann.getRoom(room.id)).sectionsOn, 'выключили — спрятаны, но не удалены');
  await rejects(() => ann.sendRoomWithId(room.id, 'm-z', 'x', null, { sec: adm.id }), /не найдена|доступа/i, 'в спрятанную писать нельзя');
  await fox.setSectionsOn(room.id, true);
  const da = await fox.secDeleteAll(room.id);
  ok(da.deleted.length === 1 && !hs.store.getRoom(room.id).sections.length && !hs.store.getRoom(room.id).sectionsOn, '«удалить все» — разделы и их журнал удалены, тумблер выключен');

  console.log('11. Подпапки только у групп на общем ключе и каналов');
  const old = await fox.createGroup('Старая', { gk: false });
  await rejects(() => fox.setSectionsOn(old.id, true), /общем ключе/, 'попарная группа — сначала перевести на общий ключ');

  console.log('12. «Закрыть группу паролем»: запрос и сброс');
  await rejects(() => ann.lockRequestReset(room.id, true), /не включён/, 'пока не включено — запроса нет');
  await fox.setRoomSettings(room.id, { pwLock: true });
  await ann.lockRequestReset(room.id, true);
  let rv = await fox.getRoom(room.id);
  ok(rv.pwLock && rv.lockReqs.length === 1 && rv.lockReqs[0].userId === ann.userId && rv.lockReqs[0].appPw === true, 'админ видит запрос «подтверждено паролем Призрака»');
  await rejects(() => eve.lockResetMember(room.id, ann.userId), /владелец или админ/, 'участник чужой пароль не сбрасывает');
  await fox.lockResetMember(room.id, ann.userId);
  rv = await ann.getRoom(room.id);
  ok(rv.lockReset[ann.userId] === 1 && !rv.lockReqs.length, 'сброс: счётчик у ann = 1, запрос снят');
  await rejects(() => fox.setRoomSettings(ch.id, { pwLock: true }), /частную группу/, 'канал паролем не закрывается');
  await fox.setRoomSettings(room.id, { privacy: 'public' });
  ok(!(await fox.getRoom(room.id)).pwLock, 'публичная группа — замка нет');
} catch (e) { fail++; console.log('  ✗', e && e.stack || e); } finally { try { hs?.closeAll?.(); } catch {} rmSync(dir, { recursive: true, force: true }); }
console.log(`\nsections: ${pass} ok, ${fail} fail`); process.exit(fail ? 1 : 0);
