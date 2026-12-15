// test/drive-geo.mjs — 2.1.21: ГЕО-разнос копий по зонам отказа (Fox: «4 драйва в одной подсети;
// рухнет подсеть — пропадут все 4 и копий в сети не останется; учесть географию»).
// Проверяем: при rf=3 и зонах {подсеть-1 ×4, подсеть-2, подсеть-3} копии чанка НЕ скапливаются
// в одной подсети, а разносятся по разным зонам (в идеале по одной в каждую).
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

function fakeWorker(url, { capGB = 50, zone = '' } = {}) {
  const priv = ed25519.utils.randomPrivateKey();
  const driveId = bytesToHex(ed25519.getPublicKey(priv));
  const store = new Map();
  const ws = new WebSocket(url);
  ws.on('open', () => {
    const proto = 'prizrak-drive/1', prizrakId = 'fox:prizrak.im';
    const sig = bytesToHex(ed25519.sign(enc.encode(`${proto}|${driveId}|${prizrakId}|${capGB}`), priv));
    ws.send(JSON.stringify({ t: 'hello', proto, version: '2.1.21', driveId, prizrakId, capacityGB: capGB, bytesStored: 0, chunks: 0, zone, sig }));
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
  return { driveId, zone, store, close: () => { try { ws.close(); } catch {} } };
}

(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'geo-'));
  let hub;
  const server = createServer({ store: stubStore, identity: { nodeId: 'A' }, getDrive: () => hub });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  // localDir=null → без backstop-копии узла: все копии только на драйвах флота, зоны видны чисто.
  hub = new DriveHub({ server, nodeId: 'A', rf: 3, log: () => {}, graceMs: 0, localDir: null, publicUrl: base, peers: () => [] });

  const port = server.address().port;
  const wurl = `ws://127.0.0.1:${port}/drive/v1`;
  // Fox: 4 драйва в ОДНОЙ подсети + по одному в двух других.
  const zonesPlan = ['subnet-1', 'subnet-1', 'subnet-1', 'subnet-1', 'subnet-2', 'subnet-3'];
  const drives = zonesPlan.map((z, i) => fakeWorker(wurl, { capGB: 50, zone: z }));
  await wait(400);

  const zoneOf = new Map(drives.map((d) => [d.driveId, d.zone]));
  ok(hub._fleetEntries().length === 6, '6 драйвов на связи');

  const N = 60;
  const results = [];
  for (let i = 0; i < N; i++) {
    const data = enc.encode('geo-chunk-' + i + '-' + Math.random());
    const id = bytesToHex(blake3(data));
    const r = await hub.coordinate(id, data, null, null);
    results.push({ id, r });
  }
  await wait(200);

  // Каждый чанк: сколько РАЗНЫХ зон у его копий.
  let spread3 = 0, clustered = 0, distinctZonesTotal = 0;
  for (const { id } of results) {
    const rec = hub.catalog.get(id);
    const targets = rec ? rec.targets : [];
    const zs = new Set(targets.map((t) => zoneOf.get(t)));
    distinctZonesTotal += zs.size;
    if (zs.size === 3) spread3++;
    if (zs.size === 1) clustered++;
  }
  ok(results.every((x) => x.r.placed === 3), `все ${N} чанков получили 3 копии`);
  ok(clustered === 0, `НИ ОДНОГО чанка со всеми копиями в одной подсети (кластеризация=${clustered})`);
  ok(spread3 === N, `все ${N} чанков разнесены по 3 разным зонам (идеальный разнос)`);
  ok(distinctZonesTotal / N >= 2.9, `в среднем ${ (distinctZonesTotal / N).toFixed(2) } зоны на чанк (≥2.9)`);

  // health.geo
  hub._healthCache = null; const h = hub.health();
  ok(h.geo && h.geo.zones === 3, `/drive/health.geo.zones=3 (видно 3 зоны отказа)`);
  ok(h.geo.singleZone === 0, `/drive/health.geo.singleZone=0 (нет чанков в риске одной зоны)`);

  // Падает ВСЯ подсеть-1 (4 драйва) → каждый чанк обязан иметь копию ВНЕ подсети-1.
  const survivors = new Set(drives.filter((d) => d.zone !== 'subnet-1').map((d) => d.driveId));
  const safe = results.every(({ id }) => {
    const rec = hub.catalog.get(id);
    return rec && rec.targets.some((t) => survivors.has(t));
  });
  ok(safe, 'при падении ВСЕЙ подсети-1 (4 драйва) у каждого чанка остаётся копия в другой подсети');

  drives.forEach((d) => d.close());
  server.close();
  console.log(`\n✅ drive-geo.mjs: ${pass} проверок зелёные`);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
