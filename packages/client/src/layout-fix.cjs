// layout-fix — «не та раскладка»: ye ukfdyjt xnj → ну главное что.
//
// Словарь не нужен. Текст «пересаживаем» с QWERTY на ЙЦУКЕН (и обратно) и оба прочтения
// оцениваем статистикой языка: доля частых биграмм, доля гласных, длинные цепочки согласных.
// Если перевод читается как русский (или английский) заметно лучше оригинала — это
// перепутанная раскладка. Всё считается на устройстве, ничего никуда не уходит.
//
// Один и тот же файл работает как CommonJS (Node/тесты, React Native через Metro) и как
// обычный <script> в renderer десктопа (window.LayoutFix).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LayoutFix = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  // QWERTY → ЙЦУКЕН (буквы и знаки на буквенных клавишах). Регистр обрабатывается отдельно.
  const EN = "qwertyuiop[]asdfghjkl;'zxcvbnm,./`";
  const RU = 'йцукенгшщзхъфывапролджэячсмитьбю.ё';
  const EN_S = 'QWERTYUIOP{}ASDFGHJKL:"ZXCVBNM<>?~';
  const RU_S = 'ЙЦУКЕНГШЩЗХЪФЫВАПРОЛДЖЭЯЧСМИТЬБЮ,Ё';
  const en2ru = new Map(), ru2en = new Map();
  for (let i = 0; i < EN.length; i++) { en2ru.set(EN[i], RU[i]); en2ru.set(EN_S[i], RU_S[i]); }
  for (let i = 0; i < RU.length; i++) { ru2en.set(RU[i], EN[i]); ru2en.set(RU_S[i], EN_S[i]); }
  // Обратная неоднозначность: '.' → 'ю' (клавиша ю) vs '/'→'.'; ',' → 'б'. Для латиницы '.' и ','
  // чаще настоящие знаки, поэтому в переводе EN→RU оставляем '.' и ',' как есть, если стоят на конце
  // слова/перед пробелом (см. toRu).
  ru2en.set('.', '/'); ru2en.set(',', '?');
  // Знаки на цифровых клавишах с Shift: в русской раскладке Shift+2..7 дают " № ; % : ?
  for (const [a, b] of [['@', '"'], ['#', '№'], ['$', ';'], ['^', ':'], ['&', '?']]) en2ru.set(a, b);
  ru2en.set('"', '@'); ru2en.set('№', '#');

  const RU_VOWELS = 'аеёиоуыэюя', EN_VOWELS = 'aeiouy';
  // Частые биграммы (взвешены: чем чаще, тем больше вклад). Списки составлены по частотным
  // словарям; этого хватает, чтобы отличить осмысленный текст от «мусора» другой раскладки.
  const RU_BI = 'ст но то на ен ов ни ра во ко ре ал по ро ли ер ан ор ол го не ос ло ва ат ел ет ин ка ль та пр ес ом ри ск од те ла де ти ит ия ем ны ди ме ог ак из да ми ве ру ле ое ки ые ем ое ся ть ль ья ий ые ая ую ее ие ые ых им ам ым ём ан ун ум ус ух уч ут ша ши ще жи же чт ча чи чу бы бо бе ба бр ви ви вл вн вр вс вы га ге ги гл гр ду до дн др ду ды за зн зы зд ил им ир ис ка ке кл кн ко кр ку лу лю ля ма мн мо му мы на не ни но ну ны об од ож оз ок он оп от ош па пе пи пл пр пу ры рь са се си сл см сн со сп ср су сь ся тв то тр ту ты ть тя уд уж уз ук ул ур ус хо це ци чн чт шь эт юд ют яз як ят ящ ль'.split(' ');
  const EN_BI = 'th he in er an re on at en nd ti es or te of ed is it al ar st to nt ng se ha as ou io le ve co me de hi ri ro ic ne ea ra ce li ch ll be ma si om ur ca el ta la ns di fo ho pe ec pr no ct us ac ot il tr ly nc et ut ss so rs un lo wa ge ie wh ee wi em ad ol rt po we na ul ni ts mo ow pa im mi ai sh ir su id os iv ia am fi ci vi pl ig tu ev ld ry mp fe bl ab gh ty op wo sa ay ex ke fr oo av ag if ap gr od bo sp rd do uc bu ei ov by rm ep tt oc fa ef cu rn sc gi da yo cr cl du ga qu ue ff ba ey ls va um pp ua up lu go ht ru ug ds lt pi rc rr eg au ck ew mu br bi pt ak pu ui rg ib tl ny ki rk ys ob mm fu ph og ms ye ud mb ip ub oi rl gu dr hr cc tw ft wn nu af hu nn eo vo rv nf gn sm fl iz ok nl my gl aw ju oa sy sl ps jo lf nv nk kn gs dy hy ze ks xt ik dd cy rp sk oe oy ws dl rf eu dg wr yi nm eb rb tm eh tc gy'.split(' ');
  const RU_SET = new Set(RU_BI), EN_SET = new Set(EN_BI);
  // Допустимые сочетания согласных в английском; всё остальное (jt, xn, kj, fv…) — верный признак
  // «мусора» другой раскладки. В русском кластеры согласных свободнее, там такой проверки нет.
  const EN_CLUSTERS = new Set('th sh ch ph wh ck ng nk nt nd st sp sc sk sl sm sn sw tr tw pr pl bl br cr cl dr fr fl gr gl gh ld lt lk lp ls lm mp mb rt rd rk rm rn rp rs rb rc rg rl rv rf ct pt ft ns nc dg lf ll ss tt pp nn mm rr dd ff gg bb cc zz ws ds ts ks ps bs gs ms vs nl tl dl sf wr kn gn wn ws lv lw ntl sch str spr scr thr chr shr tch dth ght lch rch nch lth rth'.split(' '));
  const RU_LET = /[а-яё]/i, EN_LET = /[a-z]/i;

  function conv(text, map) {
    let out = '';
    for (const ch of text) out += map.has(ch) ? map.get(ch) : ch;
    return out;
  }
  // EN→RU: знаки '.' и ',' переводим в 'ю'/'б' только внутри слова (ye ukfdyjt xnj, → «что,» — запятая
  // перед пробелом остаётся запятой; «gjkyjcnm.» в конце → «полностью»? нет: точка в конце — точка).
  function toRu(text) {
    let out = '';
    const arr = [...text];
    for (let i = 0; i < arr.length; i++) {
      const ch = arr[i];
      if (ch === '.' || ch === ',') {
        // Настоящий знак стоит перед пробелом/концом; «клавиша буквы» — прямо перед буквой (,skj → было).
        const next = arr[i + 1];
        const glued = next != null && /[a-z,.;'\[\]`]/i.test(next);
        out += glued ? (ch === '.' ? 'ю' : 'б') : ch;
        continue;
      }
      if (ch === '?' && (arr[i + 1] == null || arr[i + 1] === ' ' || arr[i + 1] === '\n')) { out += '?'; continue; } // вопрос в конце — вопрос
      out += en2ru.has(ch) ? en2ru.get(ch) : ch;
    }
    return out;
  }
  function toEn(text) { return conv(text, ru2en); }

  /** Оценка «похожести на язык» 0..1 для строки только из букв этого языка (и пробелов). */
  function score(text, lang) {
    const letRe = lang === 'ru' ? RU_LET : EN_LET, vow = lang === 'ru' ? RU_VOWELS : EN_VOWELS, set = lang === 'ru' ? RU_SET : EN_SET;
    const words = text.toLowerCase().split(/[^a-zа-яё]+/i).filter(Boolean);
    let letters = 0, vowels = 0, bi = 0, biHit = 0, badRun = 0, foreign = 0, badBi = 0;
    for (const w of words) {
      let run = 0;
      for (let i = 0; i < w.length; i++) {
        const ch = w[i];
        if (!letRe.test(ch)) { foreign++; continue; }
        letters++;
        if (vow.includes(ch)) { vowels++; run = 0; } else { run++; if (run >= 4) badRun++; }
        if (i > 0 && letRe.test(w[i - 1])) {
          bi++; const pair = w[i - 1] + ch; if (set.has(pair)) biHit++;
          if (lang === 'en' && !vow.includes(ch) && !vow.includes(w[i - 1]) && !EN_CLUSTERS.has(pair)) badBi++;
        }
      }
      if (w.length === 1 && !(lang === 'ru' ? 'иявоусакж'.includes(w) : 'ai'.includes(w))) badRun += 0.5; // одинокая буква
    }
    if (!letters) return 0;
    if (foreign / (letters + foreign) > 0.2) return 0; // не та письменность
    const vr = vowels / letters;
    const vowelOk = vr >= 0.2 && vr <= 0.65 ? 1 : Math.max(0, 1 - Math.abs(vr - 0.42) * 3);
    const biScore = bi ? biHit / bi : (letters >= 2 ? 0.3 : 0.5);
    const penalty = Math.min(1, badRun / Math.max(1, words.length));
    let sc = 0.65 * biScore + 0.35 * vowelOk - 0.5 * penalty - (bi ? 0.6 * badBi / bi : 0);
    if (letters >= 3 && vowels === 0) sc *= 0.5; // слово без гласных — не слово
    return Math.max(0, sc);
  }

  const SHORT_RU = new Set('в к с у и я о а на не но по за от до из ну ты он мы вы же ли бы то это как что там тут все уже ещё еще да'.split(' '));
  const SHORT_EN = new Set('a i to in is it of on or so we me my up us no do go if at an as be by am ok he'.split(' '));
  const SKIP_TOKEN = /(^[a-z][a-z0-9+.-]*:\/\/)|(^[a-z0-9_.-]+:[a-z0-9.-]+\.[a-z]{2,}$)|@|\d|^\/|^#|^\$|^`|[{}<>=\\]/i;
  const MIN_LETTERS = 3;

  /** Решение для одного фрагмента текста одной письменности. */
  function judge(text) {
    const hasRu = RU_LET.test(text), hasEn = EN_LET.test(text);
    if (hasRu === hasEn) return null; // смешанная письменность или без букв — целиком не судим
    const letters = (text.match(hasRu ? /[а-яё]/gi : /[a-z]/gi) || []).length;
    if (letters < MIN_LETTERS) return null;
    if (hasEn) {
      const conv = toRu(text);
      const s0 = score(text, 'en'), s1 = score(conv, 'ru');
      if (s1 - s0 >= 0.28 && s1 >= 0.5) return { text: conv, from: 'en', to: 'ru', confidence: +(s1 - s0).toFixed(2) };
    } else {
      const conv = toEn(text);
      const s0 = score(text, 'ru'), s1 = score(conv, 'en');
      if (s1 - s0 >= 0.28 && s1 >= 0.5) return { text: conv, from: 'ru', to: 'en', confidence: +(s1 - s0).toFixed(2) };
    }
    return null;
  }

  /**
   * Предложить исправление раскладки для всего сообщения.
   * Возвращает null (всё в порядке) или { text, from, to, confidence, words } — исправленный текст.
   * Ссылки, адреса user:domain, числа, код — не трогаются никогда.
   */
  function suggest(input) {
    const src = String(input || '');
    if (!src.trim()) return null;
    const tokens = src.split(/(\s+)/); // сохраняем пробелы
    const judgeable = tokens.filter((t, i) => i % 2 === 0 && t && !SKIP_TOKEN.test(t));
    if (!judgeable.length) return null;
    const joined = judgeable.join(' ');
    // 1) Всё сообщение одной письменности — судим целиком (надёжнее, чем по словам).
    const whole = judge(joined);
    if (whole) {
      const from = whole.from, to = whole.to;
      let changed = 0;
      const out = tokens.map((t, i) => {
        if (i % 2 || !t || SKIP_TOKEN.test(t)) return t;
        const c = to === 'ru' ? toRu(t) : toEn(t);
        // Слово, которое в исходной раскладке читается явно лучше («ok» → «щл»), оставляем как есть.
        const letters = (t.match(/[a-zа-яё]/gi) || []).length;
        if (letters >= 2 && score(t, from) > score(c, to) + 0.2) return t;
        changed++; return c;
      }).join('');
      return changed ? { text: out, from, to, confidence: whole.confidence, words: changed } : null;
    }
    // 2) Смешанный текст — только отдельные длинные слова с высокой уверенностью.
    let changed = 0, to = null, conf = 0;
    const conv = tokens.map((t, i) => {
      if (i % 2 || !t || SKIP_TOKEN.test(t)) return t;
      const letters = (t.match(/[a-zа-яё]/gi) || []).length; if (letters < 5) return t;
      const j = judge(t); if (!j || j.confidence < 0.45) return t;
      changed++; to = j.to; conf = Math.max(conf, j.confidence); return j.text;
    });
    if (!changed) return null;
    // Короткие служебные слова той же «чужой» письменности рядом с исправленными — тоже переводим
    // («pfdnhf d 10» → «завтра в 10»), но только если перевод даёт настоящее короткое слово.
    const SHORT = to === 'ru' ? SHORT_RU : SHORT_EN, wrongRe = to === 'ru' ? /^[a-z,.'\[\];]+$/i : /^[а-яё]+$/i;
    const out = conv.map((t, i) => {
      if (i % 2 || !t || t !== tokens[i] || !wrongRe.test(t) || t.length > 3) return t;
      const c = (to === 'ru' ? toRu(t) : toEn(t)).toLowerCase();
      return SHORT.has(c) ? (to === 'ru' ? toRu(t) : toEn(t)) : t;
    }).join('');
    return { text: out, from: to === 'ru' ? 'en' : 'ru', to, confidence: conf, words: changed };
  }

  return { suggest, toRu, toEn, score, judge };
});
