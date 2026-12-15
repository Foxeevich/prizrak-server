// Волна 2 (26.09.2026): адаптивный параллелизм частей и очередь загрузок «новое первым».
import test from 'node:test';
import assert from 'node:assert/strict';
import { runPump, splitParts, partSizeFor } from '../src/media-pump.js';
import { MediaQueue } from '../src/media-queue.js';

test('нарезка частей: размер зависит от файла, части покрывают всё', () => {
  assert.equal(partSizeFor(1e6), 256 * 1024); assert.equal(partSizeFor(20e6), 512 * 1024); assert.equal(partSizeFor(100e6), 1024 * 1024); assert.equal(partSizeFor(2e9), 2 * 1024 * 1024);
  const parts = splitParts(1000000, 300000);
  assert.deepEqual(parts.map((p) => [p.off, p.len]), [[0, 300000], [300000, 300000], [600000, 300000], [900000, 100000]]);
  assert.deepEqual(splitParts(0), []);
});

test('быстрый канал: соединений становится больше; медленный — не больше одного', async () => {
  let clock = 0; const now = () => clock; const sleep = async () => {};
  const tasks = splitParts(40 * 256 * 1024, 256 * 1024);
  // быстрый: каждая часть 100 мс
  let peak = 0, inFlight = 0;
  const st = await runPump(tasks, async () => { inFlight++; peak = Math.max(peak, inFlight); clock += 100; await Promise.resolve(); inFlight--; }, { maxConc: 6, now, sleep });
  assert.ok(st.maxConcUsed >= 3, 'должно вырасти: ' + st.maxConcUsed);
  // медленный: часть 9 с
  clock = 0; const st2 = await runPump(splitParts(6 * 256 * 1024, 256 * 1024), async () => { clock += 9000; }, { maxConc: 6, now, sleep });
  assert.equal(st2.maxConcUsed, 1);
});

test('повтор упавшей части и отмена', async () => {
  const seen = new Map(); let calls = 0;
  await runPump(splitParts(3 * 1024, 1024), async (t) => { calls++; const n = (seen.get(t.index) || 0) + 1; seen.set(t.index, n); if (t.index === 1 && n === 1) throw new Error('сеть'); }, { retries: 2, sleep: async () => {} });
  assert.equal(calls, 4); assert.equal(seen.get(1), 2);
  let cancelled = false;
  await assert.rejects(runPump(splitParts(10 * 1024, 1024), async () => { cancelled = true; }, { isCancelled: () => cancelled, sleep: async () => {} }), (e) => e.cancelled === true);
  // fatal — без повторов
  let c2 = 0; await assert.rejects(runPump(splitParts(2048, 1024), async () => { c2++; throw Object.assign(new Error('413'), { fatal: true }); }, { sleep: async () => {} }));
  assert.equal(c2, 1);
});

test('очередь: новое — перед старым того же яруса; ярус 2 — вне очереди; понижение фона; дедупликация', async () => {
  let clock = 0; const q = new MediaQueue({ concurrency: 1, demoteMs: 200, now: () => clock });
  const order = []; const gates = new Map();
  const job = (k) => () => new Promise((res) => { order.push(k); gates.set(k, res); });
  q.enqueue('a', 0, job('a')); // сразу в работе
  q.enqueue('b', 0, job('b')); q.enqueue('c', 0, job('c')); // c — новее → перед b
  const dup = q.enqueue('c', 0, job('c2')); assert.equal(dup, q.enqueue('c', 0, job('c3')));
  clock = 300; q.enqueue('d', 0, job('d')); // b,c понижены до −1, d выше них
  q.enqueue('p', 2, job('p')); // плеер — первым после a
  gates.get('a')(); await new Promise((r) => setTimeout(r, 0));
  gates.get('p')(); await new Promise((r) => setTimeout(r, 0));
  gates.get('d')(); await new Promise((r) => setTimeout(r, 0));
  gates.get('c')(); await new Promise((r) => setTimeout(r, 0));
  gates.get('b')(); await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(order, ['a', 'p', 'd', 'c', 'b']);
  assert.equal(q.size, 0);
});

test('очередь: bump поднимает ярус, cancel снимает ожидающее', async () => {
  const q = new MediaQueue({ concurrency: 1 }); const order = []; const gates = new Map();
  const job = (k) => () => new Promise((res) => { order.push(k); gates.set(k, res); });
  q.enqueue('a', 0, job('a')); q.enqueue('b', 0, job('b')); q.enqueue('c', 0, job('c'));
  assert.equal(q.bump('b', 1), true);
  const pc = q.enqueue('c', 0, job('c')); assert.equal(q.cancel('c'), true); await assert.rejects(pc, (e) => e.cancelled === true);
  gates.get('a')(); await new Promise((r) => setTimeout(r, 0)); gates.get('b')(); await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(order, ['a', 'b']);
});
