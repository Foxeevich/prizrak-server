// hwid.js — «отпечаток устройства» для бесплатного периода VPN (один триал на устройство).
//
// Идея: устройство считает НЕСКОЛЬКО железных/системных идентификаторов, каждый
// превращает в необратимый хеш и отдаёт Банку только хеши. Банк считает устройство
// «уже брало триал», если совпал ЛЮБОЙ из хешей — так клон приложения (новый
// ANDROID_ID, тот же Widevine) или сброс до заводских (новый ANDROID_ID, тот же
// Widevine) не дают второго триала. Сырые серийники Банк не видит никогда.
//
// Хеш (ОДИНАКОВО в Node, Kotlin и любой другой реализации — см. test/hwid.mjs):
//   h = sha256(utf8("prizrak-hwid-v1|" + kind + "|" + raw))
//   повторить h = sha256(h) ещё HWID_ROUNDS-1 раз; hex в нижнем регистре.
// Раунды — чтобы короткие серийники (Mac serial ~12 символов) нельзя было
// перебрать по хешу быстро; kind в соли — чтобы одинаковые строки разных видов
// не совпадали.
//
// Модуль чистый: сбор сырых значений делает хост (Electron main / Kotlin), сюда
// приходят пары {kind, value}. sha256 передаётся снаружи (Node crypto / subtle).

export const HWID_VERSION = 1;
export const HWID_ROUNDS = 10000;
export const HWID_SALT = 'prizrak-hwid-v1';
export const HWID_MAX_IDS = 6;

/** Виды идентификаторов (whitelist — Банк отбрасывает незнакомые). */
export const HWID_KINDS = [
  'widevine',    // Android: MediaDrm deviceUniqueId (keybox) — переживает сброс
  'androidId',   // Android: Settings.Secure.ANDROID_ID (на ключ подписи приложения)
  'devicecheck', // iOS: DeviceCheck-токен (биты у Apple) — на будущее
  'idfv',        // iOS: identifierForVendor — на будущее
  'platformUuid',// macOS: IOPlatformUUID
  'serial',      // macOS: IOPlatformSerialNumber / Windows BaseBoard serial
  'machineGuid', // Windows: HKLM\SOFTWARE\Microsoft\Cryptography\MachineGuid
  'smbiosUuid',  // Windows/Linux: SMBIOS system UUID
  'diskSerial',  // Windows/Linux: серийник первого диска
  'machineId',   // Linux: /etc/machine-id
  'mac',         // Linux: MAC первого проводного интерфейса
];

// Мусорные значения, которые ставят производители плат/виртуалки вместо серийников.
const JUNK = new Set([
  '', '0', '00', 'none', 'null', 'undefined', 'unknown', 'default string', 'default', 'system serial number',
  'to be filled by o.e.m.', 'to be filled by oem', 'not specified', 'not applicable', 'n/a', 'na', 'oem', 'empty',
  '03000200-0400-0500-0006-000700080009', '00000000-0000-0000-0000-000000000000', 'ffffffff-ffff-ffff-ffff-ffffffffffff',
  '00020003-0004-0005-0006-000700080009', '12345678-1234-1234-1234-123456789012', '0123456789', '123456789',
  'serial', 'invalid', 'chassis serial number', 'base board serial number', 'no asset tag', 'xxxxxxxx',
  '9774d56d682e549c', // известный «общий» ANDROID_ID старых эмуляторов/прошивок
]);

/** Нормализовать сырое значение: обрезать, схлопнуть регистр, выкинуть кавычки/пробелы. */
export function normId(v) {
  if (v == null) return '';
  let s = String(v).trim().replace(/^["']+|["']+$/g, '').trim().toLowerCase();
  s = s.replace(/\s+/g, ' ');
  return s;
}

/** Мусор ли (пустое, заглушка производителя, одни нули/F, слишком короткое). */
export function isJunkId(v) {
  const s = normId(v);
  if (s.length < 4) return true;
  if (JUNK.has(s)) return true;
  const core = s.replace(/[^0-9a-z]/g, '');
  if (core.length < 4) return true;
  if (/^(0+|f+|1+|9+|x+|z+)$/.test(core)) return true;   // 0000…, ffff…, xxxx…
  if (/^(00:){5}00$/.test(s) || /^(ff:){5}ff$/.test(s)) return true;
  if (/^(.)\1+$/.test(core)) return true;                // один и тот же символ
  return false;
}

/** Хеш идентификатора. sha256(bytes: Uint8Array) → Uint8Array — синхронно. */
export function hwidHash(kind, raw, sha256) {
  const enc = typeof TextEncoder !== 'undefined' ? new TextEncoder() : { encode: (s) => Uint8Array.from(Buffer.from(s, 'utf8')) };
  let h = sha256(enc.encode(HWID_SALT + '|' + kind + '|' + normId(raw)));
  for (let i = 1; i < HWID_ROUNDS; i++) h = sha256(h);
  return Array.from(h, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Собрать отпечаток из сырых значений: [{kind, value}] → {v, platform, vm, ids:[{kind, hash}]}.
 * Мусор и неизвестные виды выкидываются, дубли схлопываются, порядок — по HWID_KINDS.
 */
export function buildHwid({ platform, vm = false, raw = [] }, sha256) {
  const seen = new Set(); const ids = [];
  for (const kind of HWID_KINDS) {
    for (const r of raw) {
      if (!r || r.kind !== kind || isJunkId(r.value)) continue;
      const hash = hwidHash(kind, r.value, sha256);
      if (seen.has(hash)) continue;
      seen.add(hash); ids.push({ kind, hash });
      break; // один хеш на вид
    }
    if (ids.length >= HWID_MAX_IDS) break;
  }
  return { v: HWID_VERSION, platform: String(platform || 'unknown').slice(0, 16), vm: !!vm, ids };
}

/** Проверка формы отпечатка (клиент перед отправкой / Банк при приёме — та же логика). */
export function validHwid(h) {
  if (!h || typeof h !== 'object' || !Array.isArray(h.ids)) return false;
  if (h.ids.length < 1 || h.ids.length > HWID_MAX_IDS) return false;
  return h.ids.every((x) => x && HWID_KINDS.includes(x.kind) && typeof x.hash === 'string' && /^[0-9a-f]{64}$/.test(x.hash));
}

/** Хеши списком (для GET-параметра hw=…). */
export function hwidHashes(h) { return validHwid(h) ? h.ids.map((x) => x.hash) : []; }

/** Признаки виртуалки/эмулятора по строкам производителя/модели (общая эвристика для всех платформ). */
export function looksVirtual(...strs) {
  const s = strs.filter(Boolean).join(' ').toLowerCase();
  return /vmware|virtualbox|vbox|qemu|\bkvm\b|hyper-v|hyperv|virtual machine|parallels|\bxen\b|bochs|bhyve|\butm\b|goldfish|ranchu|generic_x86|sdk_gphone|android sdk built|emulator|genymotion|bluestacks|\bnox\b|ldplayer|\bmemu\b|innotek|proxmox|droid4x/.test(s);
}
