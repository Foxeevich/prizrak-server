// media-policy.mjs — 2.1.65: запрет приёма медиа в личке (голосовые/фото/видео/файлы) + исключения.
import { createServer } from '../src/server.js';
import { PrizrakClient } from '../../client/src/client.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };
const dir = mkdtempSync(join(tmpdir(), 'mpol-'));
const PORT = 8991, D = 'mp.invalid', BASE = `http://127.0.0.1:${PORT}`;
let hs;
try {
  hs = await createServer({ domain: D, port: PORT, ports: [PORT], storePath: join(dir, 'store.json'), resolver: { [D]: BASE } });
  const mk = async (name) => { const c = await new PrizrakClient({ name, userId: `${name}:${D}`, baseUrl: BASE, deviceId: name + '-dev' }).init(); await c.register('password-123'); await c.publishDevice(); return c; };
  const fox = await mk('fox'), ann = await mk('ann'), bob = await mk('bob');
  const all = await ann.mediaPolicy(fox.userId, { fresh: true });
  ok(all && all.voice && all.photo && all.video && all.file, 'по умолчанию всё можно');
  const pv = await fox.getPrivacy();
  const saved = await fox.setPrivacy({ ...pv, mediaDeny: { voice: true, photo: false, video: true, file: true }, mediaAllow: [bob.userId, 'мусор'] });
  ok(saved.mediaDeny.voice === true && saved.mediaDeny.photo === false && saved.mediaAllow.length === 1, 'настройки сохранены, мусор отброшен');
  const a = await ann.mediaPolicy(fox.userId, { fresh: true });
  ok(a.voice === false && a.photo === true && a.video === false && a.file === false, 'ann: голосовые/видео/файлы нельзя, фото можно');
  const b = await bob.mediaPolicy(fox.userId, { fresh: true });
  ok(b.voice && b.video && b.file, 'bob — исключение: можно всё');
  let err = null; try { await ann.sendAttachment(fox.userId, new Uint8Array([1, 2, 3]), { filename: 'v.ogg', mime: 'audio/ogg', voice: true }); } catch (e) { err = e; }
  ok(err && err.code === 'media-blocked' && /голосовые/.test(err.message), 'отправка голосового отклонена ДО загрузки: ' + (err && err.message));
  err = null; try { await ann.sendAttachment(fox.userId, new Uint8Array([1, 2, 3]), { filename: 'a.jpg', mime: 'image/jpeg' }); } catch (e) { err = e; }
  ok(!err, 'фото отправляется');
  err = null; try { await bob.sendAttachment(fox.userId, new Uint8Array([1, 2, 3]), { filename: 'v.ogg', mime: 'audio/ogg', voice: true }); } catch (e) { err = e; }
  ok(!err, 'исключению (bob) голосовое можно');
  // получатель сам не принимает запрещённое от старого клиента (в обход проверки)
  ann._mpCache = new Map([[fox.userId, { at: Date.now(), allow: null }]]);
  await ann.sendAttachment(fox.userId, new Uint8Array([4, 5, 6]), { filename: 'x.pdf', mime: 'application/pdf' });
  await sleep(500);
  const evs = await fox.receive();
  const fromAnn = evs.filter((e) => e.from === ann.userId);
  ok(fromAnn.some((e) => e.kind === 'media-refused' && e.mk === 'file'), 'файл от ann у получателя — «не принято», не вложение');
  ok(fromAnn.some((e) => e.kind === 'attachment' && e.attachment.mime === 'image/jpeg'), 'фото от ann пришло');
  ok(evs.some((e) => e.from === bob.userId && e.kind === 'attachment' && e.attachment.voice), 'голосовое от bob (исключение) пришло');
  const self = await fox.mediaPolicy(fox.userId); ok(self === null, 'себе (Избранное) — без проверки');
  ok(PrizrakClient.attMediaKind({ videoNote: true }) === 'video' && PrizrakClient.attMediaKind({ mime: 'video/mp4' }) === 'video' && PrizrakClient.attMediaKind({ mime: 'application/zip' }) === 'file', 'типы вложений');
} catch (e) { fail++; console.log('  ✗ исключение:', e.message); }
finally { try { await hs?.close?.(); } catch {} try { rmSync(dir, { recursive: true, force: true }); } catch {} }
console.log(`\nmedia-policy: ${pass} ok, ${fail} fail`);
process.exit(fail ? 1 : 0);
