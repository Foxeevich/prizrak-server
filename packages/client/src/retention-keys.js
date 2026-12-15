// retention-keys.js — ключи сроков автоудаления (чистые функции, общие для desktop/mobile; сервер — retention.js).
//
// Именованные ключи (как в админке сервера): forever, 1y, 6mo, 3mo, 1mo, 2w, 1w, 3d, 1d.
// 2.1.149: плюс СВОЙ срок — «<число><ед>», где ед = m (минуты), h (часы), d (дни): 15m, 6h, 45d.
// Границы: от 1 минуты до 3650 дней. '1mo' — это месяц (именованный), а не «1 минута·o»: регулярка требует
// точного совпадения, так что пересечений нет. Старый сервер такой ключ отвергнет («Недопустимый срок»),
// приложение покажет ошибку; старое приложение собеседника покажет ключ как есть («…через 6h»).
const MIN = 60e3, HOUR = 3600e3, DAY = 86400e3;
export const NAMED_MS = { forever: Infinity, '1y': 365 * DAY, '6mo': 182 * DAY, '3mo': 91 * DAY, '1mo': 30 * DAY, '2w': 14 * DAY, '1w': 7 * DAY, '3d': 3 * DAY, '1d': DAY };
const CUSTOM_RE = /^([1-9]\d{0,3})([mhd])$/;
export const CUSTOM_MAX_MS = 3650 * DAY;

/** Разбор своего срока: {n, unit, ms} либо null. */
export function parseCustomRetention(key) {
  const m = CUSTOM_RE.exec(String(key || '').trim()); if (!m) return null;
  const n = parseInt(m[1], 10); const unit = m[2]; const ms = n * (unit === 'm' ? MIN : unit === 'h' ? HOUR : DAY);
  if (ms < MIN || ms > CUSTOM_MAX_MS) return null;
  return { n, unit, ms };
}
export function isRetentionKey(key) { return Object.prototype.hasOwnProperty.call(NAMED_MS, key) || !!parseCustomRetention(key); }
/** Срок в мс; Infinity — «вечно»/пусто/неизвестный ключ (не удаляем то, чего не понимаем). */
export function retentionMs(key) {
  if (!key || key === 'forever' || key === 'off') return Infinity;
  if (Object.prototype.hasOwnProperty.call(NAMED_MS, key)) return NAMED_MS[key];
  const c = parseCustomRetention(key); return c ? c.ms : Infinity;
}
/** Собрать ключ из числа и единицы (для формы «свой срок»); null, если вне границ. */
export function makeCustomRetention(n, unit) { const k = `${parseInt(n, 10) || 0}${unit}`; return parseCustomRetention(k) ? k : null; }

const RU_NAMED = { forever: 'никогда', '1y': '1 год', '6mo': '6 месяцев', '3mo': '3 месяца', '1mo': '1 месяц', '2w': '2 недели', '1w': '1 неделю', '3d': '3 дня', '1d': '1 день' };
const RU_SHORT = { forever: '∞', '1y': '1 год', '6mo': '6 мес', '3mo': '3 мес', '1mo': '1 мес', '2w': '2 нед', '1w': '1 нед', '3d': '3 дня', '1d': '1 день' };
function plural(n, one, few, many) { const a = n % 10, b = n % 100; return b >= 11 && b <= 14 ? many : a === 1 ? one : a >= 2 && a <= 4 ? few : many; }
/** Подпись «через …» (винительный): 15 минут, 6 часов, 45 дней, 1 неделю. */
export function retentionLabelRu(key) {
  if (RU_NAMED[key]) return RU_NAMED[key];
  const c = parseCustomRetention(key); if (!c) return String(key || '');
  const w = c.unit === 'm' ? ['минуту', 'минуты', 'минут'] : c.unit === 'h' ? ['час', 'часа', 'часов'] : ['день', 'дня', 'дней'];
  return `${c.n} ${plural(c.n, ...w)}`;
}
/** Короткая подпись для кнопок/бейджей: 15 мин, 6 ч, 45 дн. */
export function retentionShortRu(key) {
  if (RU_SHORT[key]) return RU_SHORT[key];
  const c = parseCustomRetention(key); if (!c) return String(key || '');
  return `${c.n} ${c.unit === 'm' ? 'мин' : c.unit === 'h' ? 'ч' : 'дн'}`;
}
/** Подпись по-английски (десктоп-i18n, манифесты): 15 min, 6 h, 45 days. */
export function retentionLabelEn(key) {
  const en = { forever: 'never', '1y': '1 year', '6mo': '6 months', '3mo': '3 months', '1mo': '1 month', '2w': '2 weeks', '1w': '1 week', '3d': '3 days', '1d': '1 day' };
  if (en[key]) return en[key];
  const c = parseCustomRetention(key); if (!c) return String(key || '');
  return `${c.n} ${c.unit === 'm' ? 'min' : c.unit === 'h' ? (c.n === 1 ? 'hour' : 'hours') : (c.n === 1 ? 'day' : 'days')}`;
}
