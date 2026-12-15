// vpn-promo.js — 🎟 промокоды Призрак-VPN (27.09.2026, Fox). Чистые функции, общие для десктопа и мобилки.
//
// У пользователя один постоянный промокод (9 знаков: A–Z, 0–9), выдаёт Банк. Приглашённый активирует чужой код
// один раз и навсегда (до первой покупки VPN) → скидка на все оплаты; владелец получает процент с каждой оплаты.
// Реферальная ссылка ведёт на сайт: https://prizrak.im/?vpn=<код> → сайт открывает prizrak://vpn?promo=<код>
// (или страницу загрузки, если приложение не установлено); приложение открывает экран VPN, подставляет код
// и запоминает его навсегда.
export const PROMO_RE = /^[A-Z0-9]{9}$/;
export const PROMO_SITE = 'https://prizrak.im';
export const PROMO_SITE_RU = 'https://ru.prizrak.im'; // Fox 27.09: пользователям из РФ ссылку даём на российское зеркало сайта

/** Нормализовать ввод: верхний регистр, только A–Z/0–9, не длиннее 9. */
export function normPromo(s) { return String(s || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 9); }
export function isPromo(s) { return PROMO_RE.test(String(s || '')); }

/** Реферальная ссылка (для «Поделиться»/«Скопировать»). ru=true — на ru.prizrak.im (пользователь в РФ).
 *  2.1.214 (Fox 08.10): параметр ?ref= вместо ?vpn=. Старые ссылки с ?vpn= сайт понимает по-прежнему. */
export function promoLink(code, ru = false) { return `${ru ? PROMO_SITE_RU : PROMO_SITE}/?ref=${encodeURIComponent(normPromo(code))}`; }
/** Deep link для приложения (его открывает сайт). */
export function promoDeepLink(code) { return `prizrak://vpn?promo=${encodeURIComponent(normPromo(code))}`; }

/** Вытащить промокод из любой нашей ссылки: ?ref=…, ?vpn=… (старые), prizrak://vpn?promo=…, ?promo=…; null — если не про VPN. */
export function promoFromUrl(url) {
  const u = String(url || '').trim(); if (!u) return null;
  if (!/^(prizrak:\/\/|https?:\/\/(www\.|ru\.)?prizrak\.im)/i.test(u)) return null;
  const m = u.match(/[?&](?:ref|vpn|promo)=([A-Za-z0-9]{1,16})/) || u.match(/^prizrak:\/\/vpn\/([A-Za-z0-9]{1,16})/i);
  if (!m) return null;
  const c = normPromo(m[1]); return isPromo(c) ? c : null;
}

/** Цена со скидкой — ровно как считает Банк (ceil). */
export function discounted(price, pct) { const p = Number(price) || 0; const d = Number(pct) || 0; return d > 0 ? Math.ceil(p * (100 - d) / 100) : p; }

/** Текст для «Поделиться». */
export function shareText(code, pct, lang = 'ru', ru = false) {
  const link = promoLink(code, ru); const d = Number(pct) || 0;
  if (lang === 'en') return (d > 0 ? `Prizrak-VPN with a ${d}% discount using my promo code ${normPromo(code)}: ` : `Prizrak-VPN, my promo code ${normPromo(code)}: `) + link;
  return (d > 0 ? `Призрак-VPN со скидкой ${d}% по моему промокоду ${normPromo(code)}: ` : `Призрак-VPN, мой промокод ${normPromo(code)}: `) + link;
}
/** Уведомление владельцу промокода о начислении. */
export function refEventText(ghosts, lang = 'ru') {
  const g = Number(ghosts) || 0;
  return lang === 'en' ? `You received ${g} 👻 for a VPN referral` : `Вам зачислено ${g} 👻 за привлечённого на VPN реферала`;
}
