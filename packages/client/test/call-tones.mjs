// call-tones.mjs — гудки по нормам АТС РФ (Приказ Минкомсвязи № 160 от 27.06.2011, прил. 6, табл. 1).
import { CALL_TONES, TONE_FREQ, toneFor } from '../src/call-tones.js';
let fails = 0; const ok = (c, m) => { if (!c) { fails++; console.error('❌', m); } else console.log('✅', m); };
ok(TONE_FREQ === 425, 'частота 425 Гц');
ok(CALL_TONES.ringback.on >= 900 && CALL_TONES.ringback.on <= 1100 && CALL_TONES.ringback.off >= 3600 && CALL_TONES.ringback.off <= 4400, 'КПВ: 1,0 ± 0,1 с / 4,0 ± 0,4 с — длинные гудки');
ok(CALL_TONES.busy.on >= 300 && CALL_TONES.busy.on <= 400 && CALL_TONES.busy.on === CALL_TONES.busy.off, '«Занято»: 0,3–0,4 с, пауза равна посылке');
ok(CALL_TONES.congestion.on >= 150 && CALL_TONES.congestion.on <= 200 && CALL_TONES.congestion.on === CALL_TONES.congestion.off, '«Перегрузка»: 0,15–0,2 с, пауза равна посылке');
ok(toneFor('ringing') === 'ringback', 'идёт вызов → длинные');
ok(['busy', 'offline', 'noanswer', 'declined'].every((s) => toneFor(s) === 'busy'), 'занято / не в сети / нет ответа / отклонён → короткие');
ok(toneFor('error') === 'congestion' && toneFor('failed') === 'congestion', 'ошибка соединения → частые короткие');
ok(toneFor('connected') === null && toneFor(null) === null, 'разговор — без гудков');
console.log(fails ? `❌ провалов: ${fails}` : '🎉 гудки по нормам РФ — ок');
process.exit(fails ? 1 : 0);
