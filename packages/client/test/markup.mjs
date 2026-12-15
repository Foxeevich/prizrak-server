// markup.mjs — 2.1.177/2.1.214: разметка форматирования (общая для десктопа и телефона).
import { parseMarkup, stripMarkup, escapeMarkup, runsToMarkup, hasMarkup, markupToHtml, toggleStrikeAll, isStruckAll, plainMarkup } from '../src/markup.js';
let ok = 0, fail = 0; const t = (c, m) => { if (c) { ok++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };
const J = (x) => JSON.stringify(x);
t(J(parseMarkup('**ж** __к__ ++п++ ~~з~~ ||с|| `код`')[0].c.filter((n) => n.t !== 'text').map((n) => n.t)) === J(['b', 'i', 'u', 's', 'sp', 'code']), 'все виды строчного форматирования');
t(stripMarkup('**Жирно** и [сайт](https://a.b)\n> цитата\n```\nкод\n```') === 'Жирно и сайт\nцитата\nкод', 'обычный текст без разметки');
t(stripMarkup('C++ и C++, snake__case__x, a ** b') === 'C++ и C++, snake__case__x, a ** b', 'C++, snake__case и одиночные звёздочки — не форматирование');
t(stripMarkup('https://x.com/a__b__c') === 'https://x.com/a__b__c', 'подчёркивания внутри ссылки целы');
t(escapeMarkup('см. https://x.com/a__b**c и **') === 'см. https://x.com/a__b**c и \\**', 'ссылка не экранируется: ' + escapeMarkup('см. https://x.com/a__b**c и **'));
for (const s of ['см. https://x.com/a__b__c', 'a ** b', '**не жирный**', 'x `y` z', '> не цитата', 'C:\\path\\**', '[a](https://b)']) t(stripMarkup(escapeMarkup(s)) === s, 'экранирование туда-обратно: ' + s);
const md = runsToMarkup([{ s: 'Привет ', f: {} }, { s: 'мир', f: { b: true } }, { s: '\nцитата', f: { q: true } }, { s: '\nx=1', f: { pre: true, code: true } }, { s: '\nconst', f: { code: true } }]);
t(md === 'Привет **мир**\n> цитата\n```\nx=1\n```\n`const`', 'отрезки → разметка: ' + J(md));
t(!hasMarkup('просто текст, без звёзд') && hasMarkup('**x**'), 'быстрая проверка');
const big = '**'.repeat(30000) + 'x'; const t0 = Date.now(); parseMarkup(big); t(Date.now() - t0 < 1000, 'нет квадратичного перебора (60 КБ звёздочек)');
const html = markupToHtml('<b>**x**</b>', { esc: (s) => s.replace(/</g, '&lt;'), leaf: (s) => s.replace(/</g, '&lt;') });
t(!/<b>\*/.test(html) && html.includes('&lt;b>') && html.includes('<b>x</b>'), 'HTML экранируется, форматирование — тегами');
// 2.1.184 (Fox 04.10): «зачеркнуть / снять форматирование из контекстного меню»
{
  const a = 'Заявка 12: **починить** свет'; const st = toggleStrikeAll(a);
  t(st === '~~Заявка 12: **починить** свет~~' && isStruckAll(st) && toggleStrikeAll(st) === a, 'зачеркнуть всё → снять: ' + J(st));
  const two = toggleStrikeAll('строка 1\nстрока **2**\n');
  t(two === '~~строка 1~~\n~~строка **2**~~\n' && isStruckAll(two), 'построчно, пустые строки не трогаем');
  t(!isStruckAll('просто текст') && !isStruckAll('~~x~~ и ~~y~~') && toggleStrikeAll('a ~~b~~ c') === '~~a b c~~', 'частично зачёркнутое — не «всё зачёркнуто», вложенное ~~ убирается');
  t(plainMarkup(a) === 'Заявка 12: починить свет' && plainMarkup('без разметки') === 'без разметки' && stripMarkup(plainMarkup('цена **5** \\*звёзд\\*')) === 'цена 5 *звёзд*', 'снять форматирование — чистый текст, знаки экранированы');
}
console.log(`markup: ${ok} ok, ${fail} fail`); process.exit(fail ? 1 : 0);
