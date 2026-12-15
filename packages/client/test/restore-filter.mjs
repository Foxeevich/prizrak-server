// restore-filter.mjs — 2.1.195 (Fox 29.09): восстановление из копии на Drive не воскрешает стёртую переписку и
// сообщения старше срока автоудаления лички.
import { PrizrakClient } from '../src/client.js';
let fails = 0; const ok = (c, m) => { if (!c) { fails++; console.error('❌', m); } else console.log('✅', m); };
const c = new PrizrakClient({ name: 'fox', userId: 'fox:prizrak.im', baseUrl: 'http://127.0.0.1:1' });
const now = Date.now(), DAY = 864e5;
c.purged = { 'sniper:prizrak.im': { seq: 0, at: now - DAY } };
c.dmRetention = { 'bob:prizrak.im': { ttl: '3d', owner: 'fox:prizrak.im', at: now - 10 * DAY } };
ok(c.isRestorable('sniper:prizrak.im', now - 10 * DAY) === false, 'стёртая везде переписка (19 сентября) — не восстанавливается');
ok(c.isRestorable('sniper:prizrak.im', now - 1000) === true, 'новое после стирания — восстанавливается');
c.purged['sniper:prizrak.im'].seq = 500;
ok(c.isRestorable('sniper:prizrak.im', now, 400) === false && c.isRestorable('sniper:prizrak.im', 0, 600) === true, 'есть seq — сравниваем по seq сервера');
ok(c.isRestorable('bob:prizrak.im', now - 4 * DAY) === false, 'старше срока автоудаления лички (3 дня) — нет');
ok(c.isRestorable('bob:prizrak.im', now - 2 * DAY) === true, 'в пределах срока — да');
ok(c.isRestorable('!room:prizrak.im', now - 100 * DAY, 0, true) === true, 'группы — по своим правилам хоста');
ok(c.isRestorable('fox:prizrak.im', now - 100 * DAY) === true, 'Избранное не истекает');
console.log(fails ? `❌ провалов: ${fails}` : '🎉 фильтр восстановления из Drive — ок');
process.exit(fails ? 1 : 0);
