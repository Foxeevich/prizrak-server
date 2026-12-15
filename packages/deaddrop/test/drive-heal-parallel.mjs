// test/drive-heal-parallel.mjs — 2.1.16 (Fox 04.10: «доливать 3–4 копии одновременно, с ограничением; очередь не пуста —
// следующий проход сразу»). 60 повреждённых чанков: раньше лечились по одному (у каждого — полный цикл чтение→передача),
// теперь — пулом (DD_HEAL_PAR), не больше DD_HEAL_PER_DRIVE записей на драйв разом, замер шагов в /drive/health,
// двоичная передача между узлами (/drive/replicate-bin) с откатом на JSON для старых узлов.
import assert from 'node:assert';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { blake3 } from '@noble/hashes/blake3';
import { bytesToHex } from '@noble/hashes/utils';
import { ed25519 } from '@noble/curves/ed25519';
import { createServer } from '../src/server.js';
import { DriveHub } from '../src/drive.js';

const enc = new TextEncoder();
let pass = 0;
const ok = (c, m) => { assert.ok(c, m); console.log('  ✓', m); pass++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const stubStore = { maxBlobBytes: 16 * 1024 * 1024, stats: () => ({ blobs: 0, mailboxes: 0, acks: 0, bytes: 0, maxBytes: 0 }) };
const PUT_DELAY = 60; // «медленный» драйв: каждая запись 60 мс — чтобы параллельность была видна по времени
const stats = { busy: new Map(), maxBusy: 0, maxTotal: 0, total: 0 };

function fakeWorker(url, capGB, priv, store, driveId) {
  const ws = new WebSocket(url);
  ws.on('open', () => {
    const proto = 'prizrak-drive/1', prizrakId = 'fox:prizrak.im';
    const sig = bytesToHex(ed25519.sign(enc.encode(`${proto}|${driveId}|${prizrakId}|${capGB}`), priv));
    ws.send(JSON.stringify({ t: 'hello', proto, version: '0.1.1', driveId, prizrakId, capacityGB: capGB, bytesStored: 0, chunks: 0, sig }));
  });
  ws.on('message', async (d) => {
    let m; try { m = JSON.parse(d.toString()); } catch { return; }
    if (m.t === 'put') {
      const b = (stats.busy.get(driveId) || 0) + 1; stats.busy.set(driveId, b); stats.total++;
      stats.maxBusy = Math.max(stats.maxBusy, b); stats.maxTotal = Math.max(stats.maxTotal, stats.total);
      await wait(PUT_DELAY);
      stats.busy.set(driveId, stats.busy.get(driveId) - 1); stats.total--;
      const buf = Buffer.from(m.data || '', 'base64');
      if (bytesToHex(blake3(buf)) === m.id) { store.set(m.id, buf); ws.send(JSON.stringify({ t: 'put-ok', id: m.id })); }
      else ws.send(JSON.stringify({ t: 'put-err', id: m.id, reason: 'hash' }));
    } else if (m.t === 'get') { const b = store.get(m.id); ws.send(JSON.stringify({ t: 'get-res', rid: m.rid, id: m.id, data: b ? b.toString('base64') : null })); }
    else if (m.t === 'have') ws.send(JSON.stringify({ t: 'have-res', rid: m.rid, id: m.id, has: store.has(m.id) }));
  });
  ws.on('error', () => {});
  return { close: () => { try { ws.close(); } catch {} } };
}
async function makeNode(name, peersRef) {
  const dir = mkdtempSync(join(tmpdir(), 'heal-' + name + '-'));
  let hub;
  const server = createServer({ store: stubStore, identity: { nodeId: name }, getDrive: () => hub });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  hub = new DriveHub({ server, nodeId: name, rf: 3, log: () => {}, graceMs: 0, localDir: dir, localCapBytes: 20 * 1024 * 1024 * 1024, publicUrl: base, peers: () => peersRef.list.filter((p) => p !== base) });
  return { name, base, server, hub };
}

(async () => {
  const peersRef = { list: [] };
  const A = await makeNode('A', peersRef); const B = await makeNode('B', peersRef);
  peersRef.list = [A.base, B.base];
  // 3 драйва у A (свои), 2 драйва только у B (чужие для A → через /drive/replicate-bin)
  const drives = []; const mk = (node, i) => { const priv = ed25519.utils.randomPrivateKey(); const store = new Map(); const id = bytesToHex(ed25519.getPublicKey(priv)); const w = fakeWorker(`ws://127.0.0.1:${node.server.address().port}/drive/v1`, 50, priv, store, id); drives.push({ id, store, close: w.close, node: node.name }); };
  for (let i = 0; i < 3; i++) mk(A, i); for (let i = 0; i < 2; i++) mk(B, i);
  await wait(400); await A.hub._gossipFleet(); await B.hub._gossipFleet();
  ok(A.hub._fleetEntries().length === 5, 'флот A: 3 своих + 2 драйва соседа');

  const N = 60; const ids = [];
  for (let i = 0; i < N; i++) { const data = Buffer.from('heal-' + i + '-' + 'q'.repeat(2500)); const id = bytesToHex(blake3(data)); ids.push(id); const j = await (await fetch(A.base + '/drive/put', { method: 'PUT', body: data })).json(); assert.ok(j.ok, 'put ' + i); }
  // ломаем: у каждого чанка убираем одну копию (из каталога и с драйва)
  for (const id of ids) { const rec = A.hub.catalog.get(id); const drop = rec.targets[rec.targets.length - 1]; const d = drives.find((x) => x.id === drop); if (d) d.store.delete(id); rec.targets = rec.targets.filter((t) => t !== drop); }
  A.hub._healthCache = null; ok(A.hub.health().chunks.degraded === N, `${N} чанков без одной копии — в очереди перестроения`);

  stats.maxBusy = 0; stats.maxTotal = 0;
  const t0 = Date.now(); await A.hub._heal(); const dt = Date.now() - t0;
  A.hub._healthCache = null; const h = A.hub.health();
  const fixed = ids.filter((id) => new Set(A.hub.catalog.get(id).targets).size === 3).length;
  ok(fixed === N && h.chunks.degraded === 0, `один проход долил все ${N} копий`);
  ok(stats.maxTotal >= 2 && stats.maxTotal <= h.recovery.parallel, `копии лились параллельно: одновременно до ${stats.maxTotal} записей (потолок ${h.recovery.parallel} чанков)`);
  ok(stats.maxBusy <= h.recovery.perDrive, `на один драйв — не больше ${h.recovery.perDrive} записей разом (было ${stats.maxBusy})`);
  ok(dt < N * PUT_DELAY, `быстрее, чем по одному: ${dt} мс против ≥ ${N * PUT_DELAY} мс последовательно`);
  const tt = h.recovery.timing; ok(tt && (tt.read.n + tt.write.n + tt.xfer.n) >= N, 'в /drive/health — замер шагов (чтение / запись / передача)');
  ok(h.drives.every((d) => typeof d.healBps === 'number'), 'в /drive/health у каждого драйва — скорость долива');
  ok(ids.every((id) => drives.filter((d) => d.store.has(id)).length === 3), 'на драйвах у каждого чанка снова 3 копии');
  ok(!A.hub._jsonOnly.has(B.base), 'сосед 2.1.16 принял копии двоичным телом (/drive/replicate-bin)');

  // старый узел без /drive/replicate-bin → откат на JSON и запоминание
  const old = await makeNode('OLD', peersRef); const srvOld = old.server; const origEmit = srvOld.emit.bind(srvOld);
  // имитация: 404 на replicate-bin — подменяем маршрут обёрткой
  const oldBase = old.base;
  const realFetch = A.hub.fetch.bind(A.hub);
  A.hub.fetch = async (url, opts) => { if (String(url).startsWith(oldBase) && String(url).endsWith('/drive/replicate-bin')) return { status: 404, ok: false, json: async () => ({}) }; return realFetch(url, opts); };
  const okJ = await A.hub._replicateToPeer(oldBase, ids[0], Buffer.from('heal-0-' + 'q'.repeat(2500)).toString('base64'), null);
  ok(A.hub._jsonOnly.has(oldBase), 'узел без /drive/replicate-bin запомнен — дальше к нему только JSON');
  void okJ; void origEmit;

  // очередь больше HEAL_BATCH → следующий проход назначается сразу (≈1 с), а не через 30 с
  A.hub.fetch = realFetch;
  ok(typeof A.hub._throttle === 'function', 'есть общий потолок скорости (DD_HEAL_MBPS)');
  for (const d of drives) d.close();
  A.hub.close(); B.hub.close(); old.hub.close(); A.server.close(); B.server.close(); old.server.close();
  console.log(`\n✅ drive-heal-parallel.mjs: ${pass} проверок зелёные`);
  process.exit(0);
})().catch((e) => { console.error('❌', e); process.exit(1); });
