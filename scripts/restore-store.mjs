#!/usr/bin/env node
// restore-store.mjs — 2.1.82: восстановить базу сервера Призрака из копии. СЕРВЕР ДОЛЖЕН БЫТЬ ОСТАНОВЛЕН.
//
//   Список часовых снимков на диске:
//     node scripts/restore-store.mjs --list --store ./data/store.json
//   Восстановить из часового снимка:
//     node scripts/restore-store.mjs --file ./data/backups/store-1790000000000.db --store ./data/store.json
//   Восстановить из суточной копии на Prizrak-Drive (опись и ключ — в панели администратора, «Копии базы»):
//     node scripts/restore-store.mjs --drive <опись> --key <ключ копий> --node https://<узел Drive> --store ./data/store.json
//
// Текущая база не удаляется: она переименовывается в store.sqlite.before-restore-<время> (рядом).
import { existsSync, readdirSync, statSync, renameSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { openChunk } from '../packages/server/src/coldtier.js';
import { unpackBackup } from '../packages/server/src/backup.js';

const args = process.argv.slice(2); const arg = (k) => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : null; };
const has = (k) => args.includes('--' + k);
const storeArg = arg('store') || './data/store.json';
const dbPath = resolve(storeArg.endsWith('.json') ? storeArg.replace(/\.json$/, '.sqlite') : (/\.(sqlite|db)$/.test(storeArg) ? storeArg : storeArg + '.sqlite'));
const dir = join(dirname(dbPath), 'backups');
const die = (m) => { console.error('❌ ' + m); process.exit(1); };

function swapIn(buf, indexBuf) {
  const stamp = Date.now();
  for (const ext of ['', '-wal', '-shm']) { const f = dbPath + ext; if (existsSync(f)) renameSync(f, `${dbPath}${ext}.before-restore-${stamp}`); }
  mkdirSync(dirname(dbPath), { recursive: true });
  writeFileSync(dbPath, buf);
  if (indexBuf && indexBuf.length) writeFileSync(join(dirname(dbPath), `media-index-restored-${stamp}.json`), indexBuf);
  console.log(`✅ база восстановлена: ${dbPath} (${(buf.length / 1048576).toFixed(1)} МБ); прежняя — рядом, *.before-restore-${stamp}`);
  if (indexBuf && indexBuf.length) console.log(`   индекс медиа из копии — media-index-restored-${stamp}.json (положите его на место prizrak-media-index.json в первом каталоге медиа, если тот потерян)`);
}

if (has('list')) {
  if (!existsSync(dir)) die('снимков нет: ' + dir);
  for (const f of readdirSync(dir).filter((x) => /^store-\d+\.db$/.test(x)).sort()) { const s = statSync(join(dir, f)); console.log(`${new Date(Number(f.slice(6, -3))).toISOString()}  ${(s.size / 1048576).toFixed(1)} МБ  ${join(dir, f)}`); }
  process.exit(0);
}
if (arg('file')) {
  const f = resolve(arg('file')); if (!existsSync(f)) die('нет файла ' + f);
  const at = (f.match(/store-(\d+)\.db$/) || [])[1]; const idx = at ? join(dirname(f), `media-index-${at}.json`) : null;
  swapIn(readFileSync(f), idx && existsSync(idx) ? readFileSync(idx) : null);
  process.exit(0);
}
if (arg('drive')) {
  const man = String(arg('drive')); const keyHex = String(arg('key') || ''); const node = String(arg('node') || '').replace(/\/+$/, '');
  if (!/^[0-9a-f]{64}$/i.test(keyHex)) die('нужен --key (64 шестнадцатеричных символа — «Ключ копий» из панели администратора)');
  if (!node) die('нужен --node — адрес узла Prizrak-Drive (например https://drive.prizrak.im)');
  const [mid, mn] = man.split('.'); if (!mid || !mn) die('опись — строка вида <id>.<nonce> из панели администратора');
  const key = Buffer.from(keyHex, 'hex');
  const get = async (id) => { const r = await fetch(`${node}/drive/get/${encodeURIComponent(id)}`); if (!r.ok) die(`чанк ${id.slice(0, 12)}… не найден на узле (${r.status})`); return Buffer.from(await r.arrayBuffer()); };
  let manifest; try { manifest = JSON.parse(openChunk(key, mn, await get(mid)).toString()); } catch (e) { die('опись не открылась (не тот ключ?): ' + e.message); }
  const parts = []; for (const c of manifest.chunks) parts.push(openChunk(key, c.n, await get(c.id)));
  const plain = Buffer.concat(parts);
  if (createHash('sha256').update(plain).digest('hex') !== manifest.sha256) die('копия повреждена (контрольная сумма не сошлась)');
  const { db, index } = unpackBackup(gunzipSync(plain));
  console.log(`копия от ${new Date(manifest.at).toISOString()}, сервер ${manifest.server || '?'}`);
  swapIn(Buffer.from(db), Buffer.from(index));
  process.exit(0);
}
console.log('Использование: --list | --file <снимок.db> | --drive <опись> --key <ключ> --node <узел>  [--store ./data/store.json]');
