// backup-worker.js — 2.1.82: снимок базы в отдельном потоке (VACUUM INTO не держит основной поток сервера).
// workerData: { src, dst } → postMessage({ ok, bytes } | { ok:false, error })
import { parentPort, workerData } from 'node:worker_threads';
import { statSync, rmSync } from 'node:fs';
const { src, dst } = workerData || {};
try {
  process.removeAllListeners('warning');
  const { DatabaseSync } = await import('node:sqlite');
  try { rmSync(dst, { force: true }); } catch {}
  const db = new DatabaseSync(src, { readOnly: true });
  try { db.exec('PRAGMA busy_timeout=10000'); db.exec(`VACUUM INTO '${String(dst).replace(/'/g, "''")}'`); } finally { db.close(); }
  parentPort.postMessage({ ok: true, bytes: statSync(dst).size });
} catch (e) {
  parentPort.postMessage({ ok: false, error: (e && e.message) || String(e) });
}
