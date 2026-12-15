// index.js — публичный API криптослоя Prizrak.
// Связывает OpenPGP-идентичность (identity.js) и Double Ratchet (ratchet.js)
// в удобную сессию и даёт сериализацию сообщений для передачи по сети.

import {
  createIdentity, createDeviceIdentity, publishPreKeys, verifyPreKeyBundle,
  pgpSign, pgpVerify, pgpEncrypt, pgpDecrypt, hexToBytes, fingerprintOf,
} from './identity.js';
import { x3dhInitiator, x3dhResponder, RatchetSession } from './ratchet.js';
import { bytesToHex, randomBytes, concatBytes } from '@noble/hashes/utils';
import { chacha20poly1305 } from '@noble/ciphers/chacha';
import { scrypt } from '@noble/hashes/scrypt';
import { hkdf } from '@noble/hashes/hkdf';
import { sha256 } from '@noble/hashes/sha256';
import { x25519 } from '@noble/curves/ed25519';

export {
  createIdentity, createDeviceIdentity, publishPreKeys, verifyPreKeyBundle,
  pgpSign, pgpVerify, pgpEncrypt, pgpDecrypt, fingerprintOf,
};
export { RatchetSession } from './ratchet.js';
export { generateMnemonic, mnemonicToBytes, isValidMnemonic, normalizeMnemonic, mnemonicSeedHex } from './mnemonic.js';

/**
 * Alice начинает переписку с Бобом, имея его ПУБЛИЧНЫЙ prekey-bundle.
 * Bundle обязательно проверяется по OpenPGP-подписи (корень доверия).
 */
export async function startSession(aliceIdentity, bobPublicBundle) {
  await verifyPreKeyBundle(bobPublicBundle); // бросит исключение при MITM

  const bundle = {
    identityKey: hexToBytes(bobPublicBundle.identityKey),
    signedPreKey: hexToBytes(bobPublicBundle.signedPreKey),
    oneTimePreKey: bobPublicBundle.oneTimePreKeys?.[0]
      ? { id: bobPublicBundle.oneTimePreKeys[0].id, pub: hexToBytes(bobPublicBundle.oneTimePreKeys[0].pub) }
      : null,
  };

  const { sk, header } = x3dhInitiator(aliceIdentity.identityKey, bundle);
  const ratchet = RatchetSession.initiator(sk, bundle.signedPreKey);

  return {
    ratchet,
    // «prekey-конверт» — уходит в первом сообщении, чтобы Боб построил сессию
    handshake: {
      identityKey: bytesToHex(header.identityKey),
      ephemeralKey: bytesToHex(header.ephemeralKey),
      usedOtk: header.usedOtk,
    },
  };
}

/**
 * Боб принимает первое сообщение (с handshake-конвертом) и строит зеркальную сессию.
 */
export function acceptSession(bobIdentity, bobPrivateState, handshake) {
  const header = {
    identityKey: hexToBytes(handshake.identityKey),
    ephemeralKey: hexToBytes(handshake.ephemeralKey),
  };
  let otkPriv = null;
  if (handshake.usedOtk) {
    const otk = bobPrivateState.oneTimePreKeys.find((o) => o.id === handshake.usedOtk);
    if (otk) otkPriv = otk.priv;
  }
  const sk = x3dhResponder(
    bobIdentity.identityKey,
    bobPrivateState.signedPreKey,
    otkPriv,
    header,
  );
  return RatchetSession.responder(sk, bobPrivateState.signedPreKey);
}

// ── Шифрование блобов (вложения, голосовые, кадры звонка) ──────────────────
// Симметричное AEAD со случайным ключом. Ключ передаётся ПО E2E-каналу (внутри
// Double Ratchet-сообщения), поэтому сервер/relay видят только шифртекст.
export function encryptBlob(bytes, key = randomBytes(32)) {
  const nonce = randomBytes(12);
  const ciphertext = chacha20poly1305(key, nonce).encrypt(bytes);
  return { key, nonce, ciphertext };
}
export function decryptBlob(key, nonce, ciphertext) {
  return chacha20poly1305(key, nonce).decrypt(ciphertext);
}

// ── Блоб v2: сегментное AEAD (волна 2, 26.09.2026) ─────────────────────────────
// Один шифртекст на весь файл (v1) можно проверить только целиком: ни начать видео до конца загрузки, ни
// докачать, ни показать первые строки прогрессивного JPEG. v2 режет открытый текст на сегменты по 128 КиБ и
// печатает каждый отдельно тем же ключом; nonce сегмента = базовый nonce, у которого байты 7..10 —
// номер сегмента (big-endian), байт 11 — признак последнего (конструкция STREAM: подмена, перестановка,
// усечение и повтор сегментов ловятся). Шифртекст = конкатенация сегментов по (128 КиБ + 16) байт, поэтому
// любой диапазон открытого текста читается, скачав только свои сегменты (HTTP Range). Размер файла
// известен из метаданных сообщения; в E2E-конверте вложение помечается enc: 2.
export const BLOB_SEG = 128 * 1024;
export const BLOB_TAG = 16;
export function segNonce(base, index, last) {
  const n = new Uint8Array(12); n.set(base.subarray(0, 12));
  n[7] = (index >>> 24) & 255; n[8] = (index >>> 16) & 255; n[9] = (index >>> 8) & 255; n[10] = index & 255; n[11] = last ? 1 : 0;
  return n;
}
/** Сколько сегментов у файла из size байт открытого текста (пустой файл — один пустой сегмент). */
export function segCount(size) { return Math.max(1, Math.ceil(size / BLOB_SEG)); }
/** Размер шифртекста v2 для файла в size байт. */
export function v2CipherSize(size) { return size + segCount(size) * BLOB_TAG; }
/** Диапазон шифртекста [ctStart, ctEnd) и сегменты [i0, i1], покрывающие открытый текст [start, end). */
export function v2Range(size, start, end) {
  const s = Math.max(0, Math.min(size, start)), e = Math.max(s, Math.min(size, end));
  const i0 = Math.floor(s / BLOB_SEG), i1 = Math.max(i0, Math.ceil(e / BLOB_SEG) - 1);
  const n = segCount(size);
  return { i0, i1: Math.min(i1, n - 1), ctStart: i0 * (BLOB_SEG + BLOB_TAG), ctEnd: Math.min(v2CipherSize(size), (Math.min(i1, n - 1) + 1) * (BLOB_SEG + BLOB_TAG)), ptStart: i0 * BLOB_SEG };
}
export function encryptBlobV2(bytes, key = randomBytes(32), nonce = randomBytes(12)) {
  const n = segCount(bytes.length); const out = new Uint8Array(v2CipherSize(bytes.length)); let off = 0;
  for (let i = 0; i < n; i++) {
    const seg = bytes.subarray(i * BLOB_SEG, Math.min(bytes.length, (i + 1) * BLOB_SEG));
    const ct = chacha20poly1305(key, segNonce(nonce, i, i === n - 1)).encrypt(seg);
    out.set(ct, off); off += ct.length;
  }
  return { key, nonce, ciphertext: out };
}
/** Расшифровать сегменты [i0, i0+k) из куска шифртекста ct (начало ct — начало сегмента i0). total — всего сегментов. */
export function decryptSegments(key, nonce, ct, i0, total) {
  const parts = []; let off = 0, i = i0, size = 0;
  while (off < ct.length && i < total) {
    const len = Math.min(ct.length - off, BLOB_SEG + BLOB_TAG);
    const pt = chacha20poly1305(key, segNonce(nonce, i, i === total - 1)).decrypt(ct.subarray(off, off + len));
    parts.push(pt); size += pt.length; off += len; i++;
  }
  const out = new Uint8Array(size); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
export function decryptBlobV2(key, nonce, ciphertext, size = null) {
  const total = size != null ? segCount(size) : Math.max(1, Math.ceil(ciphertext.length / (BLOB_SEG + BLOB_TAG)));
  if (ciphertext.length !== (size != null ? v2CipherSize(size) : ciphertext.length)) throw new Error('blob v2: усечён или лишние байты');
  const out = decryptSegments(key, nonce, ciphertext, 0, total);
  if (size != null && out.length !== size) throw new Error('blob v2: размер не совпал');
  return out;
}
// 2.1.82 (Fox 03.10: «во время звонка заливаешь фото — звук как зажёванная плёнка»): шифрование/расшифровка
// большого вложения одним куском занимала поток на 100–250 мс (5 МБ), а на десктопе через этот же поток идёт звук
// звонка. Асинхронные варианты отдают поток после каждых ~256 КБ (2 сегмента, ≈ 3–5 мс работы).
const _yieldTick = () => new Promise((r) => { const f = (typeof globalThis.setImmediate === 'function') ? globalThis.setImmediate : (fn) => setTimeout(fn, 0); f(r); });
export async function encryptBlobV2Async(bytes, key = randomBytes(32), nonce = randomBytes(12), { every = 1 } = {}) {
  const n = segCount(bytes.length); const out = new Uint8Array(v2CipherSize(bytes.length)); let off = 0;
  for (let i = 0; i < n; i++) {
    const seg = bytes.subarray(i * BLOB_SEG, Math.min(bytes.length, (i + 1) * BLOB_SEG));
    const ct = chacha20poly1305(key, segNonce(nonce, i, i === n - 1)).encrypt(seg);
    out.set(ct, off); off += ct.length;
    if ((i + 1) % every === 0 && i + 1 < n) await _yieldTick();
  }
  return { key, nonce, ciphertext: out };
}
export async function decryptBlobV2Async(key, nonce, ciphertext, size = null, { every = 1 } = {}) {
  const total = size != null ? segCount(size) : Math.max(1, Math.ceil(ciphertext.length / (BLOB_SEG + BLOB_TAG)));
  if (ciphertext.length !== (size != null ? v2CipherSize(size) : ciphertext.length)) throw new Error('blob v2: усечён или лишние байты');
  const parts = []; let off = 0, i = 0, len = 0;
  while (off < ciphertext.length && i < total) {
    const l = Math.min(ciphertext.length - off, BLOB_SEG + BLOB_TAG);
    const pt = chacha20poly1305(key, segNonce(nonce, i, i === total - 1)).decrypt(ciphertext.subarray(off, off + l));
    parts.push(pt); len += pt.length; off += l; i++;
    if (i % every === 0 && i < total) await _yieldTick();
  }
  const out = new Uint8Array(len); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  if (size != null && out.length !== size) throw new Error('blob v2: размер не совпал');
  return out;
}
export { bytesToHex, randomBytes, hexToBytes };

// ── Резервная копия приватных ключей (шифруется паролем) ────────────────────
// Позволяет войти на новом устройстве / после переустановки и получить ТУ ЖЕ
// личность, совпадающую с опубликованным bundle — иначе входящие сообщения не
// расшифровать («invalid tag»). Сервер хранит только шифртекст (ключ не знает).
const _te = new TextEncoder();
export function deriveKeyFromPassword(password, userId) {
  return scrypt(_te.encode(String(password)), _te.encode('prizrak/keybackup:' + userId), { N: 1 << 15, r: 8, p: 1, dkLen: 32 });
}
// К3 (аудит 2026-09-19): из пароля — два независимых ключа. authKey уходит на сервер вместо пароля
// (сервер хранит его солёный хэш и не может из него получить wrapKey), wrapKey шифрует копию ключей
// и НИКОГДА не покидает устройство. Соль — отдельная от старой схемы (keybackup), чтобы старый ключ
// копии и новый authKey не совпадали.
// 2.1.80: «Закрыть группу паролем» — проверочный хеш пароля группы (сам пароль нигде не хранится). Один и тот же на
// десктопе и телефоне: хеш, заданный на одном устройстве, расходится self-sync и проверяется на другом.
export function groupLockHash(password, saltHex) {
  return bytesToHex(scrypt(_te.encode(String(password)), _te.encode('prizrak/glock-v1:' + String(saltHex)), { N: 1 << 14, r: 8, p: 1, dkLen: 32 }));
}
export function groupLockRecord(password) { const salt = bytesToHex(randomBytes(16)); return { v: 1, salt, hash: groupLockHash(password, salt), at: Date.now() }; }
export function groupLockCheck(password, rec) {
  if (!rec || !rec.salt || !rec.hash) return false;
  const h = groupLockHash(password, rec.salt); if (h.length !== rec.hash.length) return false;
  let d = 0; for (let i = 0; i < h.length; i++) d |= h.charCodeAt(i) ^ rec.hash.charCodeAt(i); return d === 0;
}
export function derivePasswordKeys(password, userId) {
  const master = scrypt(_te.encode(String(password)), _te.encode('prizrak/pw-v2:' + userId), { N: 1 << 15, r: 8, p: 1, dkLen: 32 });
  const authKey = bytesToHex(hkdf(sha256, master, _te.encode(String(userId)), _te.encode('prizrak/auth-v2'), 32));
  const wrapKey = hkdf(sha256, master, _te.encode(String(userId)), _te.encode('prizrak/wrap-v2'), 32);
  return { authKey, wrapKey };
}
export function sealJSON(key, obj) {
  const nonce = randomBytes(12);
  const ct = chacha20poly1305(key, nonce).encrypt(_te.encode(JSON.stringify(obj)));
  return bytesToHex(nonce) + '.' + bytesToHex(ct);
}
export function openJSON(key, blob) {
  const [n, c] = String(blob).split('.');
  const pt = chacha20poly1305(key, hexToBytes(n)).decrypt(hexToBytes(c));
  return JSON.parse(new TextDecoder().decode(pt));
}

// ── Сериализация сообщения для JSON/сети ───────────────────────────────────
export function serializeMessage(m) {
  return {
    header: { dh: bytesToHex(m.header.dh), pn: m.header.pn, n: m.header.n },
    nonce: bytesToHex(m.nonce),
    ciphertext: bytesToHex(m.ciphertext),
  };
}
export function deserializeMessage(o) {
  return {
    header: { dh: hexToBytes(o.header.dh), pn: o.header.pn, n: o.header.n },
    nonce: hexToBytes(o.nonce),
    ciphertext: hexToBytes(o.ciphertext),
  };
}

// ── ЭПОХ-КЛЮЧИ (EK, 2.1.93+): шифрование сообщений без сессий и порядка ─────────────────
// Ключ эпохи K (32 байта) общий для всех устройств владельца; сообщение шифруется ключом,
// выведенным из K и msgId. Раздача K устройствам — аутентифицированный sealed box на статический
// X25519 identity-ключ устройства (из реестра, подписан PGP-корнем).
const _ekTe = new TextEncoder();
export function ekNewKey() { return { id: bytesToHex(randomBytes(8)), key: bytesToHex(randomBytes(32)) }; }
// Аудит 2026-09-19 (эпох-ключи): собеседнику выдаётся не сам ключ эпохи K, а производный K_to — свой для
// каждого получателя. Раньше один K знали ВСЕ собеседники и участники групп отправителя: любой из них вместе с
// сервером (у сервера лежат конверты) читал бы переписку отправителя с третьими людьми. Из K_to нельзя
// получить ни K, ни ключи других получателей. id производного ключа — детерминированный, свои устройства
// отправителя выводят его сами.
export function ekDeriveFor(k, to) {
  const key = bytesToHex(hkdf(sha256, hexToBytes(k.key), _ekTe.encode('prizrak/ek/to:' + String(to)), _ekTe.encode('prizrak/ek/peer-v2'), 32));
  const id = bytesToHex(sha256(_ekTe.encode(String(k.id) + '|' + String(to)))).slice(0, 32);
  return { id, key, createdAt: k.createdAt, activeAt: k.activeAt };
}
export function ekMsgKey(keyHex, msgId) {
  return hkdf(sha256, hexToBytes(keyHex), _ekTe.encode(String(msgId)), _ekTe.encode('prizrak/ek/msg'), 32);
}
export function ekEncrypt(keyHex, msgId, aad, plaintext) {
  const nonce = randomBytes(12);
  const ct = chacha20poly1305(ekMsgKey(keyHex, msgId), nonce, _ekTe.encode(aad)).encrypt(_ekTe.encode(plaintext));
  return { nonce: bytesToHex(nonce), ct: bytesToHex(ct) };
}
export function ekDecrypt(keyHex, msgId, aad, payload) {
  const pt = chacha20poly1305(ekMsgKey(keyHex, msgId), hexToBytes(payload.nonce), _ekTe.encode(aad)).decrypt(hexToBytes(payload.ct));
  return new TextDecoder().decode(pt);
}
// Аутентифицированный sealed box: получатель (recIK) + отправитель (senderIK, статический).
// key = HKDF( ECDH(eph, rec) ‖ ECDH(sender, rec), salt = eph‖sender‖rec ). Эфемерный ключ даёт
// «свежесть», статический отправителя — аутентификацию (третий не подделает share).
export function ekSeal(senderIkPriv, senderIkPub, recipientIkPubHex, obj) {
  const rec = hexToBytes(recipientIkPubHex);
  const ephPriv = x25519.utils.randomPrivateKey(); const ephPub = x25519.getPublicKey(ephPriv);
  const ikm = concatBytes(x25519.getSharedSecret(ephPriv, rec), x25519.getSharedSecret(senderIkPriv, rec));
  const key = hkdf(sha256, ikm, concatBytes(ephPub, senderIkPub, rec), _ekTe.encode('prizrak/ek/seal'), 32);
  const nonce = randomBytes(12);
  const ct = chacha20poly1305(key, nonce).encrypt(_ekTe.encode(JSON.stringify(obj)));
  return { eph: bytesToHex(ephPub), nonce: bytesToHex(nonce), ct: bytesToHex(ct) };
}
export function ekOpen(recipientIkPriv, recipientIkPub, senderIkPubHex, box) {
  const eph = hexToBytes(box.eph), snd = hexToBytes(senderIkPubHex);
  const ikm = concatBytes(x25519.getSharedSecret(recipientIkPriv, eph), x25519.getSharedSecret(recipientIkPriv, snd));
  const key = hkdf(sha256, ikm, concatBytes(eph, snd, recipientIkPub), _ekTe.encode('prizrak/ek/seal'), 32);
  const pt = chacha20poly1305(key, hexToBytes(box.nonce)).decrypt(hexToBytes(box.ct));
  return JSON.parse(new TextDecoder().decode(pt));
}
