// comments.mjs — 2.1.83 (Fox 03.10: «комментарии к постам в каналах и группах, как в телеге»).
//   включение владельцем/админом (только канал или группа на общем ключе); подписчик канала, которому сам канал закрыт,
//   комментирует; шифр с подписью автора (сервер не видит текст); страницы, счётчики, правка (автор), удаление (автор /
//   модератор), живые события, удаление поста уносит обсуждение, выключили — писать нельзя, бан — нельзя.
//   node test/comments.mjs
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
const dir = mkdtempSync(join(tmpdir(), 'cm-')); const PORT = 8996, D = 'cm.invalid', BASE = `http://127.0.0.1:${PORT}`; let hs;
const err = async (f) => { try { await f(); return null; } catch (e) { return e; } };
try {
  hs = await createServer({ domain: D, port: PORT, ports: [PORT], storePath: join(dir, 'store.json'), resolver: { [D]: BASE } });
  const mk = async (name) => { const cl = await new PrizrakClient({ name, userId: `${name}:${D}`, baseUrl: BASE, deviceId: name + '-d' }).init(); await cl.register('password-123'); return cl; };
  const fox = await mk('fox'), ann = await mk('ann'), bob = await mk('bob'), eve = await mk('eve');

  console.log('1. Канал: включить комментарии, подписчик комментирует');
  const ch = await fox.createChannel('Новости');
  for (const c of [ann, bob]) { await c.join(ch.id); }
  const post = await fox.postChannel(ch.id, 'Вышла версия 2.1.83');
  let e = await err(() => ann.postComment(ch.id, post.msgId, 'рано'));
  ok(e && /выключены/.test(e.message), 'комментарии выключены — писать нельзя: ' + (e && e.message));
  e = await err(() => ann.setRoomSettings(ch.id, { comments: true }));
  ok(!!e, 'включить может только владелец/админ');
  const rs = await fox.setRoomSettings(ch.id, { comments: true });
  ok(rs && rs.comments === true, 'владелец включил «Комментарии»');
  const live = []; await bob.connectRealtime((ev) => { if (String(ev.kind || '').startsWith('comment')) live.push(ev); }); await sleep(150);
  const c1 = await ann.postComment(ch.id, post.msgId, 'Отлично! **жирно**');
  ok(c1.ok && c1.count === 1 && c1.id > 0, 'подписчик (в канал писать не может) оставил комментарий');
  const raw = hs.store.db.prepare('SELECT data FROM comments WHERE msgId=?').get(c1.msgId).data;
  ok(!raw.includes('Отлично'), 'сервер хранит только шифр');
  await sleep(300);
  ok(live.some((x) => x.kind === 'comment' && x.thread === post.msgId && x.text === 'Отлично! **жирно**' && x.from === ann.userId && x.count === 1), 'живое событие у других: расшифровано, автор проверен');
  for (let i = 0; i < 7; i++) await (i % 2 ? fox : bob).postComment(ch.id, post.msgId, 'к' + i, i === 3 ? { reply: { id: c1.msgId, from: ann.userId, text: 'Отлично!' } } : {});
  const pg = await eve.getComments(ch.id, post.msgId).catch((x) => x);
  ok(pg instanceof Error, 'не участник частного канала комментарии не читает');
  const all = await bob.getComments(ch.id, post.msgId, { limit: 5 });
  ok(all.items.length === 5 && all.more && all.count === 8 && all.items[4].text === 'к6', 'последние 5 из 8, есть ещё старее');
  const older = await bob.getComments(ch.id, post.msgId, { before: all.items[0].cid, limit: 5 });
  ok(older.items.length === 3 && !older.more && older.items[0].text === 'Отлично! **жирно**', 'старее — оставшиеся 3');
  const rep = all.items.find((x) => x.text === 'к3');
  ok(rep && rep.reply && rep.reply.id === c1.msgId, 'ответ на комментарий');
  const cnt = await bob.commentCounts(ch.id, [post.msgId, 'nope']);
  ok(cnt.counts[post.msgId] === 8 && !cnt.counts.nope && cnt.comments, 'счётчики по постам');

  console.log('2. Правка, удаление');
  e = await err(() => bob.editComment(ch.id, c1.msgId, 'чужое')); ok(!!e, 'чужой комментарий не править');
  await ann.editComment(ch.id, c1.msgId, 'Отлично, исправил');
  const ed = (await bob.getComments(ch.id, post.msgId, { before: all.items[0].cid })).items[0];
  ok(ed.text === 'Отлично, исправил' && ed.editedAt, 'автор исправил');
  e = await err(() => bob.deleteComment(ch.id, c1.msgId)); ok(!!e, 'рядовой — чужой не удалить');
  const del = await fox.deleteComment(ch.id, c1.msgId); ok(del.ok && del.count === 7, 'владелец удалил чужой комментарий');
  await sleep(200);
  ok(live.some((x) => x.kind === 'comment-del' && x.msgId === c1.msgId && x.count === 7), 'событие удаления со счётчиком');
  const after = await bob.getComments(ch.id, post.msgId, { before: 0, limit: 50 });
  ok(after.count === 7 && after.items.some((x) => x.del && x.msgId === c1.msgId), 'удалённый — заглушкой');

  console.log('3. Бан, выключение, удаление поста');
  await fox._post('/_prizrak/client/v1/rooms/ban', { roomId: ch.id, userId: bob.userId });
  e = await err(() => bob.postComment(ch.id, post.msgId, 'я снова')); ok(!!e, 'забаненный не комментирует');
  await fox.setRoomSettings(ch.id, { comments: false });
  e = await err(() => ann.postComment(ch.id, post.msgId, 'после выключения')); ok(e && /выключены/.test(e.message), 'выключили — нельзя');
  await fox.setRoomSettings(ch.id, { comments: true });
  await fox.deleteMessage(post.msgId, null, ch.id);
  const gone = await ann.getComments(ch.id, post.msgId);
  ok(gone.count === 0 && gone.postGone, 'пост удалён — обсуждение тоже');
  e = await err(() => ann.postComment(ch.id, post.msgId, 'к удалённому')); ok(e && /не найден/.test(e.message), 'к удалённому посту не комментируют');

  console.log('4. Группа на общем ключе в режиме «только чтение» и старая группа');
  const g = await fox.createGroup('Объявления', { gk: true }); await fox.invite(g.id, ann.userId);
  await fox.setRoomReadOnly(g.id, true);
  await fox.setRoomSettings(g.id, { comments: true });
  const gp = await fox.sendToRoom(g.id, 'Собрание в 18:00');
  const gc = await ann.postComment(g.id, gp.msgId, 'Буду');
  const gl = await fox.getComments(g.id, gp.msgId);
  ok(gc.ok && gl.items.length === 1 && gl.items[0].text === 'Буду' && gl.items[0].from === ann.userId, 'участник группы комментирует пост');
  const old = await fox.createGroup('Старая');
  e = await err(() => fox.setRoomSettings(old.id, { comments: true }));
  ok(e && /общем ключе/.test(e.message), 'старая группа (без общего ключа) — нельзя, с подсказкой');
  const dl = hs.store.delLog(50).map((x) => x.kind);
  ok(dl.includes('comment-delete'), 'удаления комментариев — в журнале удалений');
} catch (e) { fail++; console.log('  ✗ исключение:', e && e.stack || e); }
finally { try { hs && hs.closeAll && hs.closeAll(); } catch {} try { rmSync(dir, { recursive: true, force: true }); } catch {} }
console.log(`comments: ${pass} ok, ${fail} fail`); process.exit(fail ? 1 : 0);
