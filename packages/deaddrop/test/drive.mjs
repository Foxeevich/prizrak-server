// test/drive.mjs — Фаза D2: узловой drive-порт (DriveHub) + фейковый воркер.
// Проверяем: hello с подписью, netstats, put→get→have→audit по флоту, HRW-размещение.
import http from 'node:http';
import assert from 'node:assert';
import { WebSocket } from 'ws';
import { blake3 } from '@noble/hashes/blake3';
import { bytesToHex, randomBytes } from '@noble/hashes/utils';
import { ed25519 } from '@noble/curves/ed25519';
import { DriveHub } from '../src/drive.js';

const enc = new TextEncoder();
let pass = 0;
const ok = (c, m) => { assert.ok(c, m); console.log('  ✓', m); pass++; };

// Фейковый воркер: WS-клиент, реализующий протокол хранителя (in-memory store).
function fakeWorker(url, capGB = 10) {
  const priv = ed25519.utils.randomPrivateKey();
  const driveId = bytesToHex(ed25519.getPublicKey(priv));
  const store = new Map(); // id → Buffer
  const ws = new WebSocket(url);
  let lastNetstats = null;
  ws.on('open', () => {
    const proto = 'prizrak-drive/1';
    const prizrakId = 'fox:prizrak.im';
    const payload = `${proto}|${driveId}|${prizrakId}|${capGB}`;
    const sig = bytesToHex(ed25519.sign(enc.encode(payload), priv));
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
    } else if (m.t === 'audit') {
      const b = store.get(m.id); let hash = null;
      if (b) { const o = Math.max(0, Math.min(b.length, m.offset | 0)); const l = Math.max(0, Math.min(b.length - o, m.len | 0)); hash = bytesToHex(blake3(b.subarray(o, o + l))); }
      ws.send(JSON.stringify({ t: 'audit-res', rid: m.rid, id: m.id, hash }));
    } else if (m.t === 'netstats') { lastNetstats = m; }
  });
  return { ws, driveId, store, get netstats() { return lastNetstats; }, close: () => ws.close() };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const server = http.createServer((_q, s) => { s.writeHead(404); s.end(); });
  const hub = new DriveHub({ server, nodeId: 'testnode', rf: 2, log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const url = `ws://127.0.0.1:${port}/drive/v1`;

  // 3 воркера
  const ws1 = fakeWorker(url), ws2 = fakeWorker(url), ws3 = fakeWorker(url);
  await wait(400);
  ok(hub.stats().drives === 3, 'три воркера зарегистрированы (hello+подпись приняты)');

  // put чанка → должен лечь на rf=2 воркеров по HRW
  const data = Buffer.from(randomBytes(64 * 1024));
  const id = bytesToHex(blake3(data));
  const pr = await hub.put(id, data);
  ok(pr.ok && pr.stored === 2, `put разложен на rf=2 воркера (stored=${pr.stored})`);

  // get вернёт те же байты
  const got = await hub.get(id);
  ok(got && Buffer.compare(got, data) === 0, 'get вернул исходные байты');

  // have
  ok((await hub.have(id)) === true, 'have=true для сохранённого чанка');
  const missing = bytesToHex(blake3(Buffer.from(randomBytes(16))));
  ok((await hub.have(missing)) === false, 'have=false для отсутствующего');

  // audit: срез должен совпасть с локально посчитанным
  const off = 100, len = 500;
  const expect = bytesToHex(blake3(data.subarray(off, off + len)));
  const au = await hub.audit(id, off, len);
  ok(au && au.hash === expect, 'audit: BLAKE3-срез совпал (proof-of-storage)');

  // netstats дошёл до воркеров (сумма ёмкости = 3×10 ГБ). Форсируем тик (иначе ждать интервал).
  hub._broadcast();
  await wait(150);
  const ns = ws1.netstats;
  ok(ns && ns.drives === 3 && ns.totalCapacityBytes === 3 * 10 * 1024 * 1024 * 1024, 'netstats: drives=3, суммарная ёмкость верна');

  // отключение воркера убирает его из флота
  ws3.close();
  await wait(300);
  ok(hub.stats().drives === 2, 'после отключения воркера флот = 2');

  ws1.close(); ws2.close(); hub.close(); server.close();
  console.log(`\n✅ drive.mjs: ${pass} проверок зелёные`);
  process.exit(0);
})().catch((e) => { console.error('❌', e); process.exit(1); });
