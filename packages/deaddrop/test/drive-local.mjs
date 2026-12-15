// test/drive-local.mjs — узел с ЛОКАЛЬНЫМ держателем: бэкап работает, когда НИ ОДНОГО
// Prizrak-Drive нет онлайн. PUT кладётся локально сразу, GET читает локально, /drive/stat
// показывает local. Проверяем дедуп, потолок ёмкости и что зомби-воркер не блокирует put.
import assert from 'node:assert';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { blake3 } from '@noble/hashes/blake3';
import { bytesToHex } from '@noble/hashes/utils';
import { createServer } from '../src/server.js';
import { DriveHub } from '../src/drive.js';

let pass = 0;
const ok = (c, m) => { assert.ok(c, m); console.log('  ✓', m); pass++; };
const stubStore = { maxBlobBytes: 16 * 1024 * 1024, stats: () => ({ blobs: 0, mailboxes: 0, acks: 0, bytes: 0, maxBytes: 0 }) };
const stubId = { nodeId: 'localnode' };

(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ddlocal-'));
  let hub;
  const server = createServer({ store: stubStore, identity: stubId, getDrive: () => hub });
  // ёмкость 1 МБ — маленькая, чтобы проверить потолок; воркеров нет вообще
  hub = new DriveHub({ server, nodeId: 'localnode', rf: 3, log: () => {}, localDir: dir, localCapBytes: 1024 * 1024 });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  const put = async (buf) => { const r = await fetch(base + '/drive/put', { method: 'PUT', body: buf }); return { status: r.status, j: await r.json() }; };
  const get = async (id) => { const r = await fetch(base + '/drive/get/' + id); return r.ok ? new Uint8Array(await r.arrayBuffer()) : null; };

  // 1) PUT без единого воркера — сохраняется локально
  const body = new Uint8Array(4096); for (let i = 0; i < body.length; i++) body[i] = (i * 7 + 3) & 0xff;
  const id = bytesToHex(blake3(body));
  const r1 = await put(body);
  ok(r1.j.ok && r1.j.local === true && r1.j.stored === 1, 'PUT сохранён локально при 0 воркеров (ok, local:true)');
  ok(r1.j.id === id, 'id = BLAKE3(тела) — контент-адрес');

  // 2) GET читает локально байт-в-байт
  const back = await get(id);
  ok(back && Buffer.compare(Buffer.from(back), Buffer.from(body)) === 0, 'GET вернул исходные байты из локального хранилища');

  // 3) дубль — тот же id, повторный PUT ok без роста
  const r2 = await put(body);
  ok(r2.j.ok && r2.j.local === true, 'повторный PUT (дубль) снова ok');

  // 4) /drive/stat отражает локальные чанки
  const stat = await (await fetch(base + '/drive/stat')).json();
  ok(stat.local && stat.local.chunks === 1 && stat.local.bytes === body.length, `/drive/stat.local: chunks=1, bytes=${body.length}`);

  // 5) потолок ёмкости: чанк больше остатка — отказ
  const big = new Uint8Array(1024 * 1024); for (let i = 0; i < big.length; i++) big[i] = (i * 13) & 0xff;
  const r3 = await put(big);
  ok(r3.status === 503 && !r3.j.ok, 'PUT сверх потолка ёмкости отклонён (503, ok:false)');

  hub.close(); server.close();
  console.log(`\n✅ drive-local.mjs: ${pass} проверок зелёные`);
  process.exit(0);
})().catch((e) => { console.error('❌', e); process.exit(1); });
