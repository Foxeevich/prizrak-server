// test/drive-dupes.mjs — 2.1.13: драйв подключён к НЕСКОЛЬКИМ узлам (как в живой сети: каждый драйв держит связь
// со всеми координаторами). Узел видит его и своим, и в gossip соседа — раньше это были две записи, чанк получал
// 2 копии вместо rf=3 («70 % целых» не росло). Теперь: флот без дублей, каждый новый чанк — на 3 РАЗНЫХ драйва,
// недоделанный чанк лечение доводит до 3 разных.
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

// Мини-воркер: хранит чанки в Map, отвечает put/get/have. Возвращает управление для тестов.
function fakeWorker(url, capGB = 20, priv = ed25519.utils.randomPrivateKey(), store = new Map()) {
  const driveId = bytesToHex(ed25519.getPublicKey(priv));
  const ws = new WebSocket(url);
  ws.on('open', () => {
    const proto = 'prizrak-drive/1', prizrakId = 'fox:prizrak.im';
    const sig = bytesToHex(ed25519.sign(enc.encode(`${proto}|${driveId}|${prizrakId}|${capGB}`), priv));
    ws.send(JSON.stringify({ t: 'hello', proto, version: '0.1.1', driveId, prizrakId, capacityGB: capGB, bytesStored: 0, chunks: 0, sig }));
  });
  ws.on('message', (d) => {
    let m; try { m = JSON.parse(d.toString()); } catch { return; }
    if (m.t === 'put') {
      const buf = Buffer.from(m.data || '', 'base64');
      if (bytesToHex(blake3(buf)) === m.id) { store.set(m.id, buf); ws.send(JSON.stringify({ t: 'put-ok', id: m.id })); }
      else ws.send(JSON.stringify({ t: 'put-err', id: m.id, reason: 'hash' }));
    } else if (m.t === 'get') {
      const b = store.get(m.id);
      ws.send(JSON.stringify({ t: 'get-res', rid: m.rid, id: m.id, data: b ? b.toString('base64') : null }));
    } else if (m.t === 'have') {
      ws.send(JSON.stringify({ t: 'have-res', rid: m.rid, id: m.id, has: store.has(m.id) }));
    }
  });
  ws.on('error', () => {});
  return { driveId, store, close: () => { try { ws.close(); } catch {} } };
}

async function makeNode(name, peersRef) {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-' + name + '-'));
  let hub;
  const server = createServer({ store: stubStore, identity: { nodeId: name }, getDrive: () => hub });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  hub = new DriveHub({ server, nodeId: name, rf: 3, log: () => {}, graceMs: 0 /* 2.1.11: без паузы перед лечением — проверяем сам долив */, localDir: dir, localCapBytes: 20 * 1024 * 1024 * 1024,
                       publicUrl: base, peers: () => peersRef.list.filter((p) => p !== base) });
  return { name, base, server, hub };
}

(async () => {
  const peersRef = { list: [] };
  const A = await makeNode('A', peersRef);
  const B = await makeNode('B', peersRef);
  peersRef.list = [A.base, B.base];
  const drives = [];
  for (let i = 0; i < 3; i++) {
    const priv = ed25519.utils.randomPrivateKey(); const store = new Map();
    const a = fakeWorker(`ws://127.0.0.1:${A.server.address().port}/drive/v1`, 20 + i * 30, priv, store);
    const b = fakeWorker(`ws://127.0.0.1:${B.server.address().port}/drive/v1`, 20 + i * 30, priv, store);
    drives.push({ id: a.driveId, store, close: () => { a.close(); b.close(); } });
  }
  await wait(400);
  ok(A.hub._ownDrives().length === 3 && B.hub._ownDrives().length === 3, 'каждый из 3 драйвов подключён к обоим узлам');
  await A.hub._gossipFleet(); await B.hub._gossipFleet();
  ok(A.hub.fleet.size === 3, 'сосед рассказал про те же 3 драйва (gossip)');
  const ids = A.hub._fleetEntries().map((e) => e.id);
  ok(ids.length === 3 && new Set(ids).size === 3, 'флот A — 3 записи без дублей (раньше было 6)');
  ok(A.hub._fleetEntries().every((e) => e.local), 'свой драйв — своей записью (кладём напрямую, не через соседа)');

  let bad = 0; const N = 40;
  for (let i = 0; i < N; i++) {
    const data = Buffer.from('dupe-chunk-' + i + '-' + 'y'.repeat(3000));
    const id = bytesToHex(blake3(data));
    const j = await (await fetch(A.base + '/drive/put', { method: 'PUT', body: data })).json();
    const holders = drives.filter((d) => d.store.has(id)).length;
    const rec = A.hub.catalog.get(id);
    if (!j.ok || holders !== 3 || !rec || new Set(rec.targets).size !== 3) bad++;
  }
  ok(bad === 0, `все ${N} новых чанков легли на 3 РАЗНЫХ драйва (rf=3), недоделанных: ${bad}`);
  const h = A.hub.health();
  ok(h.chunks.degraded === 0 && h.chunks.clean === N, 'здоровье: все целые, очередь лечения пуста');

  // старый «недоделанный» чанк (2 копии из-за прежнего дубля) — лечение доводит до 3 разных
  const data = Buffer.from('old-two-copies-' + 'z'.repeat(2000)); const id = bytesToHex(blake3(data));
  await fetch(A.base + '/drive/put', { method: 'PUT', body: data });
  const rec = A.hub.catalog.get(id); const dropId = rec.targets[2];
  drives.find((d) => d.id === dropId).store.delete(id); rec.targets = rec.targets.slice(0, 2);
  A.hub._healthCache = null; ok(A.hub.health().chunks.degraded === 1, 'чанк с двумя копиями виден как «не хватает копий»');
  await A.hub._heal(); await wait(150);
  ok(drives.filter((d) => d.store.has(id)).length === 3 && new Set(A.hub.catalog.get(id).targets).size === 3, 'лечение долило третью копию на третий драйв');

  for (const d of drives) d.close();
  A.hub.close(); B.hub.close(); A.server.close(); B.server.close();
  console.log(`\n✅ drive-dupes.mjs: ${pass} проверок зелёные`);
  process.exit(0);
})().catch((e) => { console.error('❌', e); process.exit(1); });
