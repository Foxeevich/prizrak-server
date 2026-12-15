// test/drive-fleet.mjs — ФЛОТ: чанк раскладывается на драйвы РАЗНЫХ узлов (кросс-узловой rf,
// учёт места), а при отпадении держателя переписывается с backstop на другой рабочий драйв (heal).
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
function fakeWorker(url, capGB = 20) {
  const priv = ed25519.utils.randomPrivateKey();
  const driveId = bytesToHex(ed25519.getPublicKey(priv));
  const store = new Map();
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
  hub = new DriveHub({ server, nodeId: name, rf: 2, log: () => {}, graceMs: 0 /* 2.1.11: без паузы перед лечением — проверяем сам долив */, localDir: dir, localCapBytes: 20 * 1024 * 1024 * 1024,
                       publicUrl: base, peers: () => peersRef.list.filter((p) => p !== base) });
  return { name, base, server, hub };
}

(async () => {
  const peersRef = { list: [] };
  const A = await makeNode('A', peersRef);
  const B = await makeNode('B', peersRef);
  peersRef.list = [A.base, B.base];

  // A: driveA1; B: driveB1 (по одному драйву на узел — как в реальной сети)
  const a1 = fakeWorker(`ws://127.0.0.1:${A.server.address().port}/drive/v1`);
  const b1 = fakeWorker(`ws://127.0.0.1:${B.server.address().port}/drive/v1`);
  await wait(300);
  ok(A.hub._ownDrives().length === 1 && B.hub._ownDrives().length === 1, 'к каждому узлу подключён свой драйв');

  // gossip: узлы узнают драйвы друг друга
  await A.hub._gossipFleet(); await B.hub._gossipFleet();
  ok(A.hub._fleetEntries().length === 2, 'A видит ФЛОТ из 2 драйвов (свой + драйв узла B через gossip)');
  ok(B.hub._fleetEntries().length === 2, 'B видит ФЛОТ из 2 драйвов');

  // PUT чанка на узел A → rf=2 → должен лечь на driveA1 И на driveB1 (РАЗНЫЕ узлы)
  const data = Buffer.from('fleet-chunk-' + 'x'.repeat(5000));
  const id = bytesToHex(blake3(data));
  const r = await fetch(A.base + '/drive/put', { method: 'PUT', body: data });
  const j = await r.json();
  ok(j.ok && j.id === id, 'PUT принят координатором A (ok, id=BLAKE3)');
  ok(a1.store.has(id), 'копия легла на driveA1 (узел A)');
  ok(b1.store.has(id), 'копия легла на driveB1 (узел B) — КРОСС-УЗЛОВАЯ раскладка ✓');
  ok(A.hub._localHas(id), 'у координатора A есть backstop-копия (источник для лечения)');

  // ── САМОЛЕЧЕНИЕ: узел B «отпадает» ────────────────────────────────────────────
  // Заранее подключаем запасной драйв к A (цель для re-replication)
  const a2 = fakeWorker(`ws://127.0.0.1:${A.server.address().port}/drive/v1`);
  await wait(250);
  // driveB1 «умирает», и A перестаёт видеть его во флоте (симулируем истечение gossip)
  b1.close();
  A.hub.fleet.delete(b1.driveId);
  await wait(150);
  ok(A.hub._fleetEntries().some((e) => e.id === a2.driveId), 'A видит запасной driveA2 во флоте');

  // heal: rf было 2 (A1+B1), B1 отпал → добрать 1 из backstop на живой драйв (driveA2)
  await A.hub._heal();
  await wait(150);
  ok(a2.store.has(id), 'после отпадения узла B чанк переписан с backstop на driveA2 (heal ✓ rf восстановлен)');

  a1.close(); a2.close();
  A.hub.close(); B.hub.close(); A.server.close(); B.server.close();
  console.log(`\n✅ drive-fleet.mjs: ${pass} проверок зелёные`);
  process.exit(0);
})().catch((e) => { console.error('❌', e); process.exit(1); });
