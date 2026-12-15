// update-trust.js — волна 3 (26.09.2026): доверие к подписанным документам обновлений и точек входа.
//
// Что здесь (чистые функции, без сети и платформы; используются десктопом, Android и скриптами):
//  • канонический JSON (ключи отсортированы, без `sig`) + подпись/проверка Ed25519 — как у манифестов релизов;
//  • МАНИФЕСТ КЛЮЧЕЙ `keys.json`: корневой (зашитый) ключ подписывает список релизных ключей со сроком и отзывом.
//    Клиент проверяет манифест релиза любым действующим ключом: зашитым (если не отозван) или релизным из keys.json.
//    Компрометация релизного ключа лечится отзывом в keys.json, а не новым релизом всех клиентов; ротация —
//    добавлением нового ключа заранее. Без keys.json всё работает по-старому (зашитые ключи).
//  • ЗАЩИТА ОТ ОТКАТА: клиент запоминает самую новую версию, которую видел в верном манифесте (`high`), и не
//    принимает манифест старее — подменённое зеркало не «вернёт» уязвимую версию, притворяясь, что новее нет.
//    Ровно та же версия принимается (зеркала могут отставать друг от друга не более чем на релиз).
import { ed25519 } from '@noble/curves/ed25519';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils';

function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') { const o = {}; for (const k of Object.keys(v).sort()) o[k] = sortKeys(v[k]); return o; }
  return v;
}
/** Канонический вид документа для подписи: без поля sig, ключи отсортированы. */
export function canonicalDoc(d) { const { sig, ...rest } = d || {}; return JSON.stringify(sortKeys(rest)); }
export function signDoc(d, privHex) { const msg = new TextEncoder().encode(canonicalDoc(d)); return { ...d, sig: bytesToHex(ed25519.sign(msg, hexToBytes(privHex))) }; }
export function verifyDoc(d, pubs) {
  const list = Array.isArray(pubs) ? pubs : [pubs];
  try {
    if (!d || typeof d.sig !== 'string') return false;
    const msg = new TextEncoder().encode(canonicalDoc(d)); const sig = hexToBytes(d.sig);
    return list.some((p) => { try { return ed25519.verify(sig, msg, hexToBytes(p)); } catch { return false; } });
  } catch { return false; }
}

/** Сравнение версий «a новее b?» (2.1.138 > 2.1.99). */
export function cmpVersion(a, b) {
  const pa = String(a || '').split('.').map(Number), pb = String(b || '').split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) { const x = pa[i] || 0, y = pb[i] || 0; if (x !== y) return x > y ? 1 : -1; }
  return 0;
}
/** Защита от отката: манифест версии `version` принимается, если он не старее самой новой виденной (`high`). */
export function rollbackOk(version, high) { return !high || cmpVersion(version, high) >= 0; }
/** Новое значение `high` после верного манифеста. */
export function bumpHigh(version, high) { return !high || cmpVersion(version, high) > 0 ? String(version) : high; }

/**
 * Манифест ключей: { kind: 'keys', v: 1, at: <unix c>, keys: [{ pub, exp?: <unix c>, revoked?: true, note? }], sig }.
 * Подписан КОРНЕВЫМ ключом (зашитым в клиент). Возвращает { ok, at, active: [pub…], revoked: [pub…] } или { ok:false }.
 */
export function verifyKeysManifest(km, rootPubs, now = Date.now() / 1000) {
  try {
    if (!km || km.kind !== 'keys' || !Array.isArray(km.keys) || !verifyDoc(km, rootPubs)) return { ok: false };
    if (typeof km.at !== 'number' || km.at > now + 86400) return { ok: false }; // «из будущего» — подделка часов/документа
    const active = [], revoked = [];
    for (const k of km.keys) {
      if (!k || !/^[0-9a-f]{64}$/i.test(String(k.pub || ''))) continue;
      const pub = String(k.pub).toLowerCase();
      if (k.revoked) { revoked.push(pub); continue; }
      if (typeof k.exp === 'number' && k.exp < now) continue;
      active.push(pub);
    }
    return { ok: true, at: km.at, active, revoked };
  } catch { return { ok: false }; }
}
/** Действующие ключи проверки манифестов релизов: зашитые (кроме отозванных) + активные из keys.json. */
export function effectiveKeys(builtin, keysInfo) {
  const b = (Array.isArray(builtin) ? builtin : [builtin]).map((k) => String(k).toLowerCase());
  if (!keysInfo || !keysInfo.ok) return b;
  const rev = new Set(keysInfo.revoked || []);
  const out = b.filter((k) => !rev.has(k));
  for (const k of keysInfo.active || []) if (!rev.has(k) && !out.includes(k)) out.push(k);
  return out.length ? out : b; // отозвать ВСЁ нельзя — иначе клиент навсегда без обновлений
}
/** Свежее ли новое keys.json относительно сохранённого (защита от отката самого списка ключей). */
export function keysNewer(km, prev) { return !prev || !prev.ok || (km && km.ok && km.at > prev.at); }
