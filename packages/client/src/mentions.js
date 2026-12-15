// mentions.js — «@упоминания» в группах (как в Telegram), общая логика для десктопа и мобилы.
//
// Идентификатор пользователя в Призраке — `user:domain` (без «@»). В тексте упоминание пишется
// как `@user` (локальная часть) или `@user:domain`, если в группе двое с одинаковой локальной
// частью с разных серверов. По проводу в сообщении едет `mn: [userId, …]` — полные id, чтобы
// получатель узнал «это про меня» без угадываний по имени. Старые клиенты поле игнорируют и
// видят обычный текст «@user».
//
// Чистые функции без DOM — тестируются node:test, используются в renderer и в App.jsx.

export const MAX_MENTIONS = 50;

// 2.1.226 / 2.1.255: «@все» — упоминание всех участников группы разом (как @everyone в Telegram/Discord).
// По проводу в поле mn едет спецмаркер ALL_REF ('*'): получатель-участник видит «это про меня»,
// подсвечивается и получает уведомление даже при 🔕. Старые клиенты видят обычный текст «@все».
export const ALL_REF = '*';
// Зарезервированные слова-«обращения ко всем» (регистр не важен): рус. + англ.
const ALL_TOKENS = new Set(['все', 'всем', 'всех', 'all', 'here', 'everyone', 'channel']);
/** Токен (часть после «@») — это обращение ко всем? */
export const isAllToken = (token) => ALL_TOKENS.has(String(token || '').toLowerCase().replace(/:.*$/, ''));

/** Токен упоминания в тексте: @local или @local:domain. Буквы/цифры/._- как в userId. */
export const MENTION_RE = /(^|[^\p{L}\p{N}_@])@([\p{L}\p{N}_.\-]{1,64}(?::[\p{L}\p{N}.\-]{1,128})?)/gu;

export const localOf = (userId) => String(userId || '').split(':')[0];

/** Санитайз списка id перед отправкой/после приёма: строки, уникальные, ≤ MAX_MENTIONS. */
export function mentionsRef(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const x of list) {
    const s = String(x || '').trim().slice(0, 256);
    if (s === ALL_REF) { if (!out.includes(ALL_REF)) out.push(ALL_REF); }   // 2.1.226: «@все» — спецмаркер, не userId
    else if (s && /^[^\s@]+:[^\s@:]+$/.test(s) && !out.includes(s)) out.push(s);
    if (out.length >= MAX_MENTIONS) break;
  }
  return out.length ? out : null;
}

/**
 * Участники группы → справочник для резолва: { byLocal: Map(local → [userId…]), ids: Set }.
 * @param {Array<string>} members — все id (owner, admins, moderators, members, subscribers).
 */
export function memberIndex(members) {
  const ids = new Set((members || []).filter(Boolean).map(String));
  const byLocal = new Map();
  for (const id of ids) { const l = localOf(id).toLowerCase(); if (!byLocal.has(l)) byLocal.set(l, []); byLocal.get(l).push(id); }
  return { byLocal, ids };
}

/** Как писать упоминание участника: `@local`, а если локальная часть в группе не уникальна — `@user:domain`. */
export function mentionText(userId, index) {
  if (userId === ALL_REF) return '@все';   // «@все» по умолчанию
  const l = localOf(userId);
  const same = index && index.byLocal instanceof Map ? index.byLocal.get(l.toLowerCase()) : null;
  return '@' + (same && same.length > 1 ? userId : l);
}

/** Все токены упоминаний в тексте: [{token, start, end}] (start — позиция «@»). */
export function mentionTokens(text) {
  const out = []; const s = String(text || '');
  MENTION_RE.lastIndex = 0; let m;
  while ((m = MENTION_RE.exec(s))) { const start = m.index + m[1].length; out.push({ token: m[2], start, end: start + 1 + m[2].length }); }
  return out;
}

/** Токен → userId по справочнику участников (регистр локальной части не важен). null — не участник. */
export function resolveToken(token, index) {
  // 2.1.152: справочник бывает «битым» (десктоп хранил его в чате, и после сохранения на диск Map/Set
  // превращались в {} → каждая отрисовка группы падала на сообщении с «@» и лента обрывалась на нём).
  if (!index || !(index.byLocal instanceof Map) || !index.ids || typeof index.ids[Symbol.iterator] !== 'function') return null;
  const t = String(token || '');
  if (t.includes(':')) { for (const id of index.ids) if (id.toLowerCase() === t.toLowerCase()) return id; return null; }
  const same = index.byLocal.get(t.toLowerCase());
  return same && same.length === 1 ? same[0] : null;   // неоднозначно — только полным id
}

/** userId для поля `mn` из текста: уникальные, в порядке появления. */
export function resolveMentions(text, index) {
  const out = [];
  for (const { token } of mentionTokens(text)) {
    if (isAllToken(token)) { if (!out.includes(ALL_REF)) out.push(ALL_REF); continue; }   // «@все/@all» → упоминание всех
    const id = resolveToken(token, index); if (id && !out.includes(id)) out.push(id);
  }
  return mentionsRef(out);
}

/**
 * Что пользователь набирает после «@» перед курсором: { q, start, end } или null.
 * «@» должен стоять в начале текста или после пробела/пунктуации (не внутри e-mail).
 */
export function mentionQuery(text, caret) {
  const s = String(text || ''); const c = Math.max(0, Math.min(s.length, caret == null ? s.length : caret));
  const head = s.slice(0, c);
  const m = /(^|[^\p{L}\p{N}_@])@([\p{L}\p{N}_.\-]{0,64}(?::[\p{L}\p{N}.\-]{0,128})?)$/u.exec(head);
  if (!m) return null;
  const start = m.index + m[1].length;
  return { q: m[2], start, end: c };
}

/** Кандидаты для списка: участники, у кого локальная часть или имя начинается с q (потом — содержит). */
export function mentionCandidates(q, members, nameOf, { me = null, limit = 8, allLabel = null } = {}) {
  const needle = String(q || '').toLowerCase();
  const rows = [];
  // «@все» — всегда первым в списке в группах (allLabel — локализованная подпись «Все участники»).
  if (allLabel) {
    const show = !needle || [...ALL_TOKENS].some((t) => t.startsWith(needle));
    if (show) { const tk = needle && /^[a-z]/.test(needle) ? 'all' : 'все'; rows.push({ id: ALL_REF, local: tk, name: allLabel, token: '@' + tk, all: true, rank: -1 }); }
  }
  for (const id of new Set((members || []).filter(Boolean))) {
    if (id === me) continue;
    const local = localOf(id), name = nameOf ? String(nameOf(id) || '') : '';
    const hay = [local.toLowerCase(), name.toLowerCase(), String(id).toLowerCase()];
    let rank = -1;
    if (!needle) rank = 1;
    else if (hay.some((h) => h.startsWith(needle))) rank = 0;
    else if (hay.some((h) => h.includes(needle))) rank = 1;
    if (rank >= 0) rows.push({ id, local, name: name && name !== local ? name : '', rank });
  }
  rows.sort((a, b) => a.rank - b.rank || a.local.localeCompare(b.local) || a.id.localeCompare(b.id));
  return rows.slice(0, limit);
}

/** Вставить выбранное упоминание вместо набираемого «@q»: { text, caret }. */
export function insertMention(text, query, userId, index, token) {
  const s = String(text || ''); const ins = (token || mentionText(userId, index)) + ' ';
  const next = s.slice(0, query.start) + ins + s.slice(query.end);
  return { text: next, caret: query.start + ins.length };
}

/** Упомянут ли я в сообщении: по полю mn (надёжно) или по токену @моя_локальная/@мой_id в тексте. */
export function mentionsMe(msg, me) {
  if (!msg || !me) return false;
  if (Array.isArray(msg.mentions) && (msg.mentions.includes(me) || msg.mentions.includes(ALL_REF))) return true;   // «@все» — про каждого участника
  const my = localOf(me).toLowerCase(), myId = String(me).toLowerCase();
  return mentionTokens(msg.text).some(({ token }) => { const t = token.toLowerCase(); return t === my || t === myId || isAllToken(token); });
}

/**
 * Разметить текст на куски для отрисовки: [{ t: 'text', s }, { t: 'mention', s, userId }].
 * Подсвечиваются только токены, которые резолвятся в участника (или есть в msg.mentions).
 */
export function splitMentions(text, index, mentions = null) {
  const s = String(text || ''); const out = []; let pos = 0;
  const known = new Set(Array.isArray(mentions) ? mentions : []);
  for (const { token, start, end } of mentionTokens(s)) {
    let id = isAllToken(token) ? ALL_REF : resolveToken(token, index);   // «@все/@all» важнее участника с таким ником
    if (!id) { for (const m of known) { if (localOf(m).toLowerCase() === token.toLowerCase() || m.toLowerCase() === token.toLowerCase()) { id = m; break; } } }
    if (!id) continue;
    if (start > pos) out.push({ t: 'text', s: s.slice(pos, start) });
    out.push({ t: 'mention', s: s.slice(start, end), userId: id });
    pos = end;
  }
  if (pos < s.length) out.push({ t: 'text', s: s.slice(pos) });
  return out;
}
