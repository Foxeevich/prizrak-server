// updater-core.js — ядро проверки обновлений узла-тайника (то же, что у мессенджера, Prizrak-Server и Prizrak-Drive):
// Манифест релиза — подписанный Ed25519 JSON: версия, что нового и по каждой
// платформе имя файла, размер и SHA-256. Подпись мейнтейнера (ключ зашит в клиент)
// гарантирует подлинность — сервер/канал лишь транспорт. Клиент качает пакет,
// сверяет SHA-256 и проверяет подпись, и только потом ставит.
import { ed25519 } from '@noble/curves/ed25519';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils';

// Тот же ключ мейнтейнера, что у мессенджера — приватная часть держится ОФФЛАЙН
// (scripts/publish-update.mjs). Подписанные им манифесты клиент считает доверенными.
export const UPDATE_PUBKEY = '1b50aa53633c2b4922f8a1deb3f3dea71f350fac80aae5f6061d9b7abc7a1a2e';
// В14 (аудит 2026-09-19): список ДОПУСТИМЫХ ключей мейнтейнера — для ротации. Новый ключ сначала попадает
// сюда релизом, и только когда все обновились, им начинают подписывать; старый потом удаляется из списка.
export const UPDATE_PUBKEYS = [UPDATE_PUBKEY];

function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') { const o = {}; for (const k of Object.keys(v).sort()) o[k] = sortKeys(v[k]); return o; }
  return v;
}
export function canonicalManifest(m) { const { sig, ...rest } = m || {}; return JSON.stringify(sortKeys(rest)); }

export function signManifest(m, privHex) {
  const msg = new TextEncoder().encode(canonicalManifest(m));
  return { ...m, sig: bytesToHex(ed25519.sign(msg, hexToBytes(privHex))) };
}

export function verifyManifest(m, pubHex = UPDATE_PUBKEYS) {
  if (Array.isArray(pubHex)) return pubHex.some((k) => verifyManifest(m, k));
  try {
    if (!m || typeof m.sig !== 'string' || !m.version) return false;
    const msg = new TextEncoder().encode(canonicalManifest(m));
    return ed25519.verify(hexToBytes(m.sig), msg, hexToBytes(pubHex));
  } catch { return false; }
}

export function isNewer(candidate, current) {
  const pa = String(candidate).split('.').map(Number), pb = String(current).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) { const a = pa[i] || 0, b = pb[i] || 0; if (a !== b) return a > b; }
  return false;
}

export function sha256Hex(bytes) { return bytesToHex(sha256(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes))); }

export function platformKey(p) { return p === 'darwin' ? 'mac' : p === 'win32' ? 'win' : 'linux'; }

export function pickFile(manifest, platform) {
  const key = platformKey(platform);
  const f = manifest && manifest.files && manifest.files[key];
  return f && f.name && f.sha256 ? { platform: key, ...f } : null;
}
