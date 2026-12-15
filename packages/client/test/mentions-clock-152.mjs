// mentions-clock-152.mjs — 2.1.152 по журналу пользователя 28.09:
//  1) «битый» справочник упоминаний (Map/Set после JSON → {}) не роняет разметку — раньше лента группы обрывалась на «@»;
//  2) время отправки по часам сервера, если часы устройства ушли больше чем на минуту (у пользователя — на 17 минут).
import { memberIndex, splitMentions, resolveMentions, mentionText } from '../src/mentions.js';
import { PrizrakClient } from '../src/client.js';
let fails = 0; const ok = (c, m) => { if (!c) { fails++; console.error('❌', m); } else console.log('✅', m); };

const good = memberIndex(['ann:chat.org', 'bob:chat.org']);
const broken = JSON.parse(JSON.stringify(good)); // так он лежал на диске: { byLocal: {}, ids: {} }
let parts = null, threw = false;
try { parts = splitMentions('привет @ann и @bob:chat.org', broken, ['ann:chat.org']); } catch { threw = true; }
ok(!threw, 'битый справочник: splitMentions не бросает');
ok(parts && parts.some((p) => p.t === 'mention' && p.userId === 'ann:chat.org'), 'упоминание из поля mentions всё равно подсвечено');
ok((() => { try { resolveMentions('@ann', broken); mentionText('ann:chat.org', broken); return true; } catch { return false; } })(), 'resolveMentions/mentionText с битым справочником не бросают');
ok(splitMentions('@ann', good).some((p) => p.t === 'mention'), 'нормальный справочник работает как раньше');

const c = new PrizrakClient({ name: 'fox', userId: 'fox:chat.org', baseUrl: 'http://127.0.0.1:1' });
const hdr = (ms) => ({ headers: { get: (k) => (k === 'date' ? new Date(ms).toUTCString() : null) } });
c._noteSrvDate(hdr(Date.now() + 20000));
ok(Math.abs(c.nowMs() - Date.now()) < 2000, 'расхождение 20 с — поправку не применяем (дрожание сети)');
const c2 = new PrizrakClient({ name: 'fox', userId: 'fox:chat.org', baseUrl: 'http://127.0.0.1:1' });
c2._noteSrvDate(hdr(Date.now() + 1042000));
ok(Math.abs(c2.nowMs() - (Date.now() + 1042000)) < 2000, 'часы отстают на 1042 с — «сейчас» по серверу');
ok(Math.abs(c2.clockSkewMs() - 1042000) < 2000, 'clockSkewMs отдаёт поправку для окна');
console.log(fails ? `❌ провалов: ${fails}` : '🎉 упоминания + часы — ок');
process.exit(fails ? 1 : 0);
