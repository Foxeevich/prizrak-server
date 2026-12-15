// test/drive-http.mjs — Фаза F2: HTTP-эндпоинты клиентского пути Ghost Drive
// (/drive/put|get|have|stat) поверх DriveHub. Сервер + фейковые воркеры → круг put/get/have/stat.
import assert from 'node:assert';
import { WebSocket } from 'ws';
import { blake3 } from '@noble/hashes/blake3';
import { bytesToHex, randomBytes } from '@noble/hashes/utils';
import { ed25519 } from '@noble/curves/ed25519';
import { createServer } from '../src/server.js';
import { DriveHub } from '../src/drive.js';

const enc = new TextEncoder();
let pass = 0;
const ok = (c, m) => { assert.ok(c, m); console.log('  ✓', m); pass++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Заглушки store/identity — маршруты /drive/* их не трогают.
const stubStore = { maxBlobBytes: 16 * 1024 * 1024, stats: () => ({ blobs: 0, mailboxes: 0, acks: 0, bytes: 0, maxBytes: 0 }) };
const stubId = { nodeId: 'testnode' };

function fakeWorker(url, capGB = 10) {
  const priv = ed25519.utils.randomPrivateKey();
  const driveId = bytesToHex(ed25519.getPublicKey(priv));
  const store = new Map();
  const ws = new WebSocket(url);
  ws.on('open', () => {
    const proto = 'prizrak-drive/1';
    const prizrakId = 'fox:prizrak.im';
    const sig = bytesToHex(ed25519.sign(enc.encode(`${proto}|${driveId}|${prizrakId}|${capGB}`), priv));
    ws.send(JSON.stringify({ t: 'hello', proto, version: '0.1.0', driveId, prizrakId, capacityGB: capGB, bytesStored: 0, chunks: 0, sig }));
  });
  ws.on('message', (d) => {
    let m; try { m = JSON.parse(d.toString()); } catch { return; }
    if (m.t === 'put') {
      const buf = Buffer.from(m.data || '', 'base64');
      if (bytesToHex(blake3(buf)) === m.id) { store.set(m.id, buf); ws.send(JSON.stringify({ t: 'put-ok', id: m.id, stored: true })); }
      else ws.send(JSON.stringify({ t: 'put-err', id: m.id, reason: 'hash' }));
    } else if (m.t === 'get') {
      const b = store.get(m.id);
      ws.send(JSON.stringify({ t: 'get-res', rid: m.rid, id: m.id, data: b ? b.toString('base64') : null }));
    } else if (m.t === 'have') {
      ws.send(JSON.stringify({ t: 'have-res', rid: m.rid, id: m.id, has: store.has(m.id) }));
    }
  });
  ws.on('error', () => {});
  return { ws };
}

(async () => {
  let hub;
  const server = createServer({ store: stubStore, identity: stubId, getDrive: () => hub });
  hub = new DriveHub({ server, nodeId: 'testnode', rf: 2, log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  fakeWorker(`ws://127.0.0.1:${port}/drive/v1`);
  fakeWorker(`ws://127.0.0.1:${port}/drive/v1`);
  await wait(400);
  ok(hub.stats().drives === 2, 'воркеры подключились по /drive/v1 (тот же порт, что HTTP)');

  const data = Buffer.from(randomBytes(50 * 1024));
  const put = await fetch(base + '/drive/put', { method: 'PUT', body: data });
  const pj = await put.json();
  ok(pj.ok && pj.stored >= 1 && pj.id, `PUT /drive/put сохранил (stored=${pj.stored})`);
  const id = pj.id;
  ok(id === bytesToHex(blake3(data)), 'id = BLAKE3(тела) — контент-адрес');

  const get = await fetch(base + '/drive/get/' + id);
  const buf = Buffer.from(await get.arrayBuffer());
  ok(Buffer.compare(buf, data) === 0, 'GET /drive/get вернул исходные байты');

  const have = await (await fetch(base + '/drive/have/' + id)).json();
  ok(have.has === true, 'GET /drive/have = true');
  const missing = bytesToHex(blake3(Buffer.from(randomBytes(8))));
  const have2 = await (await fetch(base + '/drive/have/' + missing)).json();
  ok(have2.has === false, 'GET /drive/have = false для отсутствующего');

  const stat = await (await fetch(base + '/drive/stat')).json();
  ok(stat.ok && stat.drives === 2, 'GET /drive/stat: drives=2');

  hub.close(); server.close();
  console.log(`\n✅ drive-http.mjs: ${pass} проверок зелёные`);
  process.exit(0);
})().catch((e) => { console.error('❌', e); process.exit(1); });
