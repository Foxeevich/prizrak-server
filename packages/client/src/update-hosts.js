// update-hosts.js — куда клиент ходит за обновлениями и за моделями распознавания речи.
//
// Зеркала с ОДНИМИ И ТЕМИ ЖЕ файлами (решение Fox 20.09.2026):
//   • https://download.prizrak.im/update — ОСНОВНОЙ сервер обновлений для всех модулей (пока не поднят —
//     не отвечает, и клиент просто идёт дальше по списку; Fox добавит его в deploy.sh);
//   • https://ru.prizrak.im/update — сервер в РФ (виден из России);
//   • https://prizrak.im/update    — во Франции (из России не виден).
// Раскладка одинаковая: пакеты лежат в корне зеркала, манифесты — в `api/`, модели — в `models/`.
// Старый канал prizrak.paymoney.online из списка убран (с 2.1.105/2.1.144): Банк больше не сервер обновлений.
//
// Кто куда идёт (с 26.09.2026): из РФ — сначала download.prizrak.im, потом ru.prizrak.im; остальные —
// сначала prizrak.im. Это ТОЛЬКО ПОРЯДОК ОБХОДА: не ответило первое — клиент идёт к следующему. Поэтому
// ошибка определения страны ничего не ломает (максимум одна лишняя попытка), а если российское
// зеркало ляжет — все просто переедут на основное, как и просил Fox.
//
// Подмена невозможна в любом случае: манифест подписан ключом мейнтейнера (Ed25519), у каждого
// файла есть sha256. Но ссылки ВНУТРИ манифеста ведут на один конкретный сайт, поэтому файл
// качаем с ТОГО ЖЕ зеркала, которое отдало манифест (`rehost`) — иначе россиянин получил бы
// манифест с российского зеркала и ссылку на недоступный ему французский.
//
// Чистые функции без DOM/RN — тестируются node:test, используются в desktop/main.js и в мобиле.

export const UPDATE_BASES = {
  main: 'https://download.prizrak.im/update',
  ru: 'https://ru.prizrak.im/update',
  world: 'https://prizrak.im/update',
};

/** Часовые пояса России (IANA). Совпадение — надёжный признак «сейчас в РФ». */
export const RU_TIMEZONES = new Set([
  'Europe/Kaliningrad', 'Europe/Moscow', 'Europe/Simferopol', 'Europe/Kirov', 'Europe/Volgograd',
  'Europe/Astrakhan', 'Europe/Saratov', 'Europe/Ulyanovsk', 'Europe/Samara',
  'Asia/Yekaterinburg', 'Asia/Omsk', 'Asia/Novosibirsk', 'Asia/Barnaul', 'Asia/Tomsk',
  'Asia/Novokuznetsk', 'Asia/Krasnoyarsk', 'Asia/Irkutsk', 'Asia/Chita', 'Asia/Yakutsk',
  'Asia/Khandyga', 'Asia/Vladivostok', 'Asia/Ust-Nera', 'Asia/Magadan', 'Asia/Sakhalin',
  'Asia/Srednekolymsk', 'Asia/Kamchatka', 'Asia/Anadyr',
]);

/**
 * Похоже ли, что пользователь сейчас в России.
 * @param {object} s
 * @param {string} [s.country]  — код страны от системы: SIM/сеть оператора (Android) или страна
 *   системной локали (десктоп). Самый точный признак — если он есть, решает он.
 * @param {string} [s.timeZone] — IANA-зона («Europe/Moscow»). Решает, если страна неизвестна.
 * @param {string|string[]} [s.locale] — язык(и) системы («ru-RU»). Самый слабый признак, поэтому
 *   применяется последним: русский язык у эмигранта не должен перевешивать его часовой пояс.
 */
export function looksRussian({ country, timeZone, locale, homeDomain } = {}) {
  const c = String(country || '').trim().toUpperCase();
  if (c) return c === 'RU';                                   // страна известна — вопрос закрыт
  // 2.1.156 (Fox 26.09, пункт 0a): аккаунт на российском домашнем сервере (ru.prizrak.im, *.ru, *.рф) — Россия. После
  // страны от системы (SIM/сеть точнее), но ДО часового пояса и языка: россиянин под VPN с чужим поясом всё равно на ru.
  const hd = String(homeDomain || '').trim().toLowerCase().replace(/^.*:/, '').replace(/\.$/, '');
  if (hd && (hd === 'ru.prizrak.im' || hd.endsWith('.ru.prizrak.im') || /\.(ru|su|рф|xn--p1ai)$/.test(hd))) return true;
  const tz = String(timeZone || '').trim();
  if (tz) { if (RU_TIMEZONES.has(tz)) return true; if (tz.includes('/')) return false; } // зона известна и не наша
  const locs = Array.isArray(locale) ? locale : [locale];
  return locs.some((l) => /^ru\b|^ru[-_]/i.test(String(l || '').trim()));
}

/** Порядок обхода зеркал под этого пользователя (первым — самое вероятно доступное). */
export function updateBases(signals) {
  const { main, ru, world } = UPDATE_BASES;
  // 26.09.2026 (Fox): download.prizrak.im — первым только для РФ; остальные сначала идут на prizrak.im.
  return looksRussian(signals) ? [main, ru, world] : [world, main, ru];
}

// ── Банк Призраков (26.09.2026, Fox) ──
// prizrak.paymoney.online стоит в OVH, из РФ заблокирован. ru.prizrak.im (в РФ, до Банка достаёт) проксирует его
// как bank.ru.prizrak.im. Как и с зеркалами — это только ПОРЯДОК: не ответил первый, клиент идёт ко второму.
export const BANK_BASES = { direct: 'https://prizrak.paymoney.online', ru: 'https://bank.ru.prizrak.im' };
export function bankBases(signals) {
  const { direct, ru } = BANK_BASES;
  return looksRussian(signals) ? [ru, direct] : [direct, ru];
}

/**
 * Адреса манифеста по порядку. На каждом зеркале пробуем `api/<файл>` (штатное место) и
 * `<файл>` рядом с пакетами — чтобы клиент не остался без обновлений, если манифест выложили
 * не в ту папку. `extra` — свои адреса в конец (старые пути конкретного клиента).
 */
export function manifestUrls(file, signals, extra = []) {
  const name = String(file || '').replace(/^\//, '');
  const out = [];
  for (const b of updateBases(signals)) { out.push(`${b}/api/${name}`); out.push(`${b}/${name}`); }
  for (const u of extra) if (u && !out.includes(u)) out.push(u);
  return out;
}

/** Зеркало, с которого пришёл этот манифест: `<base>/api/<файл>` или `<base>/<файл>` → `<base>`. */
export function baseOfFeed(feed) {
  const u = String(feed || '').split('?')[0].replace(/\/+$/, '');
  return u.replace(/\/(?:api\/)?[^/]*$/, '');
}

/**
 * Ссылку из подписанного манифеста — на то зеркало, которое этот манифест отдало.
 * Все наши файлы лежат плоско (пакеты в корне зеркала, модели в `models/`), поэтому берём
 * имя файла и, если это модель, сохраняем папку. Пустой base → ссылка как есть.
 */
export function rehost(url, base) {
  const u = String(url || '');
  const b = String(base || '').replace(/\/+$/, '');
  if (!u || !b) return u;
  const clean = u.split('?')[0];
  const name = clean.split('/').pop();
  if (!name) return u;
  if (clean.startsWith(b + '/')) return u;                    // уже на этом зеркале
  return `${b}/${/\/models\/[^/]*$/.test(clean) ? 'models/' : ''}${name}`;
}

/** Хост без схемы — для коротких сообщений об ошибке в настройках. */
export const shortHost = (u) => String(u || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');

/**
 * 2.1.146/2.1.183: сигнал отмены по таймауту, который работает ВЕЗДЕ. В React Native (полифил abort-controller 3.x)
 * нет `AbortSignal.timeout` — вызов бросал TypeError, из-за чего `_bankFetch` на Android даже не пробовал
 * bank.ru.prizrak.im и уходил сразу на заблокированный в РФ прямой адрес («Загружаю страны…» навсегда).
 */
export function timeoutSignal(ms) {
  try { if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms); } catch {}
  try {
    if (typeof AbortController === 'function') { const c = new AbortController(); setTimeout(() => { try { c.abort(); } catch {} }, ms); return c.signal; }
  } catch {}
  return undefined;
}
