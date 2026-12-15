// history-safety.mjs — 2.1.82 (Fox 03.10: «вся история на сервере, потеря сообщений недопустима»).
//   журнал комнаты по номерам (rseq) без дыр: заглушки удалённых и скрытых, headR/minR, сверка heads;
//   срок сервера к истории не применяется — только явное автоудаление комнаты, room-pruned — поимённо;
//   журнал удалений; архив аккаунта (личка) — запечатан ключом аккаунта, версии, удаления, страницы;
//   миграция номеров для старой базы.
//   node test/history-safety.mjs
process.env.PRIZRAK_STATS_URL = 'off';
process.env.PRIZRAK_BACKUPS = 'off';
import { createServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { PrizrakClient } from '../../client/src/client.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dir = mkdtempSync(join(tmpdir(), 'hs-')); const PORT = 8997, D = 'hs.invalid', BASE = `http://127.0.0.1:${PORT}`; let hs;
try {
  console.log('0. Миграция: у старой базы постам проставляются номера по порядку');
  {
    const p0 = join(dir, 'old.json'); const s0 = new Store(p0);
    for (let i = 0; i < 5; i++) s0.appendChannelPost('!a:x', { msgId: 'm' + i, from: 'u:x' });
    s0.appendChannelPost('!b:x', { msgId: 'b0', from: 'u:x' });
    s0.db.exec('UPDATE channel_posts SET rseq=NULL'); s0._meta('rseq:v1', ''); s0._meta('rseq:!a:x', ''); s0._meta('rseq:!b:x', ''); s0.db.close();
    const s1 = new Store(p0);
    const pg = s1.channelPageR('!a:x', { afterR: 0, limit: 10 });
    ok(pg.map((x) => x.rseq).join() === '1,2,3,4,5' && pg[4].msgId === 'm4' && s1.channelHead('!b:x') === 1, 'номера 1…5 по порядку отправки, у каждой комнаты свои');
    const e = s1.appendChannelPost('!a:x', { msgId: 'm5', from: 'u:x' }); ok(e.rseq === 6, 'новый пост — следующий номер');
    s1.db.close();
  }

  hs = await createServer({ domain: D, port: PORT, ports: [PORT], storePath: join(dir, 'store.json'), resolver: { [D]: BASE } });
  const mk = async (name, admin = false) => { const cl = await new PrizrakClient({ name, userId: `${name}:${D}`, baseUrl: BASE, deviceId: name + '-d' }).init(); await cl.register('password-123'); if (admin) hs.store.setAdmin(cl.userId, true); return cl; };
  const fox = await mk('fox', true), ann = await mk('ann'), bob = await mk('bob');

  console.log('1. Журнал по номерам');
  const room = await fox.createGroup('Большая', { gk: true });
  for (const c of [ann, bob]) await fox.invite(room.id, c.userId);
  const sent = []; for (let i = 0; i < 40; i++) sent.push(await (i % 2 ? ann : fox).sendToRoom(room.id, 'п' + i));
  let j = await ann.getJournal(room.id, { beforeR: 0, limit: 15 });
  ok(!j.legacy && j.headR === 40 && j.minR === 1 && j.posts.length === 15 && j.posts[0].rseq === 26 && j.posts[14].rseq === 40 && j.posts[14].text === 'п39' && j.more, 'последние 15: номера 26…40, headR 40, minR 1, есть старее');
  j = await ann.getJournal(room.id, { afterR: 37 });
  ok(j.posts.map((p) => p.rseq).join() === '38,39,40' && !j.more, 'вперёд от 37: 38, 39, 40');

  console.log('2. Удалённый пост — заглушка с тем же номером (не дыра)');
  const victim = j.posts.find((p) => p.rseq === 39);
  await (victim.from === ann.userId ? ann : fox).deleteMessage(victim.msgId, room.id, room.id);
  j = await bob.getJournal(room.id, { afterR: 37 });
  const t = j.posts.find((p) => p.rseq === 39);
  ok(j.posts.length === 3 && t && t.del && t.msgId === victim.msgId && !t.text, 'номер 39 на месте — заглушка {del, msgId}, без текста');
  const old = await bob.getChannelHistory(room.id, 0);
  ok(old.length === 39 && !old.some((p) => p.msgId === victim.msgId), 'старый режим (старые клиенты) заглушек не видит — как раньше');
  const again = await hs.store.getChannelPost(room.id, victim.msgId); ok(!again, 'удалённый — «поста нет» для правки/переноса');
  const dupRes = await (await fetch(`${BASE}/_prizrak/client/v1/rooms/channel/post`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${ann.token}` }, body: JSON.stringify({ roomId: room.id, msgId: victim.msgId, epoch: 1, ct: 'aa', nonce: 'bb' }) })).json().catch(() => ({}));
  ok(dupRes && (dupRes.dup || dupRes.error) && !(await bob.getJournal(room.id, { afterR: 38, limit: 1 })).posts[0].text, 'повтор той же отправки удалённое не воскрешает');

  console.log('3. Закрытая подпапка — заглушка {hidden} для недопущенных');
  await fox.setSectionsOn(room.id, true);
  const sec = await fox.secCreate(room.id, { name: 'Админам', rule: { minRole: 'admin', allow: [] } });
  await fox.sendToRoom(room.id, 'секрет', null, { sec: sec.id });
  j = await bob.getJournal(room.id, { afterR: 40 });
  ok(j.posts.length === 1 && j.posts[0].rseq === 41 && j.posts[0].hidden && !j.posts[0].text, 'участник видит номер 41 заглушкой — без содержимого');
  j = await fox.getJournal(room.id, { afterR: 40 });
  ok(j.posts[0].text === 'секрет', 'допущенный читает');

  const idl = await bob.getJournalIds(room.id, { afterR: 37 });
  ok(idl.items.length === 4 && idl.items[1].del && idl.items[1].msgId && idl.items[3].hidden && !idl.items[3].msgId && idl.items[0].msgId, 'сверка по номерам: 38 есть, 39 удалён (id), 40 есть, 41 скрыт (без id)');
  console.log('4. Сверка: последние номера всех комнат одним запросом');
  const heads = await bob.journalHeads([room.id, '!nope:' + D]);
  ok(heads[room.id] === 41 && !('!nope:' + D in heads), `heads: ${JSON.stringify(heads)}`);

  console.log('5. Срок сервера к истории не применяется; автоудаление комнаты — только явное, поимённо');
  hs.cfg.historyRetention = '1w';
  hs.store.db.prepare('UPDATE channel_posts SET at=? WHERE roomId=?').run(Date.now() - 30 * 86400e3, room.id);
  hs.store.db.prepare('UPDATE history SET at=?').run(Date.now() - 30 * 86400e3);
  const histBefore = hs.store.db.prepare('SELECT COUNT(*) c FROM history').get().c;
  let r = hs.pruneAll();
  ok(r.journal === 0 && (await ann.getJournal(room.id, { beforeR: 0, limit: 1000 })).posts.length === 41, 'срок сервера 1 неделя, у группы автоудаления нет — журнал цел (41)');
  ok(hs.store.db.prepare('SELECT COUNT(*) c FROM history').get().c === histBefore, 'личные строки истории тоже целы');
  const evs = []; await bob.connectRealtime((e) => { if (e && e.kind === 'room-pruned') evs.push(e); }); await sleep(300);
  await fox.setRoomRetention(room.id, '1d');
  r = hs.pruneAll(); await sleep(400);
  ok(r.journal === 41, 'админ группы включил автоудаление 1 день — старое удалено (41)');
  ok(evs.length >= 1 && evs.every((e) => Array.isArray(e.msgIds) && !e.upTo) && evs.reduce((n, e) => n + e.msgIds.length, 0) === 41, 'room-pruned — поимённый список msgId, без «всё до номера»');
  await fox.setRoomRetention(room.id, 'forever');
  await fox.sendToRoom(room.id, 'после');
  j = await ann.getJournal(room.id, { beforeR: 0 });
  ok(j.posts.length === 1 && j.posts[0].rseq === 42 && j.minR === 42 && j.headR === 42, 'номера не начинаются заново: новый пост 42, minR 42 (ниже — удалено сроком)');

  console.log('6. Журнал удалений');
  const del = await (await fetch(`${BASE}/_prizrak/client/v1/admin/deletions`, { headers: { authorization: `Bearer ${fox.token}` } })).json();
  const kinds = (del.items || []).map((x) => x.kind);
  ok(kinds.includes('post-delete') && kinds.includes('retention-room'), 'в журнале: удаление поста и чистка по сроку комнаты (' + kinds.join(', ') + ')');
  ok(!JSON.stringify(del).includes('п1'), 'без содержимого');
  const no = await fetch(`${BASE}/_prizrak/client/v1/admin/deletions`, { headers: { authorization: `Bearer ${ann.token}` } }); ok(no.status === 403, 'только администратору');

  console.log('7. Архив аккаунта (личка)');
  const recs = []; for (let i = 0; i < 250; i++) recs.push({ chat: bob.userId, msgId: 'dm' + i, at: 1000 + i, rec: { id: 'dm' + i, from: i % 2 ? bob.userId : fox.userId, text: 'личка ' + i, ts: 1000 + i } });
  ok(await fox.archivePut(recs) === 250, 'загружено 250 записей');
  ok(await fox.archivePut(recs.slice(0, 10)) === 0, 'повтор той же версии — не пишется');
  const raw = hs.store.db.prepare('SELECT chat, blob FROM archive WHERE userId=? LIMIT 1').get(fox.userId);
  ok(raw && !raw.blob.includes('личка') && !raw.chat.includes('bob') && raw.chat.length === 32, 'сервер не видит ни текста, ни собеседника (chat — HMAC)');
  const fox2 = await new PrizrakClient({ name: 'fox', userId: fox.userId, baseUrl: BASE, deviceId: 'fox-d2' }).init(); fox2.identity = fox.identity; fox2.token = fox.token;
  let all = [], after = 0; for (;;) { const c = await fox2.archiveChanges(after, 100); all.push(...c.items); after = c.next; if (!c.more) break; }
  ok(all.length === 250 && all[0].chat === bob.userId && all[249].rec.text === 'личка 249', 'другое устройство аккаунта читает весь архив (250)');
  const pg = await fox2.archivePage(bob.userId, 0, 50);
  ok(pg.items.length === 50 && pg.items[0].rec.text === 'личка 249' && pg.more, 'страница чата — новые первыми');
  await fox.archivePut([{ chat: bob.userId, msgId: 'dm5', at: 1005, ver: Date.now(), rec: { id: 'dm5', text: 'исправлено', ts: 1005 } }]);
  let ch = await fox2.archiveChanges(after, 100); ok(ch.items.length === 1 && ch.items[0].rec.text === 'исправлено', 'правка — новой версией, приходит другим устройствам');
  after = ch.next;
  await fox.archiveForget(bob.userId, ['dm7']);
  ch = await fox2.archiveChanges(after, 100); ok(ch.items.length === 1 && ch.items[0].del && ch.items[0].msgId === 'dm7', 'удаление — заглушкой, приходит другим устройствам');
  ok(await fox.archivePut([{ chat: bob.userId, msgId: 'dm7', at: 1007, ver: Date.now() + 5, rec: { id: 'dm7', text: 'воскрес?' } }]) === 0, 'удалённое загрузкой со старого устройства не воскресает');
  ok(!(await ann.archiveChanges(0, 10)).items.length, 'чужой архив не виден');
  await fox.archiveForget(bob.userId, null);
  ok(!(await fox2.archivePage(bob.userId, 0, 10)).items.length, '«очистить чат» — весь чат из архива');
  const st = await fox.archiveStats(); ok(st && st.count === 0 && st.max > 0, 'статистика архива');
} catch (e) { fail++; console.log('  ✗', e && e.stack || e); } finally { try { hs?.closeAll?.(); } catch {} rmSync(dir, { recursive: true, force: true }); }
console.log(`\nhistory-safety: ${pass} ok, ${fail} fail`); process.exit(fail ? 1 : 0);
