// forward.mjs — 2.1.83 / клиенты 2.1.179 (десктоп) и 2.1.215 (Android): «переслано от» едет внутри шифра (fw) и
// доходит до получателя в личке, в группе на общем ключе, в старой группе, в канале; пересланное вложение — тоже;
// копия на своих устройствах (sync-sent) — с теми же полями; id вложения можно задать заранее (без дублей эха).
//   node test/forward.mjs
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
const dir = mkdtempSync(join(tmpdir(), 'fw-')); const PORT = 8994, D = 'fw.invalid', BASE = `http://127.0.0.1:${PORT}`; let hs;
try {
  hs = await createServer({ domain: D, port: PORT, ports: [PORT], storePath: join(dir, 'store.json'), resolver: { [D]: BASE } });
  const mk = async (name, dev = name + '-d') => { const cl = await new PrizrakClient({ name, userId: `${name}:${D}`, baseUrl: BASE, deviceId: dev }).init(); await cl.register('password-123'); return cl; };
  const fox = await mk('fox'), ann = await mk('ann'), bob = await mk('bob');
  const evs = { ann: [], bob: [] };
  await ann.connectRealtime((ev) => evs.ann.push(ev)); await bob.connectRealtime((ev) => evs.bob.push(ev)); await sleep(200);
  const wait = async (who, pred, ms = 3000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const x = evs[who].find(pred); if (x) return x; await sleep(50); } return null; };

  console.log('1. Личка: текст с «переслано от»');
  await fox.sendTextWithId(bob.userId, 'fw1', 'новость из канала', null, { fwd: { from: ann.userId, chat: 'Новости   дня' } });
  let e = await wait('bob', (x) => x.kind === 'text' && x.msgId === 'fw1');
  ok(e && e.fwdFrom === ann.userId && e.fwdChat === 'Новости дня', 'получатель видит автора и чат: ' + JSON.stringify(e && { f: e.fwdFrom, c: e.fwdChat }));
  await fox.send(bob.userId, 'обычное');
  e = await wait('bob', (x) => x.kind === 'text' && x.text === 'обычное');
  ok(e && !e.fwdFrom, 'обычное сообщение — без пометки');

  console.log('2. Личка: пересланное вложение');
  const sent = await fox.sendAttachment(bob.userId, new TextEncoder().encode('PNG-данные'), { filename: 'a.png', mime: 'image/png' });
  e = await wait('bob', (x) => x.kind === 'attachment' && x.msgId === sent.msgId);
  const fa = await bob.forwardAttachment(ann.userId, e.attachment, { fwd: { from: fox.userId } });
  e = await wait('ann', (x) => x.kind === 'attachment' && x.msgId === fa.msgId);
  ok(e && e.fwdFrom === fox.userId && e.attachment && e.attachment.filename === 'a.png', 'вложение переслано с автором');

  console.log('3. Группа на общем ключе и старая группа');
  const g = await fox.createGroup('Общая', { gk: true }); await fox.invite(g.id, ann.userId); await sleep(300);
  try { await ann.join(g.id); } catch {}
  await sleep(300);
  const gp = await fox.sendToRoom(g.id, 'в группу', null, { fwd: { from: bob.userId, chat: 'Личка' } });
  const page = await ann.getJournal ? await ann.getJournal(g.id, { beforeR: 0, limit: 20 }) : null;
  const jp = page && (page.posts || []).find((x) => x.msgId === gp.msgId);
  ok(jp && jp.fwdFrom === bob.userId && jp.fwdChat === 'Личка', 'журнал группы на общем ключе: пометка на месте');
  const old = await fox.createGroup('Старая'); await fox.invite(old.id, bob.userId); await sleep(300); try { await bob.join(old.id); } catch {}
  await sleep(300);
  const op = await fox.sendRoomWithId(old.id, 'ow1', 'в старую', null, { fwd: { from: ann.userId } });
  e = await wait('bob', (x) => x.kind === 'text' && x.msgId === 'ow1');
  ok(e && e.fwdFrom === ann.userId && op.msgId === 'ow1', 'старая группа: пометка доходит');

  console.log('4. Канал: пост с пометкой и цитатой');
  const ch = await fox.createChannel('Канал'); await ann.join(ch.id); await sleep(200);
  const cp = await fox.sendToRoom(ch.id, 'репост', null, { fwd: { from: bob.userId, chat: 'Где-то' }, reply: { id: 'x1', from: ann.userId, text: 'цитата' } });
  const hist = await ann.getChannelHistory(ch.id, 0);
  const hp = (hist.posts || hist || []).find ? (hist.posts || hist).find((x) => x.msgId === cp.msgId) : null;
  ok(hp && hp.fwdFrom === bob.userId && hp.fwdChat === 'Где-то' && hp.reply && hp.reply.id === 'x1', 'канал: пометка и цитата (без подпапки) на месте');

  console.log('5. Своё другое устройство: копия с пометкой; id вложения заранее');
  const fox2 = await new PrizrakClient({ name: 'fox', userId: fox.userId, baseUrl: BASE, deviceId: 'fox-d2' }).init();
  await fox2.login('password-123'); const own = []; await fox2.connectRealtime((ev) => own.push(ev)); await sleep(300);
  await fox.sendTextWithId(bob.userId, 'fw2', 'ещё', null, { fwd: { from: ann.userId, chat: 'Ч' } });
  const t0 = Date.now(); let ss = null; while (Date.now() - t0 < 3000 && !ss) { ss = own.find((x) => x.kind === 'sync-sent' && x.inner && x.inner.msgId === 'fw2'); if (!ss) await sleep(50); }
  ok(ss && ss.inner.fwdFrom === ann.userId && ss.inner.fwdChat === 'Ч', 'sync-sent несёт fwdFrom/fwdChat');
  const up = await fox.uploadBlob(new TextEncoder().encode('jpg'), 'image/jpeg');
  const ua = await fox.sendUploadedAttachment(bob.userId, up, 3, { filename: 'b.jpg', mime: 'image/jpeg', msgId: 'pre-set-id-1' });
  ok(ua.msgId === 'pre-set-id-1', 'вложение ушло с заданным заранее id');
  e = await wait('bob', (x) => x.kind === 'attachment' && x.msgId === 'pre-set-id-1');
  ok(!!e, 'получатель получил его под тем же id');
  // 2.1.86 (Fox 04.10): и в группе на общем ключе — через sendAttachment (JS-путь телефона: голосовые, видео-заметки, запасной путь альбома)
  const ga = await fox.sendAttachment(g.id, new TextEncoder().encode('voice'), { filename: 'v.webm', mime: 'audio/webm', voice: true, dur: 2, msgId: 'pre-set-id-2' });
  ok(ga.msgId === 'pre-set-id-2', 'вложение в группу на общем ключе ушло с заданным заранее id (иначе эхо дублировало его в ленте)');
} catch (e) { fail++; console.log('  ✗ исключение:', e && e.stack || e); }
finally { try { hs && hs.closeAll && hs.closeAll(); } catch {} try { rmSync(dir, { recursive: true, force: true }); } catch {} }
console.log(`forward: ${pass} ok, ${fail} fail`); process.exit(fail ? 1 : 0);
