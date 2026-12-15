// retention.js — сроки хранения истории.
// Перечень как просил админ: вечно, 1 год, полгода, 3 мес, 1 мес, 2 недели,
// 1 неделя, 3 дня, 1 день. Пользовательский срок НЕ может превышать админский.
const DAY = 86400;
export const RETENTIONS = {
  forever: Infinity,
  '1y': 365 * DAY,
  '6mo': 182 * DAY,
  '3mo': 91 * DAY,
  '1mo': 30 * DAY,
  '2w': 14 * DAY,
  '1w': 7 * DAY,
  '3d': 3 * DAY,
  '1d': 1 * DAY,
};
export const RETENTION_NAMES = Object.keys(RETENTIONS);
// 2.1.54: плюс СВОЙ срок пользователя — «<число><ед>», ед = m (минуты), h (часы), d (дни): 15m, 6h, 45d;
// границы 1 минута … 3650 дней (та же грамматика, что в packages/client/src/retention-keys.js).
// Админский срок сервера — по-прежнему именованный (админка предлагает список); чистка идёт раз в час,
// минутные сроки в личке точнее дочищает само приложение (у него свой таймер).
const CUSTOM_RE = /^([1-9]\d{0,3})([mhd])$/;
export function customRetentionSeconds(name) {
  const m = CUSTOM_RE.exec(String(name || '')); if (!m) return null;
  const n = parseInt(m[1], 10); const s = n * (m[2] === 'm' ? 60 : m[2] === 'h' ? 3600 : DAY);
  return s >= 60 && s <= 3650 * DAY ? s : null;
}
export function isValidRetention(name) { return Object.prototype.hasOwnProperty.call(RETENTIONS, name) || customRetentionSeconds(name) != null; }
export function retentionSeconds(name) { if (Object.prototype.hasOwnProperty.call(RETENTIONS, name)) return RETENTIONS[name]; const c = customRetentionSeconds(name); return c != null ? c : Infinity; }

/**
 * Клампинг: вернуть более СТРОГИЙ (короткий) из двух сроков.
 * Если пользователь просит дольше админского — вернётся админский.
 */
export function clampRetention(userName, adminName) {
  const u = isValidRetention(userName) ? userName : 'forever';
  const a = isValidRetention(adminName) ? adminName : 'forever';
  return retentionSeconds(u) <= retentionSeconds(a) ? u : a;
}
