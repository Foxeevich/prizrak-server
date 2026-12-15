// gift-search.js — 07.10 (Fox): поиск подарка по названию на русском и английском. «лису» находит «Лиса»:
// у слов запроса длиннее трёх букв отрезаем частое окончание, ищем вхождение в названия (оба языка) и эмодзи.
const END = /(иями|ями|ами|ого|его|ому|ему|ой|ей|ом|ем|ах|ях|ов|ев|ам|ям|ую|юю|ая|яя|ые|ие|ый|ий|а|я|у|ю|ы|и|е|о|s)$/;
const norm = (s) => String(s || '').toLowerCase().replace(/ё/g, 'е');
export function giftQueryStems(q) {
  return norm(q).split(/[^\p{L}\p{N}]+/u).filter(Boolean).map((t) => (t.length > 3 ? t.replace(END, '') : t)).filter(Boolean);
}
export function giftMatches(g, q) {
  const st = giftQueryStems(q); if (!st.length) return true;
  const hay = norm((g && g.name) + ' ' + (g && g.nameEn) + ' ' + (g && g.emoji));
  return st.every((t) => hay.includes(t));
}
