// sound-gate.mjs — лесенка звука входящих (2.1.152 / Android 2.1.190).
import { createSoundGate } from '../src/sound-gate.js';
let fails = 0; const ok = (c, m) => { if (!c) { fails++; console.error('❌', m); } else console.log('✅', m); };
let T = 1_000_000; const g = createSoundGate({ now: () => T });
const at = (sec) => { T = 1_000_000 + sec * 1000; return g.shouldRing(); };

ok(at(0) === true, 'первое сообщение — звук');
ok(at(3) === false && at(10) === false && at(14) === false, 'в первые 15 с — без звука');
ok(at(16) === true, 'после 15 с — снова звук');
ok(at(20) === false && at(40) === false, 'вторая пауза длиннее (30 с): 20 с и 40 с — тихо');
ok(at(47) === true, 'после 30 с — звук');
ok(at(80) === false && at(100) === false, 'третья пауза 60 с — тихо');
ok(at(108) === true, 'после 60 с — звук');
ok(at(200) === false, 'четвёртая пауза 2 мин — тихо');
ok(at(229) === true, 'потолок: 2 мин');
ok(at(260) === false, 'дальше пауза не растёт больше 2 мин (тихо через 31 с)');
ok(at(350) === true, 'через 2 мин снова звук');
ok(at(600) === true, 'тишина больше 2 мин → лесенка заново, звук');
ok(at(605) === false && at(617) === true, 'и первая ступень снова 15 с');
T += 1000; ok(g.shouldRing({ force: true }) === true, '@упоминание пробивает паузу');
T += 1000; ok(g.shouldRing() === false, 'но лесенку двигает — следующее тихо');
console.log(fails ? `❌ провалов: ${fails}` : '🎉 лесенка звука — ок');
process.exit(fails ? 1 : 0);
