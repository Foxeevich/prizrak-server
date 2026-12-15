// rooms.js — модель комнат: ГРУППЫ и КАНАЛЫ (как в Telegram).
//
//   group   — все участники (members) читают и пишут.
//   channel — админы (admins) вещают, подписчики (subscribers) только читают.
//
// Сервер знает состав комнаты (метаданные маршрутизации), но НЕ содержимое:
// сообщения доставляются как E2E-конверты каждому получателю (fan-out).
import { randomBytes } from 'node:crypto';
import { sectionsView, sectionsSupported, lockSupported } from './sections.js'; // 2.1.80: подпапки + замок группы

// Набор реакций по умолчанию (как быстрый набор Telegram).
export const DEFAULT_REACTIONS = ['👍', '❤️', '🔥', '🎉', '😁', '😢', '👏', '🙏'];

export function newRoomId(domain) {
  return `!${randomBytes(8).toString('hex')}:${domain}`;
}

// Права РЯДОВОГО участника группы (владелец/админы — всегда всё). Как «Возможности
// участников» в Telegram.
export const MEMBER_PERM_KEYS = ['sendMessages', 'sendMedia', 'addMembers', 'pinMessages', 'changeInfo', 'changeOwnTag'];
export function defaultPerms() {
  return { sendMessages: true, sendMedia: true, addMembers: true, pinMessages: true, changeInfo: true, changeOwnTag: false };
}
// Допустимые значения медленного режима (сек), как в Telegram.
export const SLOWMODE_ALLOWED = [0, 5, 10, 30, 60, 300, 900, 3600];
// 2.1.57 (Fox 22.09): вложения группы принудительно уезжают на Prizrak-Drive через N дней после загрузки.
// 7 — потолок и значение по умолчанию («принудиловка»), админ группы может выбрать срок короче: 1..7.
export const MEDIA_DRIVE_DAYS = [1, 2, 3, 4, 5, 6, 7];
export const MEDIA_DRIVE_DEFAULT = 7;
export function mediaDriveDaysOf(v) { const n = Math.floor(Number(v)); return MEDIA_DRIVE_DAYS.includes(n) ? n : MEDIA_DRIVE_DEFAULT; }

export function makeRoom({ type, name, creator, domain, gk = false }) {
  if (type !== 'group' && type !== 'channel') throw new Error('type должен быть group или channel');
  return {
    id: newRoomId(domain),
    type,
    name: name || (type === 'channel' ? 'Канал' : 'Группа'),
    description: '',
    avatar: null,                                       // { mime, data(base64) }
    creator,
    owner: creator,                                     // владелец (полные права)
    admins: [creator],                                  // всё, кроме передачи прав
    moderators: [],                                     // следят за порядком (удаление)
    editors: [],                                        // 2.1.226 (Fox): могут править ЛЮБОЕ сообщение (под «систему заявок»)
    members: type === 'group' ? [creator] : [creator], // в канале creator — админ-вещатель
    subscribers: [],                                    // только для каналов
    banned: [],                                         // забаненные (не могут вернуться)
    readOnly: false,                                    // «только чтение» для группы
    privacy: 'private',                                 // 'public' | 'private' (по умолчанию частная)
    slowModeSec: 0,                                     // медленный режим (0 = выкл)
    mediaDriveDays: MEDIA_DRIVE_DEFAULT,                // вложения → Prizrak-Drive через N дней (1..7)
    historyVisible: true,                               // видна ли история новым участникам
    perms: defaultPerms(),                              // права рядового участника группы
    permExceptions: {},                                 // userId → частичный оверрайд прав
    tags: {},                                           // 2.1.63: userId → «свой тег» (подпись у имени, ≤24 симв.)
    keyEpoch: (type === 'channel' || (type === 'group' && gk)) ? 1 : 0, // текущая эпоха ключа канала / группы на общем ключе
    gk: type === 'group' && !!gk,                       // 2.1.76 (00G): группа на ОБЩЕМ ключе — одно сообщение = один шифртекст (журнал комнаты)
    keyStale: false,                                    // 00G: состав уменьшился — перед следующей отправкой нужна новая эпоха
    reactionsEnabled: true,                             // разрешены ли реакции на посты
    gifsEnabled: true,                                  // 2.1.267: разрешена ли отправка/показ GIF (владелец группы/канала)
    paidReactionsEnabled: false,                        // платные реакции (донат 👻 автору)
    reactionEmojis: [...DEFAULT_REACTIONS],             // набор доступных реакций
    maxReactions: 11,                                   // макс. РАЗНЫХ реакций на публикацию (1..11)
    createdAt: Date.now(),
  };
}

/** Эффективные права участника: owner/админ — всё true; иначе базовые perms + исключение. */
export function effectivePerms(room, userId) {
  if (canManage(room, userId)) { const all = {}; for (const k of MEMBER_PERM_KEYS) all[k] = true; return all; }
  const base = { ...defaultPerms(), ...(room.perms || {}) };
  const ex = (room.permExceptions || {})[userId] || {};
  const out = {}; for (const k of MEMBER_PERM_KEYS) out[k] = k in ex ? !!ex[k] : !!base[k];
  return out;
}
/** Может ли участник конкретное действие (ключ из MEMBER_PERM_KEYS). */
export function memberCan(room, userId, key) { return !!effectivePerms(room, userId)[key]; }

/** Обновить настройки группы (владелец/админ): тип, медленный режим, историю, права, исключения. */
export function setRoomSettings(room, actor, patch = {}) {
  if (!canManage(room, actor)) throw new Error('Менять настройки может владелец или админ');
  const p = patch || {};
  if (p.privacy != null) { const v = String(p.privacy); if (v === 'public' || v === 'private') room.privacy = v; }
  if (p.slowModeSec != null) { const v = Math.floor(Number(p.slowModeSec)) || 0; room.slowModeSec = SLOWMODE_ALLOWED.includes(v) ? v : 0; }
  if (p.historyVisible != null) room.historyVisible = !!p.historyVisible;
  if (p.gifsEnabled != null) room.gifsEnabled = !!p.gifsEnabled; // 2.1.267: GIF в группе/канале (владелец/админ)
  if (p.mediaDriveDays != null) room.mediaDriveDays = mediaDriveDaysOf(p.mediaDriveDays);
  // Скрыть список участников от обычных участников (только в интерфейсе: технически адресаты
  // известны каждому отправителю — E2E-конверты идут на устройства всех участников).
  if (p.membersHidden != null) room.membersHidden = !!p.membersHidden;
  // 2.1.80 (Fox 02.10): «Включить подпапки» — группа на общем ключе или канал. Выключение разделы НЕ удаляет (прячет);
  // удалить — отдельной операцией sec-delete-all.
  if (p.sectionsOn != null) {
    if (p.sectionsOn && !sectionsSupported(room)) throw new Error('Подпапки работают в группах на общем ключе и в каналах — сначала переведите группу на общий ключ');
    room.sectionsOn = !!p.sectionsOn;
  }
  // 2.1.80 (Fox 02.10): «Закрыть группу паролем» — только частная группа.
  if (p.pwLock != null) {
    if (p.pwLock && !lockSupported(room)) throw new Error('Закрыть паролем можно только частную группу');
    room.pwLock = !!p.pwLock;
  }
  // 2.1.83 (Fox 03.10): «Комментарии к постам» — канал или группа на общем ключе (посты лежат в журнале комнаты).
  if (p.comments != null) {
    if (p.comments && !(room.type === 'channel' || room.gk)) throw new Error('Комментарии работают в каналах и группах на общем ключе — сначала переведите группу на общий ключ');
    room.comments = !!p.comments;
  }
  // 2.1.226 (Fox): назначенные редакторы — участники, которым можно править любое сообщение (система заявок).
  if (Array.isArray(p.editors)) {
    const parts = new Set([room.owner, ...(room.admins || []), ...(room.moderators || []), ...(room.members || []), ...(room.subscribers || [])].filter(Boolean));
    const out = []; for (const u of p.editors) { const id = String(u || ''); if (id && parts.has(id) && !out.includes(id)) out.push(id); }
    room.editors = out;
  }
  if (p.perms && typeof p.perms === 'object') { room.perms = { ...defaultPerms(), ...(room.perms || {}) }; for (const k of MEMBER_PERM_KEYS) if (k in p.perms) room.perms[k] = !!p.perms[k]; }
  if (p.permExceptions && typeof p.permExceptions === 'object') {
    const out = {}; for (const [u, ov] of Object.entries(p.permExceptions)) { if (!u || typeof ov !== 'object' || !ov) continue; const e = {}; for (const k of MEMBER_PERM_KEYS) if (k in ov) e[k] = !!ov[k]; if (Object.keys(e).length) out[u] = e; }
    room.permExceptions = out;
  }
  // 2.1.63: точечная правка исключений ОДНОГО участника (экран «Права участника»): { userId, perms|null }.
  // Не затирает чужие исключения, если два админа правят одновременно. Владельцу/админам исключения не нужны.
  if (p.permException && typeof p.permException === 'object' && p.permException.userId) {
    const u = String(p.permException.userId); const ov = p.permException.perms;
    if (canManage(room, u)) throw new Error('У владельца и админов все права — исключения к ним не применяются');
    const all = { ...(room.permExceptions || {}) };
    const e = {}; if (ov && typeof ov === 'object') for (const k of MEMBER_PERM_KEYS) if (k in ov) e[k] = !!ov[k];
    if (Object.keys(e).length) all[u] = e; else delete all[u];
    room.permExceptions = all;
  }
  return room;
}

// ── Свой тег (подпись у имени участника, как «custom title» в Telegram) ─────────
export const TAG_MAX = 24;
export function cleanTag(v) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '').replace(/\s+/g, ' ').trim().slice(0, TAG_MAX);
}
/** Может ли actor задать тег участнику target. Себе — владелец/админ или при праве changeOwnTag;
 *  другому — владелец/админ, причём строго старше по рангу (админ не правит тег другого админа). */
export function canSetTag(room, actor, target) {
  if (!actor || !target) return false;
  if (!isParticipant(room, target) && room.owner !== target) return false;
  if (actor === target) return canManage(room, actor) || (room.type === 'group' && room.members.includes(actor) && memberCan(room, actor, 'changeOwnTag'));
  return canManage(room, actor) && (room.owner === actor || rank(room, actor) > rank(room, target));
}
export function setMemberTag(room, actor, target, tag) {
  if (!canSetTag(room, actor, target)) {
    if (actor === target) throw new Error('В этой группе нельзя менять свой тег: право «Смена своего тега» выключено');
    throw new Error('Недостаточно прав, чтобы менять тег этого участника');
  }
  const v = cleanTag(tag);
  const all = { ...(room.tags || {}) };
  if (v) all[target] = v; else delete all[target];
  room.tags = all;
  return room;
}

/** Настройки реакций комнаты/канала (владелец или админ). */
export function setRoomReactions(room, actor, { reactionsEnabled, paidReactionsEnabled, reactionEmojis, maxReactions } = {}) {
  if (!canManage(room, actor)) throw new Error('Менять настройки реакций может владелец или админ');
  if (reactionsEnabled != null) room.reactionsEnabled = !!reactionsEnabled;
  if (paidReactionsEnabled != null) room.paidReactionsEnabled = !!paidReactionsEnabled;
  if (Array.isArray(reactionEmojis)) room.reactionEmojis = reactionEmojis.filter((e) => typeof e === 'string' && e).slice(0, 64);
  if (!room.reactionEmojis || !room.reactionEmojis.length) room.reactionEmojis = [...DEFAULT_REACTIONS];
  if (maxReactions != null) room.maxReactions = Math.max(1, Math.min(11, Math.floor(Number(maxReactions)) || 11));
  return room;
}

/** Может ли пользователь публиковать в комнату. */
export function canPost(room, userId) {
  if (room.type === 'group') {
    if (room.readOnly) return room.owner === userId || (room.admins || []).includes(userId); // read-only: только владелец/админы
    if (!room.members.includes(userId)) return false;
    return memberCan(room, userId, 'sendMessages'); // рядовой пишет, только если разрешено
  }
  return room.owner === userId || room.admins.includes(userId); // канал: вещают владелец/админы
}

// ── Роли ────────────────────────────────────────────────────────────────────
export function isOwner(room, u) { return room.owner === u; }
/** Управление комнатой: настройки, роли, приглашения (владелец и админы). */
export function canManage(room, u) { return room.owner === u || room.admins.includes(u); }
/** Модерация: удаление чужих сообщений (владелец, админы, модераторы). */
/** 2.1.83: включены ли комментарии к постам в этой комнате. */
export function commentsOn(room) { return !!(room && room.comments && (room.type === 'channel' || room.gk)); }
export function canModerate(room, u) { return room.owner === u || room.admins.includes(u) || (room.moderators || []).includes(u); }
// 2.1.226 (Fox): кто может править ЛЮБОЕ сообщение — владелец/админ или назначенный «редактор» (список editors).
export function canEditAny(room, u) { return canManage(room, u) || (Array.isArray(room.editors) && room.editors.includes(u)); }

/** Назначить роль. role ∈ admin|moderator|member. Владельца трогать нельзя. */
export function setRole(room, actor, target, role) {
  if (!canManage(room, actor)) throw new Error('Недостаточно прав для управления ролями');
  if (target === room.owner) throw new Error('Нельзя менять роль владельца');
  if (actor === target) throw new Error('Свою роль менять нельзя');
  // 2.1.63: админ не снимает и не понижает другого админа — это может только владелец.
  if (room.owner !== actor && (room.admins || []).includes(target)) throw new Error('Роль другого админа может менять только владелец');
  if (!isParticipant(room, target)) throw new Error('Пользователь не состоит в комнате');
  room.admins = (room.admins || []).filter((u) => u !== target);
  room.moderators = (room.moderators || []).filter((u) => u !== target);
  if (role === 'admin') room.admins.push(target);
  else if (role === 'moderator') room.moderators.push(target);
  else if (role !== 'member') throw new Error('Неизвестная роль');
  return room;
}

/**
 * Передать владельца (только текущий владелец) — 2.1.64 (Fox 24.09).
 * Новый владелец — любой участник/подписчик (не забаненный): становится владельцем со всеми правами.
 * Старый владелец СТАНОВИТСЯ ОБЫЧНЫМ: в группе — рядовой участник (права группы для рядовых),
 * в канале — подписчик (только читает). Никаких админских прав за ним не остаётся (раньше оставался админом).
 */
export function transferOwner(room, actor, newOwner) {
  if (room.owner !== actor) throw new Error('Передать права может только владелец');
  if (!newOwner || typeof newOwner !== 'string') throw new Error('Не указан новый владелец');
  if (newOwner === actor) throw new Error('Вы уже владелец');
  if ((room.banned || []).includes(newOwner)) throw new Error('Пользователь забанен — сначала разбаньте его');
  if (!isParticipant(room, newOwner)) throw new Error('Новый владелец должен состоять в ' + (room.type === 'channel' ? 'канале' : 'группе'));
  const old = room.owner;
  const drop = (list, u) => (list || []).filter((x) => x !== u);
  // Новый владелец: из всех ролей/списков — в владельцы (+ в members, как создатель: адресат и в канале).
  room.owner = newOwner;
  room.admins = drop(room.admins, newOwner);
  room.moderators = drop(room.moderators, newOwner);
  room.subscribers = drop(room.subscribers, newOwner);
  if (!room.members.includes(newOwner)) room.members.push(newOwner);
  if (room.permExceptions && room.permExceptions[newOwner]) { const e = { ...room.permExceptions }; delete e[newOwner]; room.permExceptions = e; }
  // Старый владелец: без ролей. Группа — рядовой участник; канал — подписчик.
  room.admins = drop(room.admins, old);
  room.moderators = drop(room.moderators, old);
  if (room.type === 'group') { if (!room.members.includes(old)) room.members.push(old); }
  else { room.members = drop(room.members, old); if (!room.subscribers.includes(old)) room.subscribers.push(old); }
  // Тег («свой тег») — только подпись, прав не даёт: оставляем как есть, новый владелец может сменить.
  room.transferredAt = Date.now(); room.prevOwner = old;
  return room;
}

// ── Кик / бан ────────────────────────────────────────────────────────────────
export function rank(room, u) { if (room.owner === u) return 3; if ((room.admins || []).includes(u)) return 2; if ((room.moderators || []).includes(u)) return 1; return 0; }
/** Может ли actor кикнуть/забанить target: нужна модерация и СТРОГО выше ранг. */
export function canActOn(room, actor, target) {
  if (target === room.owner || actor === target) return false;
  return canModerate(room, actor) && rank(room, actor) > rank(room, target);
}
export function kick(room, actor, target) {
  if (!canActOn(room, actor, target)) throw new Error('Недостаточно прав, чтобы удалить этого участника');
  removeParticipant(room, target);
  return room;
}
export function ban(room, actor, target) {
  if (!canActOn(room, actor, target)) throw new Error('Недостаточно прав, чтобы забанить этого участника');
  removeParticipant(room, target);
  room.banned = room.banned || [];
  if (!room.banned.includes(target)) room.banned.push(target);
  return room;
}
export function unban(room, actor, target) {
  if (!canManage(room, actor)) throw new Error('Разбанить может владелец или админ');
  room.banned = (room.banned || []).filter((u) => u !== target);
  return room;
}
export function setReadOnly(room, actor, value) {
  if (!canManage(room, actor)) throw new Error('Менять режим может владелец или админ');
  room.readOnly = !!value;
  return room;
}
export function isBanned(room, u) { return (room.banned || []).includes(u); }

/** Кто состоит в комнате вообще (для проверки прав на чтение/членство). */
export function isParticipant(room, userId) {
  return room.members.includes(userId) || room.subscribers.includes(userId) || room.admins.includes(userId);
}

/** Список получателей сообщения от sender (себе конверт не шлём). */
export function recipientsOf(room, senderId) {
  const set = new Set([...room.members, ...room.subscribers, ...room.admins]);
  set.delete(senderId);
  return [...set];
}

/** Добавить участника (в группу — в members, в канал — в subscribers). */
// 00G этап 0: старая (попарная) группа — не больше OLD_GROUP_MAX участников: каждое сообщение шифруется под каждого, на
// тысячах участников телефон и сервер не вытягивают. Группы на общем ключе (gk) — без этого потолка.
export function oldGroupMax() { return Number(process.env.PRIZRAK_OLD_GROUP_MAX) || 1000; } // читается при каждом вызове (тесты задают env после импорта)
export function roomFull(room, userId) { return room.type === 'group' && !room.gk && !room.members.includes(userId) && room.members.length >= oldGroupMax(); }
export function addParticipant(room, userId) {
  if (room.type === 'group') {
    if (!room.members.includes(userId)) room.members.push(userId);
  } else {
    if (!room.subscribers.includes(userId) && !room.admins.includes(userId)) room.subscribers.push(userId);
  }
  return room;
}

export function removeParticipant(room, userId) {
  if (room.gkJoin) delete room.gkJoin[userId];
  if (room.gk && isParticipant(room, userId)) room.keyStale = true; // 00G: ушедший не должен читать новое → новая эпоха перед следующей отправкой
  room.members = room.members.filter((u) => u !== userId);
  room.subscribers = room.subscribers.filter((u) => u !== userId);
  room.admins = room.admins.filter((u) => u !== userId);
  room.moderators = (room.moderators || []).filter((u) => u !== userId);
  room.editors = (room.editors || []).filter((u) => u !== userId);
  if (room.tags && room.tags[userId]) { const t = { ...room.tags }; delete t[userId]; room.tags = t; } // тег уходит вместе с участником
  // permExceptions НЕ чистим: иначе ограниченный участник обнулял бы запреты выходом и повторным входом.
  return room;
}

// ── 2.1.68: закреплённые сообщения (группы и каналы). Сервер хранит только msgId, автора и кто закрепил —
// текст E2E, его показывает приложение из своей копии переписки.
export const PIN_MAX = 50;
export function canPin(room, u) {
  if (!room || !u || isBanned(room, u)) return false;
  if (room.type === 'channel') return canManage(room, u);
  return (isParticipant(room, u) || room.owner === u) && memberCan(room, u, 'pinMessages');
}
export function pinMessage(room, actor, msgId, { unpin = false, from = null } = {}) {
  if (!canPin(room, actor)) throw new Error(room.type === 'channel' ? 'Закреплять в канале могут владелец и админы' : 'Вам запрещено закреплять сообщения в этой группе');
  if (typeof msgId !== 'string' || !msgId || msgId.length > 128) throw new Error('Неверное сообщение');
  const list = (Array.isArray(room.pinned) ? room.pinned : []).filter((x) => x && x.msgId !== msgId);
  if (!unpin) { list.push({ msgId, by: actor, at: Date.now(), ...(typeof from === 'string' && from.length < 200 ? { from } : {}) }); while (list.length > PIN_MAX) list.shift(); }
  room.pinned = list;
  return room;
}
// ── 2.1.100 (Fox): пометка «не удалять автоматически» (владелец/админы) — такие сообщения автоудаление по сроку комнаты не трогает.
export const KEEP_MAX = 500;
export function keepSet(room) { return new Set((Array.isArray(room && room.keep) ? room.keep : []).map((x) => x && x.msgId).filter(Boolean)); }
export function keepMessage(room, actor, msgId, { off = false } = {}) {
  if (!canManage(room, actor)) throw new Error('Помечать «не удалять» могут владелец и админы');
  if (typeof msgId !== 'string' || !msgId || msgId.length > 128) throw new Error('Неверное сообщение');
  const list = (Array.isArray(room.keep) ? room.keep : []).filter((x) => x && x.msgId !== msgId);
  if (!off) { list.push({ msgId, by: actor, at: Date.now() }); while (list.length > KEEP_MAX) list.shift(); }
  room.keep = list;
  return room;
}
// 2.1.100: закреп удалённого сообщения снимается сам (удалили «у всех», стёрлось по сроку) — плашка перенумеровывается.
export function unpinGone(room, msgIds) {
  const gone = new Set((msgIds || []).filter(Boolean)); if (!gone.size) return false;
  let ch = false;
  if (Array.isArray(room.pinned) && room.pinned.some((x) => x && gone.has(x.msgId))) { room.pinned = room.pinned.filter((x) => x && !gone.has(x.msgId)); ch = true; }
  if (Array.isArray(room.keep) && room.keep.some((x) => x && gone.has(x.msgId))) { room.keep = room.keep.filter((x) => x && !gone.has(x.msgId)); ch = true; }
  return ch;
}
// 2.1.100 (Fox): личная отписка от подпапки — сообщения этой подпапки пользователю не приходят и не синхронизируются.
export const SEC_OFF_MAX = 200;
export function secOffOf(room, u) { const m = room && room.secOff; return (m && u && Array.isArray(m[u])) ? m[u] : []; }
export function isSecOff(room, sec, u) { return !!(sec && u && secOffOf(room, u).includes(sec)); }
export function setSecOff(room, u, sec, off) {
  if (typeof sec !== 'string' || !sec || sec.length > 64) throw new Error('Неверная подпапка');
  const cur = secOffOf(room, u).filter((x) => x !== sec);
  if (off) cur.push(sec);
  const m = { ...(room.secOff || {}) };
  if (cur.length) m[u] = cur.slice(-SEC_OFF_MAX); else delete m[u];
  room.secOff = m;
  return cur;
}
/** Публичное представление комнаты для клиента. */
// Название комнаты для показа: пустое или похожее на идентификатор («!5e9e…:домен» — так клиенты
// когда-то подставляли id вместо имени и сохраняли его как название) → «Группа»/«Канал».
export const looksLikeRoomId = (v) => /^![0-9a-f]{8,}(:|$)/i.test(String(v || '').trim());
export function displayRoomName(room) {
  const n = String(room.name || '').trim();
  return (!n || looksLikeRoomId(n)) ? (room.type === 'channel' ? 'Канал' : 'Группа') : n;
}
export function publicView(room) {
  return {
    id: room.id, type: room.type, name: displayRoomName(room), description: room.description || '',
    avatar: room.avatar || null, bg: room.bg || null, creator: room.creator, owner: room.owner || room.creator, // 2.1.86: общий фон чата группы (владелец/админы)
    admins: room.admins, moderators: room.moderators || [], editors: room.editors || [], members: room.members, subscribers: room.subscribers,
    banned: room.banned || [], readOnly: !!room.readOnly, keyEpoch: room.keyEpoch || 0, gk: !!room.gk, keyStale: !!room.keyStale,
    privacy: room.privacy === 'public' ? 'public' : 'private',
    slowModeSec: room.slowModeSec || 0,
    mediaDriveDays: mediaDriveDaysOf(room.mediaDriveDays),
    historyVisible: room.historyVisible !== false,
    ...(room.type === 'group' && !room.gk ? { maxMembers: oldGroupMax() } : {}),
    membersHidden: !!room.membersHidden,
    perms: { ...defaultPerms(), ...(room.perms || {}) },
    permExceptions: room.permExceptions || {},
    tags: room.tags || {},
    reactionsEnabled: room.reactionsEnabled !== false,
    gifsEnabled: room.gifsEnabled !== false,
    paidReactionsEnabled: !!room.paidReactionsEnabled,
    reactionEmojis: (room.reactionEmojis && room.reactionEmojis.length) ? room.reactionEmojis : [...DEFAULT_REACTIONS],
    maxReactions: room.maxReactions || 11,
    retention: room.retention || null, createdAt: room.createdAt,
    prevOwner: room.prevOwner || null, transferredAt: room.transferredAt || 0, // 2.1.64: кто передал владение и когда
    pinned: Array.isArray(room.pinned) ? room.pinned : [], // 2.1.68: закреплённые (последнее — в конце)
    keep: Array.isArray(room.keep) ? room.keep : [], // 2.1.100: «не удалять автоматически» (secOff — личное, в publicView НЕ попадает)
    comments: !!(room.comments && (room.type === 'channel' || room.gk)), // 2.1.83: комментарии к постам
    ...sectionsView(room), // 2.1.80: sectionsOn, sections[], pwLock, lockReset{}, lockReqs[]
  };
}
