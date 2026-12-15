// ghostdrive.js — F2: E2E-бэкап произвольных данных (напр. истории чатов) в Ghost Drive.
//
// Данные шифруются ключом, выведенным из КОРНЯ АККАУНТА (identityKey.priv — он
// восстанавливается сид-фразой на новом устройстве), бьются на чанки и раскладываются
// по сети хранителей через ИНЖЕКТИРУЕМЫЙ транспорт (putChunk/getChunk → узел /drive/put|get
// напрямую или через homeserver). Узел видит только шифртекст (zero-knowledge) и адресует
// чанк по BLAKE3(шифртекста) — id возвращает сам.
//
// Манифест (список чанков) сам шифруется тем же ключом и кладётся как ещё один чанк; его
// указатель {id,nonce} — маленький, его кладут в Избранное (self-chat), откуда новое
// устройство его достаёт и разворачивает всю историю (F3).

import { sha256 } from '@noble/hashes/sha256';
import { concatBytes } from '@noble/hashes/utils';
import { encryptBlob, decryptBlob, bytesToHex, hexToBytes } from '../../crypto/src/index.js';

const CHUNK = 2 * 1024 * 1024; // 2 МБ на чанк (до паддинга узла)
const te = new TextEncoder();
const td = new TextDecoder();

// Ключ бэкапа из корня аккаунта (тот же приём, что _ghostKey). Стабилен между устройствами.
export function deriveBackupKey(identityPriv) {
  return sha256(concatBytes(identityPriv, te.encode('prizrak/ghostdrive/v1')));
}

// data (Uint8Array) → манифест {v,createdAt,total,chunks:[{id,nonce,len}]}.
// putChunk(ciphertext:Uint8Array) → Promise<idHex|null>.
export async function backupBytes(data, key, putChunk, { createdAt = 0 } = {}) {
  const chunks = [];
  const n = data.length;
  for (let off = 0; off < n; off += CHUNK) {
    const part = data.subarray(off, Math.min(n, off + CHUNK));
    const { nonce, ciphertext } = encryptBlob(part, key);
    const id = await putChunk(ciphertext);
    if (!id) throw new Error('putChunk failed');
    chunks.push({ id, nonce: bytesToHex(nonce), len: part.length });
  }
  return { v: 1, createdAt, total: n, chunks };
}

// Манифест → исходные байты. getChunk(idHex) → Promise<Uint8Array|null>.
export async function restoreBytes(manifest, key, getChunk) {
  if (!manifest || !Array.isArray(manifest.chunks)) throw new Error('bad manifest');
  const parts = [];
  for (const c of manifest.chunks) {
    const ct = await getChunk(c.id);
    if (!ct) throw new Error('missing chunk ' + c.id);
    parts.push(decryptBlob(key, hexToBytes(c.nonce), ct instanceof Uint8Array ? ct : new Uint8Array(ct)));
  }
  return parts.length ? concatBytes(...parts) : new Uint8Array(0);
}

// Манифест → зашифрованный чанк; вернём указатель {id,nonce} (маленький — в Избранное).
export async function sealManifest(manifest, key, putChunk) {
  const { nonce, ciphertext } = encryptBlob(te.encode(JSON.stringify(manifest)), key);
  const id = await putChunk(ciphertext);
  if (!id) throw new Error('putChunk manifest failed');
  return { id, nonce: bytesToHex(nonce) };
}

export async function openManifest(pointer, key, getChunk) {
  const ct = await getChunk(pointer.id);
  if (!ct) throw new Error('manifest chunk missing');
  return JSON.parse(td.decode(decryptBlob(key, hexToBytes(pointer.nonce), ct instanceof Uint8Array ? ct : new Uint8Array(ct))));
}

// Удобная обёртка: JSON-объект (напр. история) → полный бэкап → указатель для Избранного.
export async function backupJSON(obj, key, putChunk, opts = {}) {
  const data = te.encode(JSON.stringify(obj));
  const manifest = await backupBytes(data, key, putChunk, opts);
  const pointer = await sealManifest(manifest, key, putChunk);
  // Ф2.7: список ВСЕХ чанков этого бэкапа (данные + сам манифест) — чтобы сверка (reconcile)
  // не сочла живой бэкап бесхозным и не стёрла его. Кладём в указатель, он маленький.
  pointer.chunkIds = [...manifest.chunks.map((c) => c.id), pointer.id];
  return pointer;
}

export async function restoreJSON(pointer, key, getChunk) {
  const manifest = await openManifest(pointer, key, getChunk);
  const data = await restoreBytes(manifest, key, getChunk);
  return JSON.parse(td.decode(data));
}

// ── Транспорт к узлам напрямую (клиент↔узел, минуя homeserver) ────────────────
// nodeUrls — базовые адреса drive-узлов (homeserver отдаёт их клиенту). PUT/GET на
// /drive/put|get с перебором узлов (failover): узел без DD_DRIVE отдаёт 404 → пробуем
// следующий. Тело — шифртекст, узел адресует по BLAKE3 и возвращает id.
export function nodeTransport(nodeUrls, fetchImpl, owner, pin, onStat) {
  const f = fetchImpl || fetch;
  const bases = (nodeUrls || []).map((u) => String(u).replace(/\/+$/, '')).filter(Boolean);
  const putChunk = async (ct) => {
    const body = ct instanceof Uint8Array ? ct : new Uint8Array(ct);
    for (const b of bases) {
      try {
        const r = await f(b + '/drive/put', { method: 'PUT', body, headers: { 'content-type': 'application/octet-stream', ...(owner ? { 'x-drive-owner': String(owner) } : {}), ...(pin ? { 'x-drive-pin': String(pin) } : {}) } });
        if (!r.ok) continue;
        const j = await r.json();
        if (j && j.ok && j.id) { if (onStat) { try { onStat(j); } catch {} } return j.id; } // j: {stored, placed, workers, pinned} — по нему видно, легла ли ЛИЧНАЯ копия
      } catch {}
    }
    return null;
  };
  const getChunk = async (id) => {
    for (const b of bases) {
      try {
        const r = await f(b + '/drive/get/' + id);
        if (!r.ok) continue;
        return new Uint8Array(await r.arrayBuffer());
      } catch {}
    }
    return null;
  };
  return { putChunk, getChunk };
}

export async function backupJSONToNodes(obj, key, nodeUrls, fetchImpl, owner, pin) {
  const { putChunk } = nodeTransport(nodeUrls, fetchImpl, owner, pin);
  return backupJSON(obj, key, putChunk);
}
export async function restoreJSONFromNodes(pointer, key, nodeUrls, fetchImpl) {
  const { getChunk } = nodeTransport(nodeUrls, fetchImpl);
  return restoreJSON(pointer, key, getChunk);
}
