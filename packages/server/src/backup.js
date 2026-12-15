// backup.js — 2.1.82 (Fox 03.10: «потеря сообщений недопустима»): сервер не теряет историю сам.
//   • каждый час — снимок базы (VACUUM INTO в отдельном потоке) + копия индекса медиа в <папка базы>/backups, последние 24;
//   • раз в сутки — тот же снимок, сжатый и зашифрованный КЛЮЧОМ КОПИЙ (ChaCha20-Poly1305), на Prizrak-Drive
//     (чанки по 2 МБ, свои диски первыми — как холодное хранилище); последние 7 копий, старые чанки удаляются с узлов.
// Ключ копий — случайные 32 байта (meta 'backup:key'); админ сохраняет его из панели: без него копию с Drive
// не открыть (на случай гибели диска сервера вместе с ключом). Содержимое переписки и так зашифровано на клиентах.
// Восстановление — scripts/restore-store.mjs (сервер остановлен).
import { Worker } from 'node:worker_threads';
import { mkdirSync, readdirSync, statSync, rmSync, readFileSync, copyFileSync, existsSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { gzipSync } from 'node:zlib';
import { randomBytes, createHash } from 'node:crypto';
import { sealChunk, CHUNK } from './coldtier.js';

export const HOURLY_KEEP = 24, DRIVE_KEEP = 7;
const HOUR = 3600e3, DAY = 24 * HOUR;

/** Контейнер копии: «PZBK1» | длина базы (8 байт) | база | индекс медиа (JSON). */
export function packBackup(dbBuf, indexBuf) {
  const head = Buffer.from('PZBK1'); const len = Buffer.alloc(8); len.writeBigUInt64BE(BigInt(dbBuf.length));
  return Buffer.concat([head, len, dbBuf, indexBuf || Buffer.alloc(0)]);
}
export function unpackBackup(buf) {
  if (buf.subarray(0, 5).toString() !== 'PZBK1') throw new Error('не копия базы Призрака');
  const n = Number(buf.readBigUInt64BE(5)); return { db: buf.subarray(13, 13 + n), index: buf.subarray(13 + n) };
}

export function createBackups({ store, storage, coldTier = null, domain = null, log = () => {}, now = () => Date.now(), hourlyMs = HOUR, driveEveryMs = DAY }) {
  const dir = join(dirname(store.dbPath), 'backups');
  const st = { running: false, lastLocal: 0, lastLocalBytes: 0, lastDrive: 0, lastDriveBytes: 0, lastError: null };
  const meta = (k, v) => store._meta(k, v);
  const key = () => { let k = meta('backup:key'); if (!k || !/^[0-9a-f]{64}$/.test(k)) { k = randomBytes(32).toString('hex'); meta('backup:key', k); } return k; };
  const driveList = () => { try { const v = JSON.parse(meta('backup:drive') || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } };
  const setDriveList = (a) => meta('backup:drive', JSON.stringify(a));
  try { const l = driveList(); if (l.length) st.lastDrive = l[l.length - 1].at || 0; } catch {}
  let timer = null;

  function localList() {
    try { return readdirSync(dir).filter((f) => /^store-\d+\.db$/.test(f)).map((f) => { const s = statSync(join(dir, f)); return { file: f, at: Number(f.slice(6, -3)), bytes: s.size }; }).sort((a, b) => a.at - b.at); } catch { return []; }
  }
  function snapshot(dst) {
    return new Promise((resolve, reject) => {
      let w; try { w = new Worker(new URL('./backup-worker.js', import.meta.url), { workerData: { src: store.dbPath, dst } }); } catch (e) { reject(e); return; }
      const t = setTimeout(() => { try { w.terminate(); } catch {} reject(new Error('снимок базы: таймаут')); }, 10 * 60e3);
      w.once('message', (m) => { clearTimeout(t); try { w.terminate(); } catch {} if (m && m.ok) resolve(m); else reject(new Error((m && m.error) || 'снимок базы не удался')); });
      w.once('error', (e) => { clearTimeout(t); reject(e); });
    });
  }
  /** Часовой снимок на диск сервера. */
  async function runLocal() {
    mkdirSync(dir, { recursive: true });
    const at = now(); const tmp = join(dir, `.tmp-${at}.db`); const dst = join(dir, `store-${at}.db`);
    await snapshot(tmp);
    renameSync(tmp, dst);
    try { const idx = storage && storage._indexFile ? storage._indexFile() : null; if (idx && existsSync(idx)) copyFileSync(idx, join(dir, `media-index-${at}.json`)); } catch {}
    const all = localList();
    for (const x of all.slice(0, Math.max(0, all.length - HOURLY_KEEP))) { try { rmSync(join(dir, x.file), { force: true }); rmSync(join(dir, `media-index-${x.at}.json`), { force: true }); } catch {} }
    st.lastLocal = at; st.lastLocalBytes = statSync(dst).size;
    return { file: dst, at, bytes: st.lastLocalBytes };
  }
  /** Суточная копия на Prizrak-Drive (из последнего снимка). */
  async function runDrive(snap) {
    if (!coldTier || typeof coldTier.putChunk !== 'function') throw new Error('Prizrak-Drive не подключён');
    const dbBuf = readFileSync(snap.file); let idxBuf = Buffer.alloc(0);
    try { const f = join(dir, `media-index-${snap.at}.json`); if (existsSync(f)) idxBuf = readFileSync(f); } catch {}
    const plain = gzipSync(packBackup(dbBuf, idxBuf), { level: 6 });
    const k = Buffer.from(key(), 'hex'); const pin = await coldTier.pickPin(); const chunks = []; let ep = null;
    for (let off = 0; off < plain.length; off += CHUNK) {
      const { n, ct } = sealChunk(k, plain.subarray(off, Math.min(plain.length, off + CHUNK)));
      const r = await coldTier.putChunk(ct, pin); chunks.push({ id: r.id, n }); ep = ep || r.ep;
    }
    for (const c of chunks) if (!(await coldTier.haveChunk(c.id, ep))) throw new Error('узел не подтвердил чанк копии базы');
    const man = { v: 1, at: snap.at, bytes: plain.length, sha256: createHash('sha256').update(plain).digest('hex'), chunks, server: domain || null };
    const mm = sealChunk(k, Buffer.from(JSON.stringify(man)));
    const mr = await coldTier.putChunk(mm.ct, pin);
    if (!(await coldTier.haveChunk(mr.id, mr.ep))) throw new Error('узел не подтвердил опись копии');
    const manifest = `${mr.id}.${mm.n}`; // id чанка описи + nonce: этого и ключа хватает для восстановления
    if (pin && coldTier.pinAdd) coldTier.pinAdd(pin.id, [mr.id, ...chunks.map((c) => c.id)]);
    const list = [...driveList(), { at: snap.at, manifest, bytes: plain.length, chunks: chunks.map((c) => c.id).concat(mr.id), ep: mr.ep }];
    const drop = list.slice(0, Math.max(0, list.length - DRIVE_KEEP));
    for (const x of drop) { try { coldTier.enqueueDelete(x.chunks || []); } catch {} }
    setDriveList(list.slice(-DRIVE_KEEP));
    st.lastDrive = now(); st.lastDriveBytes = plain.length;
    log(`копия базы на Prizrak-Drive: ${(plain.length / 1048576).toFixed(1)} МБ, опись ${manifest.slice(0, 16)}…`);
    return { manifest, bytes: plain.length };
  }
  async function run({ drive = null } = {}) {
    if (st.running) return { running: true };
    st.running = true; st.lastError = null;
    try {
      const snap = await runLocal();
      let d = null;
      const wantDrive = drive === true || (drive !== false && now() - st.lastDrive >= driveEveryMs);
      if (wantDrive && coldTier) { try { d = await runDrive(snap); } catch (e) { st.lastError = 'на Drive: ' + ((e && e.message) || e); log('копия базы на Drive не удалась: ' + st.lastError); } }
      return { ok: true, local: snap, drive: d, error: st.lastError };
    } catch (e) { st.lastError = (e && e.message) || String(e); log('снимок базы не удался: ' + st.lastError); return { ok: false, error: st.lastError }; }
    finally { st.running = false; }
  }
  function schedule() { if (timer) clearTimeout(timer); timer = setTimeout(() => { run().catch(() => {}).finally(schedule); }, hourlyMs); timer.unref?.(); }
  function start() { const l = localList(); st.lastLocal = l.length ? l[l.length - 1].at : 0; if (now() - st.lastLocal > hourlyMs) setTimeout(() => run().catch(() => {}), 60e3).unref?.(); schedule(); return api; }
  function stop() { if (timer) clearTimeout(timer); timer = null; }
  function state() { return { ...st, key: key(), dir, local: localList().slice(-HOURLY_KEEP).reverse(), drive: driveList().slice().reverse().map((x) => ({ at: x.at, manifest: x.manifest, bytes: x.bytes })) }; }
  const api = { run, start, stop, state, runLocal, runDrive, dir };
  return api;
}
