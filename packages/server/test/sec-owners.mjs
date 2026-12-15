// sec-owners.mjs — 2.1.84 (Fox 03.10: «у папок внутри чата — владельцы, только владелец может туда писать; комментарии
// включать для конкретной папки»). Настоящий сервер + клиенты: владельцы подпапки (и вложенных), владелец пишет даже в
// группе «только чтение», остальные — нет; комментарии только у подпапки; владелец подпапки сам переименовывает её и
// включает комментарии, удаляет посты/комментарии в ней; закрытая подпапка — комментарии её ключом.
//   node test/sec-owners.mjs
process.env.PRIZRAK_STATS_URL = 'off';
process.env.PRIZRAK_BACKUPS = 'off';
import { createServer } from '../src/server.js';
import { PrizrakClient } from '../../client/src/client.js';
import { canPostSec, isSecOwner, secCommentsOn } from '../../client/src/room-rights.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };
const err = async (f) => { try { await f(); return null; } catch (e) { return e; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dir = mkdtempSync(join(tmpdir(), 'so-')); const PORT = 8993, D = 'so.invalid', BASE = `http://127.0.0.1:${PORT}`; let hs;
try {
  hs = await createServer({ domain: D, port: PORT, ports: [PORT], storePath: join(dir, 'store.json'), resolver: { [D]: BASE } });
  const mk = async (name) => { const cl = await new PrizrakClient({ name, userId: `${name}:${D}`, baseUrl: BASE, deviceId: name + '-d' }).init(); await cl.register('password-123'); return cl; };
  const fox = await mk('fox'), ann = await mk('ann'), bob = await mk('bob');

  console.log('1. Подпапка с владельцем: пишет только владелец (и владелец группы)');
  const g = await fox.createGroup('Укромное место', { gk: true });
  for (const c of [ann, bob]) await fox.invite(g.id, c.userId);
  await fox.setSectionsOn(g.id, true);
  const music = await fox.secCreate(g.id, { name: 'Музыка', owners: [ann.userId], comments: true });
  const films = await fox.secCreate(g.id, { name: 'Фильмы' });
  let room = await bob.getRoom(g.id);
  const sm = room.sections.find((s) => s.id === music.id);
  ok(sm && sm.owners && sm.owners[0] === ann.userId && sm.comments === true, 'в снимке комнаты: владельцы и «комментарии» подпапки');
  ok(!canPostSec(room, music.id, bob.userId, 'group') && canPostSec(room, music.id, ann.userId, 'group') && canPostSec(room, music.id, fox.userId, 'group'), 'права на клиенте: bob — нет, ann и владелец группы — да');
  let e = await err(() => bob.sendToRoom(g.id, 'можно?', null, { sec: music.id }));
  ok(e && /только её владельцы/.test(e.message), 'bob в «Музыку» не пишет: ' + (e && e.message));
  const raw = { roomId: g.id, msgId: 'raw1', epoch: 1, ct: 'aa', nonce: 'bb', sec: music.id };
  e = await err(() => bob._post('/_prizrak/client/v1/rooms/channel/post', raw));
  ok(e && e.code === 'sec-owners', 'и сервер отказывает напрямую (sec-owners)');
  const p1 = await ann.sendToRoom(g.id, 'Новый альбом!', null, { sec: music.id });
  const p2 = await fox.sendToRoom(g.id, 'И от меня', null, { sec: music.id });
  ok(p1.msgId && p2.msgId, 'владелец подпапки и владелец группы пишут');
  const pf = await bob.sendToRoom(g.id, 'в Фильмы может любой', null, { sec: films.id });
  ok(!!pf.msgId, 'подпапка без владельцев — как обычно');

  console.log('2. Вложенная подпапка наследует владельцев; «только чтение» — владельцу подпапки не мешает');
  const sub = await fox.secCreate(g.id, { name: 'Джаз', parentId: music.id });
  e = await err(() => bob.sendToRoom(g.id, 'джаз', null, { sec: sub.id }));
  ok(e && /владельцы/.test(e.message), 'во вложенную bob тоже не пишет');
  ok(!!(await ann.sendToRoom(g.id, 'джаз от ann', null, { sec: sub.id })).msgId, 'ann — владелец родителя — пишет во вложенную');
  await fox.setRoomReadOnly(g.id, true);
  ok(!!(await ann.sendToRoom(g.id, 'группа только для чтения, а я пишу', null, { sec: music.id })).msgId, 'группа «только чтение» — владелец подпапки всё равно пишет в свою');
  e = await err(() => ann.sendToRoom(g.id, 'в корень', null, {}));
  ok(!!e, 'а в основной чат — нет (только чтение)');
  await fox.setRoomReadOnly(g.id, false);

  console.log('3. Комментарии только у подпапки');
  const c1 = await bob.postComment(g.id, p1.msgId, 'Класс!');
  ok(c1.ok && c1.count === 1, 'bob комментирует пост «Музыки» (комментарии у подпапки, у группы выключены)');
  const root = await fox.sendToRoom(g.id, 'пост в основном чате', null, {});
  e = await err(() => bob.postComment(g.id, root.msgId, 'а тут?'));
  ok(e && e.code === 'comments-off', 'пост основного чата — комментарии выключены');
  e = await err(() => bob.postComment(g.id, pf.msgId, 'а в Фильмах?'));
  ok(e && e.code === 'comments-off', 'подпапка без «комментариев» — тоже нет');

  console.log('4. Владелец подпапки управляет ею сам');
  await ann.secUpdate(g.id, music.id, { name: 'Музыка 🎵', comments: false });
  room = await bob.getRoom(g.id);
  ok(!secCommentsOn(room, music.id), 'ann выключила комментарии в своей подпапке');
  e = await err(() => bob.postComment(g.id, p1.msgId, 'ещё'));
  ok(e && e.code === 'comments-off', '…и они выключены');
  ok((await bob.sectionsOf(g.id)).find((s) => s.id === music.id)?.name === 'Музыка 🎵', 'ann переименовала подпапку');
  e = await err(() => ann.secUpdate(g.id, music.id, { rule: { minRole: 'admin', allow: [] } }));
  ok(e && /владелец и админы/.test(e.message), 'доступ и владельцев меняют только владелец/админы группы');
  e = await err(() => ann.secUpdate(g.id, films.id, { comments: true }));
  ok(!!e, 'чужой подпапкой ann не управляет');
  e = await err(() => bob.secUpdate(g.id, music.id, { comments: true }));
  ok(!!e, 'bob подпапкой «Музыка» не управляет');
  await ann.secUpdate(g.id, music.id, { comments: true });
  const c2 = await fox.postComment(g.id, p1.msgId, 'от владельца группы');
  const del = await ann.deleteComment(g.id, c1.msgId);
  ok(del.ok && del.count === 1, 'ann удалила комментарий bob в своей подпапке');
  e = await err(() => bob.deleteComment(g.id, c2.msgId));
  ok(!!e, 'bob чужой комментарий не удаляет');
  const bobPost = await fox.sendToRoom(g.id, 'пост fox в Музыке', null, { sec: music.id });
  const pd = await ann.deleteMessage(bobPost.msgId, null, g.id).catch((x) => x);
  ok(pd && !(pd instanceof Error) && !hs.store.getChannelPost(g.id, bobPost.msgId), 'владелец подпапки удаляет посты в ней: ' + (pd && pd.message || 'ok'));
  await fox.secUpdate(g.id, music.id, { owners: [] });
  room = await bob.getRoom(g.id);
  ok(!isSecOwner(room, music.id, ann.userId) && canPostSec(room, music.id, bob.userId, 'group') && !!(await bob.sendToRoom(g.id, 'теперь и я', null, { sec: music.id })).msgId, 'владельцев сняли — снова пишут все');

  console.log('5. Закрытая подпапка: комментарии её ключом');
  const diary = await fox.secCreate(g.id, { name: 'Дневник', rule: { minRole: 'owner', allow: [ann.userId] }, owners: [ann.userId], comments: true });
  await sleep(200);
  const dp = await ann.sendToRoom(g.id, 'запись в дневник', null, { sec: diary.id });
  const dc = await fox.postComment(g.id, dp.msgId, 'тайный комментарий', { sec: diary.id });
  const rowc = hs.store.commentGet(g.id, dc.msgId);
  ok(rowc && rowc.post && rowc.post.sk === 1 && rowc.post.sec === diary.id, 'комментарий в закрытой подпапке помечен «ключом подпапки»');
  const dc2 = await ann.postComment(g.id, dp.msgId, 'без подсказки, где пост');
  ok(dc2.ok, 'клиент не знал подпапку — сервер подсказал, комментарий ушёл её ключом');
  const lst = await ann.getComments(g.id, dp.msgId);
  ok(lst.items.length === 2 && lst.items.some((x) => x.text === 'тайный комментарий') && lst.items.some((x) => x.text === 'без подсказки, где пост'), 'допущенные читают комментарии закрытой подпапки');
  e = await err(() => bob.getComments(g.id, dp.msgId));
  ok(e && /Нет доступа/.test(e.message), 'недопущенный — нет');
  const ek = hs.store.commentGet(g.id, dc2.msgId).post;
  ok(ek.sk === 1 && Number(ek.epoch) >= 1, 'и второй тоже ключом подпапки');
  await ann.editComment(g.id, dc2.msgId, 'исправлено', { sec: diary.id });
  ok((await fox.getComments(g.id, dp.msgId)).items.some((x) => x.text === 'исправлено'), 'правка — тем же ключом');

  console.log('6. 2.1.85: владельцы управляют, а «пишут только владельцы» — отдельная галочка');
  const fot = await fox.secCreate(g.id, { name: 'Фото', owners: [ann.userId], write: 'all', comments: false });
  room = await bob.getRoom(g.id);
  const sv = room.sections.find((x) => x.id === fot.id);
  ok(sv && sv.own && sv.own[0] === ann.userId && sv.write === 'all' && !sv.owners, 'в снимке: own=[ann], write=all, owners не отдаётся (старые клиенты не запрут)');
  ok(canPostSec(room, fot.id, bob.userId, 'group') && isSecOwner(room, fot.id, ann.userId), 'клиент: bob пишет, ann — владелец');
  ok(!!(await bob.sendToRoom(g.id, 'пишут все', null, { sec: fot.id })).msgId, 'сервер: bob пишет в «Фото» (пишут все)');
  await ann.secUpdate(g.id, fot.id, { write: 'owners', comments: true });
  room = await bob.getRoom(g.id);
  const sv2 = room.sections.find((x) => x.id === fot.id);
  ok(sv2.write === 'owners' && sv2.owners && sv2.owners[0] === ann.userId && sv2.comments === true, 'ann (владелец подпапки) сама включила «пишут только владельцы» и комментарии');
  e = await err(() => bob.sendToRoom(g.id, 'а теперь?', null, { sec: fot.id }));
  ok(e && /владельцы/.test(e.message), 'bob больше не пишет');
  ok(!!(await ann.sendToRoom(g.id, 'пишу я', null, { sec: fot.id })).msgId && !!(await fox.sendToRoom(g.id, 'и владелец группы', null, { sec: fot.id })).msgId, 'ann и владелец группы пишут');
  e = await err(() => ann.secUpdate(g.id, fot.id, { owners: [ann.userId, bob.userId] }));
  ok(!!e, 'список владельцев ann сама не меняет (только владелец/админы группы)');
  await ann.secUpdate(g.id, fot.id, { write: 'all' });
  ok(!!(await bob.sendToRoom(g.id, 'снова все', null, { sec: fot.id })).msgId, 'ann вернула «пишут все»');
  const mine = await fox.secCreate(g.id, { name: 'Дневник Фокса', write: 'owners' });
  room = await bob.getRoom(g.id);
  ok(!canPostSec(room, mine.id, bob.userId, 'group') && canPostSec(room, mine.id, fox.userId, 'group'), 'без отдельных владельцев + «только владельцы» — пишет только владелец группы');
  e = await err(() => bob.sendToRoom(g.id, 'в дневник', null, { sec: mine.id }));
  ok(!!e, 'сервер тоже не пускает bob');
} catch (e) { fail++; console.log('  ✗ исключение:', e && e.stack || e); }
finally { try { hs && hs.closeAll && hs.closeAll(); } catch {} try { rmSync(dir, { recursive: true, force: true }); } catch {} }
console.log(`sec-owners: ${pass} ok, ${fail} fail`); process.exit(fail ? 1 : 0);
