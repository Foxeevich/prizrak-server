// room-rights.js — роли и права в группах/каналах: кто есть кто, что мне можно и ПОЧЕМУ нельзя.
// Чистые функции без зависимостей: одна логика для десктопа (window.PzRights) и мобилки (src/lib).
// Повторяет серверные правила packages/server/src/rooms.js (canPost, effectivePerms, canActOn,
// setRole, canSetTag) — клиент заранее знает ответ сервера и объясняет запрет, а не прячет кнопки молча.

export const PERM_KEYS = ['sendMessages', 'sendMedia', 'addMembers', 'pinMessages', 'changeInfo', 'changeOwnTag'];
export const DEFAULT_PERMS = { sendMessages: true, sendMedia: true, addMembers: true, pinMessages: true, changeInfo: true, changeOwnTag: false };
export const TAG_MAX = 24;
const RANK = { owner: 3, admin: 2, moderator: 1, member: 0, subscriber: 0, none: -1, banned: -1 };

const low = (u) => String(u || '').trim().toLowerCase();
function has(list, u) { if (!u || !Array.isArray(list)) return false; return list.includes(u); }
function hasLoose(list, u) { if (!u || !Array.isArray(list)) return false; const l = low(u); return list.some((x) => low(x) === l); }

export function cleanTag(v) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/[​-‏‪-‮⁦-⁩]/g, '').replace(/\s+/g, ' ').trim().slice(0, TAG_MAX);
}

/** Роль пользователя: owner | admin | moderator | member | subscriber | banned | none. */
export function roleOf(room, u) {
  if (!room || !u) return 'none';
  if ((room.owner || room.creator) === u) return 'owner';
  if (has(room.admins, u)) return 'admin';
  if (has(room.banned, u)) return 'banned';
  if (has(room.moderators, u)) return 'moderator';
  if (has(room.members, u)) return 'member';
  if (has(room.subscribers, u)) return 'subscriber';
  return 'none';
}
export function rankOf(room, u) { return RANK[roleOf(room, u)] ?? -1; }
export function isManager(room, u) { const r = roleOf(room, u); return r === 'owner' || r === 'admin'; }
export function isModerator(room, u) { const r = roleOf(room, u); return r === 'owner' || r === 'admin' || r === 'moderator'; }
// 2.1.226 (Fox): назначенные редакторы — могут править ЛЮБОЕ сообщение (под «систему заявок»). Повторяет сервер (rooms.canEditAny).
export function isEditor(room, u) { return !!u && Array.isArray(room && room.editors) && room.editors.includes(u); }
export function canEditAny(room, u) { return isManager(room, u) || isEditor(room, u); }
export function tagOf(room, u) { const t = room && room.tags && u ? room.tags[u] : ''; return typeof t === 'string' ? t : ''; }

/** Базовые права группы (для рядовых) и личное исключение участника. */
export function basePerms(room) { return { ...DEFAULT_PERMS, ...((room && room.perms) || {}) }; }
export function exceptionOf(room, u) { const e = room && room.permExceptions && u ? room.permExceptions[u] : null; return e && typeof e === 'object' ? e : null; }
/** Эффективные права: владелец/админ — всё; иначе базовые + исключение. */
export function effectivePerms(room, u) {
  const out = {};
  if (isManager(room, u)) { for (const k of PERM_KEYS) out[k] = true; return out; }
  const base = basePerms(room); const ex = exceptionOf(room, u) || {};
  for (const k of PERM_KEYS) out[k] = k in ex ? !!ex[k] : !!base[k];
  return out;
}
/** Откуда взялось значение права: 'role' (админ/владелец), 'personal' (исключение) или 'group'. */
export function permSource(room, u, key) {
  if (isManager(room, u)) return 'role';
  const ex = exceptionOf(room, u); return ex && key in ex ? 'personal' : 'group';
}

/**
 * Можно ли мне писать в комнату и почему нет.
 * → { canPost, code, detail } ; code ∈ null | 'loading' | 'channel' | 'banned' | 'not-member' | 'readonly' | 'no-send' | 'id-mismatch'
 *   detail: для 'no-send' — 'personal' | 'group' (кто запретил: личное исключение или общие права группы).
 * room может отсутствовать (ещё не загружено): группа — пишем (сервер всё равно проверит), канал — нет.
 */
export function composerState(room, me, convType) {
  const type = (room && room.type) || convType || 'group';
  if (!room) return type === 'channel' ? { canPost: false, code: 'loading', detail: null } : { canPost: true, code: null, detail: null };
  const role = roleOf(room, me);
  if (type === 'channel') {
    if (role === 'owner' || role === 'admin') return { canPost: true, code: null, detail: null };
    return { canPost: false, code: 'channel', detail: null };
  }
  if (role === 'banned') return { canPost: false, code: 'banned', detail: null };
  if (room.readOnly) {
    if (role === 'owner' || role === 'admin') return { canPost: true, code: null, detail: 'readonly-admin' };
    return { canPost: false, code: 'readonly', detail: null };
  }
  if (role === 'owner' || role === 'admin') return { canPost: true, code: null, detail: null };
  // 2.1.171 (Fox 02.10: приглашённый — даже админ — видел «Вы не участник», «0 участников»): неполный вид комнаты
  // (нет списка участников или он пуст — так не бывает у живой группы) ≠ «не участник». Это «загрузка»: клиент
  // перезапрашивает комнату, а не предлагает «вступить заново».
  if (!Array.isArray(room.members) || !room.members.length) return { canPost: false, code: 'loading', detail: 'room-incomplete' };
  if (!has(room.members, me)) {
    // В списке есть «почти я» (регистр/пробелы) — это рассинхрон идентификатора, а не исключение из группы.
    if (hasLoose([room.owner, ...(room.admins || []), ...(room.members || [])], me)) return { canPost: false, code: 'id-mismatch', detail: null };
    return { canPost: false, code: 'not-member', detail: null };
  }
  if (!effectivePerms(room, me).sendMessages) return { canPost: false, code: 'no-send', detail: permSource(room, me, 'sendMessages') };
  return { canPost: true, code: null, detail: null };
}

/** Что я могу в этой комнате (для кнопок меню, скрепки, «пригласить», «изменить»). */
export function myRights(room, me, convType) {
  const type = (room && room.type) || convType || 'group';
  const role = roleOf(room, me); const perms = effectivePerms(room, me);
  const member = type === 'group' ? has(room && room.members, me) || role === 'owner' || role === 'admin' : role !== 'none' && role !== 'banned';
  const cs = composerState(room, me, type);
  return {
    role, type, perms, composer: cs,
    canPost: cs.canPost,
    canMedia: cs.canPost && (type === 'channel' || perms.sendMedia),
    canInvite: isManager(room, me) || (type === 'group' && member && perms.addMembers),
    canChangeInfo: isManager(room, me) || (type === 'group' && member && perms.changeInfo),
    canChangeOwnTag: isManager(room, me) || (type === 'group' && member && perms.changeOwnTag),
    canManage: isManager(room, me), canModerate: isModerator(room, me), isOwner: role === 'owner',
  };
}

/** Может ли actor исключить/забанить target (как rooms.canActOn: строго выше по рангу). */
export function canActOn(room, actor, target) {
  if (!room || !actor || !target || actor === target || roleOf(room, target) === 'owner') return false;
  return isModerator(room, actor) && rankOf(room, actor) > rankOf(room, target);
}
/** Может ли actor менять роль target (владелец — любому, админ — только не-админам). */
export function canSetRole(room, actor, target) {
  if (!room || !actor || !target || actor === target) return false;
  const tr = roleOf(room, target); if (tr === 'owner' || tr === 'banned' || tr === 'none') return false;
  const ar = roleOf(room, actor);
  if (ar === 'owner') return true;
  return ar === 'admin' && tr !== 'admin';
}
/** Может ли actor задать тег target (себе — при праве changeOwnTag; другим — владелец/админ старше рангом). */
export function canSetTag(room, actor, target) {
  if (!room || !actor || !target) return false;
  const tr = roleOf(room, target); if (tr === 'banned' || tr === 'none') return false;
  if (actor === target) return myRights(room, actor).canChangeOwnTag;
  const ar = roleOf(room, actor);
  return (ar === 'owner') || (ar === 'admin' && rankOf(room, actor) > rankOf(room, target));
}
/** 2.1.64: может ли actor передать владение target — только владелец, любому участнику/подписчику (не забаненному, не себе).
 *  После передачи actor становится обычным: в группе — рядовым участником, в канале — подписчиком. */
export function canTransfer(room, actor, target) {
  if (!room || !actor || !target || actor === target) return false;
  if (roleOf(room, actor) !== 'owner') return false;
  const tr = roleOf(room, target); return tr !== 'banned' && tr !== 'none';
}
/** Кем станет владелец после передачи: 'member' (группа) или 'subscriber' (канал). */
// 2.1.68: закреплять — в канале владелец/админы, в группе — по праву «Закреплять сообщения» (владелец/админ — всегда).
export function canPin(room, u) {
  if (!room || !u || roleOf(room, u) === 'banned' || roleOf(room, u) === 'none') return false;
  if (room.type === 'channel') return isManager(room, u);
  return !!effectivePerms(room, u).pinMessages;
}
// 2.1.292: «не удалять автоматически» (сервер хранит room.keep = [{msgId,by,at}])
export function isKept(room, msgId) { return !!(msgId && room && Array.isArray(room.keep) && room.keep.some((x) => x && x.msgId === msgId)); }
export function canKeep(room, u) { return isManager(room, u); }
export function roleAfterTransfer(room) { return room && room.type === 'channel' ? 'subscriber' : 'member'; }
/** Можно ли настраивать ЛИЧНЫЕ права target (только группа; владельцу/админам исключения не нужны). */
export function canEditMemberPerms(room, actor, target) {
  if (!room || room.type !== 'group' || !actor || !target || actor === target) return false;
  const tr = roleOf(room, target); if (tr !== 'member' && tr !== 'moderator') return false;
  return isManager(room, actor);
}
/** Разница «хочу такие права» с базовыми правами группы → исключение (только отличающиеся ключи) или null. */
export function exceptionFromPerms(room, wanted) {
  const base = basePerms(room); const e = {};
  for (const k of PERM_KEYS) if (wanted && k in wanted && !!wanted[k] !== !!base[k]) e[k] = !!wanted[k];
  return Object.keys(e).length ? e : null;
}
/** Сколько ограничений (запретов сверх общих прав) у участника — для значка «⚠ ограничен» в списке. */
export function restrictionsOf(room, u) {
  if (!room || room.type !== 'group' || isManager(room, u)) return [];
  const ex = exceptionOf(room, u) || {}; return PERM_KEYS.filter((k) => k in ex && !ex[k]);
}

// ── 2.1.80: подпапки (разделы) в группах и каналах — те же правила, что на сервере (packages/server/src/sections.js) ──
export const SEC_DEPTH = 3;
export const SEC_ROLES = ['member', 'moderator', 'admin', 'owner'];
const SEC_RANK = { member: 0, moderator: 1, admin: 2, owner: 3 };
export function secList(room) { return Array.isArray(room && room.sections) ? room.sections : []; }
export function secById(room, id) { return id ? (secList(room).find((s) => s && s.id === id) || null) : null; }
export function secChain(room, id) {
  const out = []; let cur = secById(room, id); const seen = new Set();
  while (cur && !seen.has(cur.id) && out.length <= SEC_DEPTH + 1) { out.push(cur); seen.add(cur.id); cur = cur.parentId ? secById(room, cur.parentId) : null; }
  return out;
}
export function secDepth(room, id) { return secChain(room, id).length; }
export function secChildren(room, parentId) { return secList(room).filter((s) => (s.parentId || null) === (parentId || null)).sort((a, b) => (a.order || 0) - (b.order || 0)); }
export function secSubtree(room, id) {
  const out = new Set(id ? [id] : []); let grew = true;
  while (grew) { grew = false; for (const s of secList(room)) if (s.parentId && out.has(s.parentId) && !out.has(s.id)) { out.add(s.id); grew = true; } }
  return [...out];
}
export function sectionsSupported(room) { return !!room && (room.type === 'channel' || (room.type === 'group' && !!room.gk)); }
export function sectionsOn(room) { return sectionsSupported(room) && !!room.sectionsOn; }
const ruleOpen = (rule) => !rule || (rule.minRole || 'member') === 'member';
export function secOpen(room, id) { const ch = secChain(room, id); return ch.length > 0 && ch.every((s) => ruleOpen(s.rule)); }
/** Может ли u читать раздел (корень — любой участник). Владелец видит всё. */
export function canReadSec(room, id, u) {
  if (!room || !u) return false;
  const part = room.owner === u || (room.admins || []).includes(u) || (room.members || []).includes(u) || (room.subscribers || []).includes(u);
  if (!part || (room.banned || []).includes(u)) return false;
  if (!id) return true;
  const ch = secChain(room, id); if (!ch.length) return false;
  return ch.every((s) => {
    const r = s.rule || {}; if (ruleOpen(r)) return true;
    if (room.owner === u) return true;
    if (Math.max(0, rankOf(room, u)) >= (SEC_RANK[r.minRole] ?? 0)) return true;
    return Array.isArray(r.allow) && r.allow.includes(u);
  });
}
/** Виден ли раздел в полоске: родитель читается (закрытый, но видимый — с замком). */
export function secVisible(room, id, u) { const s = secById(room, id); if (!s) return false; return !s.parentId || canReadSec(room, s.parentId, u); }
/** Управлять разделами — владелец/админ. */
export function canManageSections(room, u) { return sectionsOn(room) && isManager(room, u); }
// 2.1.84: владельцы подпапки (= сервер packages/server/src/sections.js). Есть владельцы у подпапки или её родителя —
// писать в неё могут только они и владелец группы; владелец подпапки пишет туда, даже если в самой группе/канале нельзя.
// 2.1.85 (Fox 04.10): владельцы УПРАВЛЯЮТ подпапкой; кто ПИШЕТ — отдельно: write 'owners' (только владельцы) | 'all'.
// Сервер отдаёт own (все владельцы) + write; owners — только когда «пишут только владельцы» (так понимают и клиенты 2.1.84).
/** Владельцы одной подпапки (без родителей). */
export function secOwnList(s) { return !s ? [] : Array.isArray(s.own) ? s.own : Array.isArray(s.owners) ? s.owners : []; }
/** «Писать могут только владельцы» у этой подпапки (без родителей). */
export function secWriteOwners(s) { return !!s && (s.write ? s.write === 'owners' : secOwnList(s).length > 0); }
export function secOwnersOf(room, id) { const out = new Set(); for (const s of secChain(room, id)) for (const u of secOwnList(s)) out.add(u); return [...out]; }
export function isSecOwner(room, id, u) { return !!u && !!id && secOwnersOf(room, id).includes(u); }
/** null — обычные права группы; true/false — «пишут только владельцы» у подпапки или её родителя. */
export function secPostAllowed(room, id, u) { if (!secChain(room, id).some(secWriteOwners)) return null; return !!room && (room.owner === u || secOwnersOf(room, id).includes(u)); }
/** Комментарии к постам подпапки включены. */
export function secCommentsOn(room, id) { const s = secById(room, id); return !!(s && s.comments); }
/** Переименовать / комментарии подпапки: владелец и админы группы или владелец подпапки. */
export function canEditSec(room, id, u) { return sectionsOn(room) && (isManager(room, u) || isSecOwner(room, id, u)); }
/** Писать в раздел: раздел читается; есть владельцы — только они (и владелец группы), нет — как в самой группе/канале. */
export function canPostSec(room, id, u, convType) {
  if (!canReadSec(room, id, u)) return false;
  const own = secPostAllowed(room, id, u);
  if (own === false) return false;
  if (room && isSecOwner(room, id, u) && !(room.banned || []).includes(u)) return true; // владелец подпапки пишет в свою и в «только чтение»
  const c = composerState(room, u, convType); return !!(c && c.canPost);
}
/** Подпись правила для интерфейса (ключ i18n-строки + список людей). */
export function secRuleLabel(rule) {
  const r = rule || {}; const n = Array.isArray(r.allow) ? r.allow.length : 0;
  if (ruleOpen(r)) return 'Все участники';
  const base = r.minRole === 'moderator' ? 'Модераторы и выше' : r.minRole === 'admin' ? 'Админы и владелец' : 'Только владелец';
  return n ? base + ' + ' + n : base;
}
