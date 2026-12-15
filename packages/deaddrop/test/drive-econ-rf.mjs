// test/drive-econ-rf.mjs — 2.1.18 (Fox 18.10: «rf в конфиге дефолт 3, но тянется из админки Банка и фиксируется
// везде; Банк лёг — работаем с последним сохранённым; rf изменился — сразу реплицируем или освобождаем место»).
// Проверяем: setRf вверх → немедленный долив копий; setRf вниз → снятие лишних (освобождение места);
// applyEcon(rf+offlineSec); фиксация на диске (drive-econ.json) и её чтение при рестарте узла (Банк недоступен).
import assert from 'node:assert';
import { mkdtempSync, existsSync, readFileSync } from 'node:fs';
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

function fakeWorker(url, capGB, priv, store) {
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
    } else if (m.t === 'get') { const b = store.get(m.id); ws.send(JSON.stringify({ t: 'get-res', rid: m.rid, id: m.id, data: b ? b.toString('base64') : null })); }
    else if (m.t === 'have') ws.send(JSON.stringify({ t: 'have-res', rid: m.rid, id: m.id, has: store.has(m.id) }));
    else if (m.t === 'delete') store.delete(m.id); // снятие лишней копии при rf↓
  });
  ws.on('error', () => {});
  return { driveId, store, close: () => { try { ws.close(); } catch {} } };
}

(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'econ-'));
  let hub;
  const server = createServer({ store: stubStore, identity: { nodeId: 'A' }, getDrive: () => hub });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  // rf=3 по умолчанию (как дефолт конфига), graceMs:0 — проверяем сам долив/снятие без паузы
  hub = new DriveHub({ server, nodeId: 'A', rf: 3, log: () => {}, graceMs: 0, localDir: join(dataDir, 'drive-local'),
                       localCapBytes: 20 * 1024 * 1024 * 1024, publicUrl: base, peers: () => [], stateDir: dataDir });
  ok(hub.rf === 3, 'дефолт конфига: rf=3');

  const drives = [];
  for (let i = 0; i < 6; i++) { const priv = ed25519.utils.randomPrivateKey(); const store = new Map(); const w = fakeWorker(`ws://127.0.0.1:${server.address().port}/drive/v1`, 50, priv, store); drives.push({ id: w.driveId, store, close: w.close }); }
  await wait(400);
  ok(hub._ownDrives().length === 6, '6 драйвов на связи');

  const N = 20; const ids = [];
  for (let i = 0; i < N; i++) { const data = Buffer.from('econ-' + i + '-' + 'p'.repeat(2000)); const id = bytesToHex(blake3(data)); ids.push(id); const j = await (await fetch(base + '/drive/put', { method: 'PUT', body: data })).json(); assert.ok(j.ok, 'put ' + i); }
  const copies = (id) => drives.filter((d) => d.store.has(id)).length;
  ok(ids.every((id) => copies(id) === 3), `rf=3: у каждого из ${N} чанков по 3 копии`);

  // ── rf ВВЕРХ (3→4): админка Банка подняла фактор → сразу долить 4-ю копию ──
  ok(hub.setRf(4) === true, 'setRf(4): значение изменилось');
  ok(hub.rf === 4, 'rf применён живьём = 4');
  await hub._heal(); await wait(150);
  ok(ids.every((id) => copies(id) === 4), 'rf↑: немедленный долив — у каждого чанка стало 4 копии');

  // ── rf ВНИЗ (4→2): админка Банка снизила фактор → снять лишние копии, освободить место ──
  ok(hub.setRf(2) === true, 'setRf(2): значение изменилось');
  await hub._heal(); await wait(150);
  ok(ids.every((id) => copies(id) === 2), 'rf↓: лишние копии сняты — у каждого чанка ровно 2 (место освобождено)');
  ok(ids.every((id) => new Set(hub.catalog.get(id).targets).size === 2), 'каталог тоже сократился до 2 целей');

  // ── идемпотентность и applyEcon ──
  ok(hub.setRf(2) === false, 'setRf(2) повторно — no-op (возврат false)');
  ok(hub.applyEcon({ rf: 3, offlineSec: 1800 }) === true, 'applyEcon применил rf=3 и окно 1800 c');
  ok(hub.rf === 3 && Math.round(hub.ownDownShowMs / 1000) === 1800, 'rf=3, окно офлайна 30 мин');
  ok(hub.setOfflineSec(1800) === false, 'setOfflineSec(1800) повторно — no-op');

  // ── фиксация на диске ──
  const econPath = join(dataDir, 'drive-econ.json');
  ok(existsSync(econPath), 'drive-econ.json записан на диск');
  const saved = JSON.parse(readFileSync(econPath, 'utf8'));
  ok(saved.rf === 3 && saved.offlineSec === 1800, 'на диске зафиксированы rf=3 и offlineSec=1800');

  for (const d of drives) d.close(); hub.close(); server.close();

  // ── РЕСТАРТ узла при НЕДОСТУПНОМ Банке: читаем последнее сохранённое значение ──
  const srv2 = createServer({ store: stubStore, identity: { nodeId: 'A' }, getDrive: () => hub2 });
  await new Promise((r) => srv2.listen(0, '127.0.0.1', r));
  let hub2;
  // конструктор снова получает дефолт конфига rf=3, окно 60 мин — но на диске лежит rf=3/1800
  hub2 = new DriveHub({ server: srv2, nodeId: 'A', rf: 3, log: () => {}, graceMs: 0, localDir: join(dataDir, 'drive-local'),
                        localCapBytes: 20 * 1024 * 1024 * 1024, publicUrl: `http://127.0.0.1:${srv2.address().port}`, peers: () => [], stateDir: dataDir });
  ok(Math.round(hub2.ownDownShowMs / 1000) === 1800, 'рестарт (Банк лёг): окно офлайна поднято из кэша = 1800 c');
  hub2.close(); srv2.close();

  // окно офлайна не опускается ниже 1 минуты
  const hub3 = new DriveHub({ server: createServer({ store: stubStore, identity: { nodeId: 'B' }, getDrive: () => null }), nodeId: 'B', log: () => {}, fleet: false });
  ok(hub3.setOfflineSec(1) && hub3.ownDownShowMs === 60e3, 'окно офлайна не меньше 60 c (защита от 0)');
  ok(hub3.setRf(99) && hub3.rf === 10, 'rf ограничен сверху (max 10)');
  hub3.close();

  console.log(`\n✅ drive-econ-rf.mjs: ${pass} проверок зелёные`);
  process.exit(0);
})().catch((e) => { console.error('❌', e); process.exit(1); });
