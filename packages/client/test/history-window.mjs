// Волна 1 (26.09.2026): окно ленты вокруг якоря, карта загруженных участков, якорь скролла, очередь чата.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rowsPerScreen, windowAround, recenterAnchor, diffWindow, captureAnchor, restoreAnchor, LoadedRanges, averageRowHeight, MIN_ROWS } from '../src/history-window.js';
import { ChatQueue } from '../src/chat-queue.js';

test('окно вокруг якоря: 4 экрана в каждую сторону, у краёв добирается с другой стороны', () => {
  const rows = rowsPerScreen(800, 40); // 20 строк на экран
  assert.equal(rows, 20);
  const w = windowAround(10000, 5000, rows);
  assert.equal(w.start, 5000 - 80); assert.equal(w.end, 5000 + 81);
  const top = windowAround(10000, 0, rows); assert.equal(top.start, 0); assert.equal(top.end, 161);
  const bot = windowAround(10000, 9999, rows); assert.equal(bot.end, 10000); assert.equal(bot.start, 10000 - 161);
  const small = windowAround(30, 10, rows); assert.deepEqual(small, { start: 0, end: 30 });
  assert.deepEqual(windowAround(0, 0, rows), { start: 0, end: 0 });
  // минимум MIN_ROWS даже при крошечных экранах
  const tiny = windowAround(10000, 5000, 3); assert.ok(tiny.end - tiny.start >= MIN_ROWS);
});

test('перецентровка: только когда видимое ближе 2 экранов к краю окна', () => {
  const rows = 20; const win = { start: 1000, end: 1161 };
  assert.equal(recenterAnchor(win, { first: 1070, last: 1090 }, rows, 10000), -1);
  assert.equal(recenterAnchor(win, { first: 1010, last: 1030 }, rows, 10000), 1020); // близко к верху
  assert.equal(recenterAnchor(win, { first: 1130, last: 1150 }, rows, 10000), 1140); // близко к низу
  assert.equal(recenterAnchor({ start: 0, end: 161 }, { first: 5, last: 25 }, rows, 10000), -1); // окно уже у начала
  const d = diffWindow({ start: 10, end: 20 }, { start: 15, end: 25 });
  assert.deepEqual(d.removed, [10, 11, 12, 13, 14]); assert.deepEqual(d.added, [20, 21, 22, 23, 24]);
});

test('якорь скролла: элемент + смещение переживает вставку сверху и удаление якоря', () => {
  const items = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];
  const an = captureAnchor(items, 2, 17);
  assert.deepEqual(an, { id: 'c', offset: 17, index: 2 });
  const after = [{ id: 'x' }, { id: 'y' }, ...items];
  assert.deepEqual(restoreAnchor(after, an), { index: 4, offset: 17 });
  const removed = [{ id: 'a' }, { id: 'b' }, { id: 'd' }];
  assert.deepEqual(restoreAnchor(removed, an), { index: 2, offset: 17 }); // по прежнему индексу
  assert.deepEqual(restoreAnchor(items, null), { index: 3, offset: 0 });
  assert.equal(restoreAnchor([], an), null);
  assert.equal(averageRowHeight([40, 0, 80, -1]), 60); assert.equal(averageRowHeight([], 64), 64);
});

test('карта загруженного: слияние срезов, запросы старее/новее, дыра для прыжка', () => {
  const r = new LoadedRanges();
  r.add(100, 150).add(200, 260).add(151, 199); // касание → один срез
  assert.deepEqual(r.toJSON().slices, [{ from: 100, till: 260 }]);
  r.add(300, 320);
  assert.equal(r.has(310), true); assert.equal(r.has(280), false);
  assert.equal(r.covers(120, 250), true); assert.equal(r.covers(250, 310), false);
  assert.deepEqual(r.olderRequest(120), { before: 100 });
  assert.deepEqual(r.newerRequest(120), { after: 260 });
  assert.deepEqual(r.olderRequest(280), { before: 280 }); // не загружено — от самой точки
  assert.deepEqual(r.gapAround(280), { from: 261, till: 299 });
  assert.deepEqual(r.gapAround(50), { from: null, till: 99 });
  r.atStart = true; assert.equal(r.olderRequest(120), null); assert.deepEqual(r.olderRequest(310), { before: 300 });
  r.atEnd = true; assert.equal(r.newerRequest(310), null);
  const copy = new LoadedRanges(r.toJSON()); assert.deepEqual(copy.toJSON(), r.toJSON());
});

test('карта: страницы сервера — before/after/around, неполная страница = граница', () => {
  const r = new LoadedRanges();
  r.applyPage([90, 92, 95, 99], { before: 100 }, 4);
  assert.deepEqual(r.toJSON().slices, [{ from: 90, till: 99 }]); assert.equal(r.atStart, false);
  r.applyPage([80, 85], { before: 90 }, 4);
  assert.deepEqual(r.toJSON().slices, [{ from: 80, till: 99 }]); assert.equal(r.atStart, true);
  r.applyPage([101, 104, 107, 110], { after: 99 }, 4);
  assert.deepEqual(r.toJSON().slices, [{ from: 80, till: 110 }]);
  r.applyPage([112], { after: 110 }, 4); assert.equal(r.atEnd, true);
  const j = new LoadedRanges(); j.applyPage([500, 501, 502, 503, 504], { around: 502, before: 2, after: 2 }, 5);
  assert.deepEqual(j.toJSON().slices, [{ from: 500, till: 504 }]); assert.equal(j.atStart, false); assert.equal(j.atEnd, false);
  const k = new LoadedRanges(); k.applyPage([1, 2, 3], { around: 2, before: 5, after: 5 }, 11);
  assert.equal(k.atStart, true); assert.equal(k.atEnd, true);
  const e = new LoadedRanges(); e.applyPage([], { before: 50 }, 40); assert.equal(e.atStart, true);
});

test('очередь чата: загрузка ждёт удаление; удаление во время загрузки → stale; надгробия', async () => {
  const q = new ChatQueue({ now: () => 1000 });
  const log = [];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const p1 = q.run('c1', 'delete', async () => { log.push('del-start'); await sleep(30); log.push('del-end'); return 'deleted'; });
  const p2 = q.run('c1', 'history', async () => { log.push('hist'); return ['a']; });
  assert.equal(q.deleting('c1'), true);
  assert.equal(await p1, 'deleted'); assert.deepEqual(await p2, ['a']);
  assert.deepEqual(log, ['del-start', 'del-end', 'hist']);
  assert.equal(q.deleting('c1'), false);
  // другой чат не ждёт
  const other = await q.run('c2', 'history', async () => 'x'); assert.equal(other, 'x');
  // удаление, поставленное ПОСЛЕ старта загрузки, делает её результат устаревшим
  let release; const gate = new Promise((r) => { release = r; });
  const h = q.run('c3', 'history', async () => { await gate; return ['old']; });
  await sleep(5);
  q.run('c3', 'delete', async () => 'd');
  release(); const res = await h;
  assert.deepEqual(res, { stale: true });
  // надгробия
  q.tombstone('c1', 'm1');
  assert.equal(q.isTombstoned('c1', 'm1'), true); assert.equal(q.isTombstoned('c1', 'm2'), false);
  assert.deepEqual(q.filterPage('c1', [{ id: 'm1' }, { id: 'm2' }]), [{ id: 'm2' }]);
  const j = q.toJSON(); const q2 = ChatQueue.fromJSON(j, { now: () => 1000 });
  assert.equal(q2.isTombstoned('c1', 'm1'), true);
  const late = ChatQueue.fromJSON(j, { now: () => 1000 + 31 * 24 * 3600 * 1000 });
  assert.equal(late.isTombstoned('c1', 'm1'), false); // протухло через месяц
});
