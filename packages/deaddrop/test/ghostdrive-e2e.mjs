// test/ghostdrive-e2e.mjs — F2 сквозной: клиентское ядро ghostdrive ↔ HTTP /drive/put|get
// узла ↔ воркеры. Бэкапим большой JSON (несколько чанков) и восстанавливаем 1:1.
import assert from 'node:assert';
import { WebSocket } from 'ws';
import { blake3 } from '@noble/hashes/blake3';
import { bytesToHex } from '@noble/hashes/utils';
import { ed25519 } from '@noble/curves/ed25519';
import { createServer } from '../src/server.js';
import { DriveHub } from '../src/drive.js';
import { deriveBackupKey, backupBytes, restoreBytes, backupJSON, restoreJSON, backupJSONToNodes, restoreJSONFromNodes } from '../../client/src/ghostdrive.js';

const enc = new TextEncoder();
let pass = 0;
const ok = (c, m) => { assert.ok(c, m); console.log('  ✓', m); pass++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeWorker(url, capGB = 20) {
  const priv = ed25519.utils.randomPrivateKey();
  const driveId = bytesToHex(ed25519.getPublicKey(priv));
  const store = new Map();
  const ws = new WebSocket(url);
  ws.on('open', () => {
    const proto = 'prizrak-drive/1', prizrakId = 'fox:prizrak.im';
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
    }
  });
  ws.on('error', () => {});
}

const stubStore = { maxBlobBytes: 16 * 1024 * 1024, stats: () => ({ blobs: 0, mailboxes: 0, acks: 0, bytes: 0, maxBytes: 0 }) };
const stubId = { nodeId: 'testnode' };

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

  // транспорт клиента → узел (как это будет в проде: PUT/GET на /drive/*)
  const putChunk = async (ct) => {
    const r = await fetch(base + '/drive/put', { method: 'PUT', body: Buffer.from(ct) });
    const j = await r.json();
    return j.ok ? j.id : null;
  };
  const getChunk = async (id) => {
    const r = await fetch(base + '/drive/get/' + id);
    if (!r.ok) return null;
    return new Uint8Array(await r.arrayBuffer());
  };

  // ключ бэкапа из «корня аккаунта» (фиксированный priv для теста)
  const key = deriveBackupKey(new Uint8Array(32).fill(7));

  // 1) сырые байты, ~5 МБ → несколько чанков → восстановление 1:1
  const big = new Uint8Array(5 * 1024 * 1024);
  for (let i = 0; i < big.length; i++) big[i] = (i * 31 + 7) & 0xff;
  const manifest = await backupBytes(big, key, putChunk, { createdAt: 1 });
  ok(manifest.chunks.length >= 3, `бэкап разбит на несколько чанков (${manifest.chunks.length})`);
  const restored = await restoreBytes(manifest, key, getChunk);
  ok(restored.length === big.length && Buffer.compare(Buffer.from(restored), Buffer.from(big)) === 0, 'restoreBytes вернул исходные 5 МБ байт в байт');

  // 2) неверный ключ → расшифровка падает (E2E, узел данные не понимает)
  let failed = false;
  try { await restoreBytes(manifest, deriveBackupKey(new Uint8Array(32).fill(9)), getChunk); } catch { failed = true; }
  ok(failed, 'с чужим ключом восстановление невозможно (данные E2E)');

  // 3) JSON-обёртка: история → указатель (для Избранного) → восстановление объекта
  const history = { messages: Array.from({ length: 2000 }, (_, i) => ({ id: 's' + i, text: 'сообщение №' + i + ' — ' + 'x'.repeat(200), ts: i })) };
  const pointer = await backupJSON(history, key, putChunk, { createdAt: 2 });
  ok(pointer.id && pointer.nonce, 'backupJSON вернул указатель {id,nonce} (кладётся в Избранное)');
  const back = await restoreJSON(pointer, key, getChunk);
  ok(back.messages.length === 2000 && back.messages[1999].text === history.messages[1999].text, 'restoreJSON восстановил историю 1:1');

  // 4) клиентский API «в узлы напрямую» с failover: сначала мёртвый узел, потом рабочий
  const nodeUrls = ['http://127.0.0.1:1/', base]; // 1-й недоступен → перебор на рабочий
  const p2 = await backupJSONToNodes(history, key, nodeUrls);
  ok(p2.id && p2.nonce, 'backupJSONToNodes: залил через транспорт с failover (мёртвый→рабочий узел)');
  const back2 = await restoreJSONFromNodes(p2, key, nodeUrls);
  ok(back2.messages.length === 2000, 'restoreJSONFromNodes: восстановил историю через транспорт');

  hub.close(); server.close();
  console.log(`\n✅ ghostdrive-e2e.mjs: ${pass} проверок зелёные`);
  process.exit(0);
})().catch((e) => { console.error('❌', e); process.exit(1); });
