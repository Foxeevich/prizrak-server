// sections.js — РАЗДЕЛЫ (подпапки) в группах и каналах + «Закрыть группу паролем» (2.1.80, Fox 02–03.10.2026).
//
// Раздел — ветка журнала комнаты: пост несёт метку `sec` (id раздела), основной чат группы = корень (пост без `sec`).
// Сервер видит только id, родителя, правило доступа и эпоху ключа; имя раздела зашифровано ключом группы (meta).
//
//   открытый раздел (правило «все участники» по всей цепочке) — посты шифруются ключом группы;
//   закрытый — СВОЙ ключ с эпохами (ключ-комната `<roomId>/<secId>` в channel_keys, x1-обёртки допущенным);
//               сервер не отдаёт его посты недопущенным ни в истории, ни в рассылке.
//
// Правило: { minRole: 'member'|'moderator'|'admin'|'owner', allow: [userId…] } — читает, кто не ниже роли ИЛИ в списке.
// Подраздел не открытее родителя: действует вся цепочка (пересечение). Владелец видит всё.
import { randomBytes } from 'node:crypto';
import { rank, isParticipant } from './rooms.js';

export const SEC_DEPTH = 3;      // вложенность, как в «Избранном»
export const SEC_MAX = 100;      // разделов на группу/канал
export const SEC_ROLES = ['member', 'moderator', 'admin', 'owner'];
const ROLE_RANK = { member: 0, moderator: 1, admin: 2, owner: 3 };

export function secList(room) { return Array.isArray(room && room.sections) ? room.sections : []; }
export function secById(room, id) { return id ? (secList(room).find((s) => s && s.id === id) || null) : null; }
/** Цепочка от раздела к корню: [раздел, родитель, …]. Пусто — нет такого. */
export function secChain(room, id) {
  const out = []; let cur = secById(room, id); const seen = new Set();
  while (cur && !seen.has(cur.id) && out.length <= SEC_DEPTH + 1) { out.push(cur); seen.add(cur.id); cur = cur.parentId ? secById(room, cur.parentId) : null; }
  return out;
}
export function secDepth(room, id) { return secChain(room, id).length; }
/** Вся ветка (раздел + все подразделы). */
export function secSubtree(room, id) {
  const out = new Set(id ? [id] : []); let grew = true;
  while (grew) { grew = false; for (const s of secList(room)) if (s.parentId && out.has(s.parentId) && !out.has(s.id)) { out.add(s.id); grew = true; } }
  return [...out];
}
/** Разделы включены и комната их поддерживает (группа на общем ключе или канал). */
export function sectionsSupported(room) { return !!room && (room.type === 'channel' || (room.type === 'group' && !!room.gk)); }
export function sectionsOn(room) { return sectionsSupported(room) && !!room.sectionsOn; }

export function cleanRule(r) {
  const minRole = r && SEC_ROLES.includes(r.minRole) ? r.minRole : 'member';
  const allow = Array.isArray(r && r.allow) ? [...new Set(r.allow.filter((u) => typeof u === 'string' && u.length > 2 && u.length < 300))].slice(0, 500) : [];
  return { minRole, allow };
}
// 2.1.84 (Fox 03.10: «у папок внутри чата — владельцы; только владелец может туда писать; комментарии — отдельно для папки»).
// owners: [userId…] — владельцы подпапки. Есть владельцы у подпапки или у её родителя — писать в неё могут только они
// (и владелец группы). Владелец подпапки пишет туда, даже если в самой группе ему писать нельзя (только чтение, канал),
// переименовывает её, включает/выключает в ней комментарии, удаляет посты и комментарии в ней.
// comments: true — комментарии к постам этой подпапки (даже если для всей группы они выключены).
export const SEC_OWNERS_MAX = 50;
export function cleanOwners(list) { return Array.isArray(list) ? [...new Set(list.filter((u) => typeof u === 'string' && u.length > 2 && u.length < 300))].slice(0, SEC_OWNERS_MAX) : []; }
/** Владельцы подпапки с учётом цепочки (владелец «Музыки» — владелец и её вложенных). */
export function secOwnersOf(room, id) { const out = new Set(); for (const s of secChain(room, id)) for (const u of (Array.isArray(s.owners) ? s.owners : [])) out.add(u); return [...out]; }
export function isSecOwner(room, id, u) { return !!u && !!id && secOwnersOf(room, id).includes(u); }
// 2.1.85 (Fox 04.10): владельцы УПРАВЛЯЮТ подпапкой, а кто в неё ПИШЕТ — отдельная галочка write: 'owners' | 'all'.
// Подпапки 2.1.84 без write: есть владельцы — пишут только они (как было).
export function secWriteOwners(s) { return !!s && (s.write === 'owners' || (s.write !== 'all' && Array.isArray(s.owners) && s.owners.length > 0)); }
/** Писать в подпапку: null — обычные правила группы; true/false — «пишут только владельцы» у неё или у родителя. */
export function secPostAllowed(room, id, u) { if (!secChain(room, id).some(secWriteOwners)) return null; return room.owner === u || secOwnersOf(room, id).includes(u); }
/** Комментарии к постам этой подпапки. */
export function secCommentsOn(room, id) { const s = secById(room, id); return !!(s && s.comments); }
export function ruleOpen(rule) { return !rule || (rule.minRole || 'member') === 'member'; }
/** Открытый раздел: все звенья цепочки — «все участники». */
export function secOpen(room, id) { const ch = secChain(room, id); return ch.length > 0 && ch.every((s) => ruleOpen(s.rule)); }
function ruleAllows(room, rule, u) {
  if (ruleOpen(rule)) return true;
  if (room.owner === u) return true; // владелец видит всё
  if (rank(room, u) >= (ROLE_RANK[rule.minRole] ?? 0)) return true;
  return Array.isArray(rule.allow) && rule.allow.includes(u);
}
/** Может ли u читать раздел id (корень — любой участник). */
export function canReadSec(room, id, u) {
  if (!u) return false;
  const part = isParticipant(room, u) || room.owner === u;
  if (!part || (room.banned || []).includes(u)) return false;
  if (!id) return true;
  const ch = secChain(room, id); if (!ch.length) return false; // раздела нет (удалён)
  return ch.every((s) => ruleAllows(room, s.rule, u));
}
/** Все, кто вправе читать раздел. */
export function readersOf(room, id) {
  const all = [...new Set([room.owner, ...(room.admins || []), ...(room.moderators || []), ...(room.members || []), ...(room.subscribers || [])].filter(Boolean))];
  return all.filter((u) => canReadSec(room, id, u));
}
export function closedSecs(room) { return secList(room).filter((s) => !secOpen(room, s.id)); }
/** Ключ-комната закрытого раздела (в channel_keys). */
export function secKeyRoom(roomId, secId) { return `${roomId}/${secId}`; }
export function newSecId() { return 's' + randomBytes(6).toString('hex'); }

function cleanMeta(m) {
  if (!m || typeof m !== 'object') return null;
  if (typeof m.ct !== 'string' || !m.ct || m.ct.length > 4096) return null;
  if (typeof m.nonce !== 'string' || m.nonce.length > 128) return null;
  const epoch = Math.max(1, Math.floor(Number(m.epoch)) || 1);
  return { ct: m.ct, nonce: m.nonce, epoch };
}

/** Снимок «кто читает закрытые разделы» — до операции; после сравниваем (ушедшим — новый ключ). */
export function closedReadersSnapshot(room) {
  const snap = new Map();
  for (const s of closedSecs(room)) snap.set(s.id, new Set(readersOf(room, s.id)));
  return snap;
}
/** Сравнить со снимком: у кого пропал доступ → keyStale (перед следующей отправкой — новая эпоха). Возвращает, менялось ли. */
export function markStaleAfter(room, snap) {
  let changed = false;
  for (const s of closedSecs(room)) {
    const before = snap.get(s.id);
    if (!before) { // стал закрытым только что (был открытым): нужен СВОЙ ключ — первый допущенный выпустит новую эпоху
      if (!s.keyStale) { s.keyStale = true; changed = true; }
      continue;
    }
    const now = new Set(readersOf(room, s.id));
    for (const u of before) if (!now.has(u)) { if (!s.keyStale) { s.keyStale = true; changed = true; } break; }
  }
  return changed;
}

// ── Операции над деревом (владелец/админ) ───────────────────────────────────────────────────────────────
export function createSection(room, { parentId = null, meta, rule, owners, comments, write } = {}) {
  if (!sectionsOn(room)) throw new Error('Подпапки в этой группе выключены');
  const list = secList(room);
  if (list.length >= SEC_MAX) throw new Error(`Не больше ${SEC_MAX} подпапок`);
  if (parentId && !secById(room, parentId)) throw new Error('Родительская подпапка не найдена');
  if (parentId && secDepth(room, parentId) >= SEC_DEPTH) throw new Error(`Вложенность — не больше ${SEC_DEPTH} уровней`);
  const m = cleanMeta(meta); if (!m) throw new Error('Нет названия подпапки');
  const s = { id: newSecId(), parentId: parentId || null, meta: m, rule: cleanRule(rule), keyEpoch: 1, keyStale: false, order: Date.now(), createdAt: Date.now() };
  { const o = cleanOwners(owners); if (o.length) s.owners = o; if (comments) s.comments = true; if (write === 'owners' || write === 'all') s.write = write; }
  room.sections = [...list, s];
  if (!secOpen(room, s.id)) s.keyStale = true; // закрытый: ключа ещё нет — первый допущенный выпустит его через sec-rotate (атомарно на сервере)
  return s;
}
export function updateSection(room, id, { meta, rule, parentId, order, owners, comments, write } = {}) {
  const s = secById(room, id); if (!s) throw new Error('Подпапка не найдена');
  if (meta !== undefined) { const m = cleanMeta(meta); if (!m) throw new Error('Неверное название'); s.meta = m; }
  if (rule !== undefined) s.rule = cleanRule(rule);
  if (owners !== undefined) { const o = cleanOwners(owners); if (o.length) s.owners = o; else delete s.owners; }
  if (comments !== undefined) { if (comments) s.comments = true; else delete s.comments; }
  if (write === 'owners' || write === 'all') s.write = write;
  if (order !== undefined && Number.isFinite(Number(order))) s.order = Number(order);
  if (parentId !== undefined && (parentId || null) !== (s.parentId || null)) {
    const np = parentId || null;
    if (np) {
      if (!secById(room, np)) throw new Error('Родительская подпапка не найдена');
      if (secSubtree(room, id).includes(np)) throw new Error('Нельзя переложить подпапку внутрь неё самой');
      // глубина ветки после переноса: глубина нового родителя + высота ветки
      const height = (function h(x) { const kids = secList(room).filter((k) => k.parentId === x); return 1 + (kids.length ? Math.max(...kids.map((k) => h(k.id))) : 0); })(id);
      if (secDepth(room, np) + height > SEC_DEPTH) throw new Error(`Вложенность — не больше ${SEC_DEPTH} уровней`);
    }
    s.parentId = np;
  }
  return s;
}
/** Удалить раздел вместе с подразделами. Возвращает id удалённых. */
export function deleteSection(room, id) {
  if (!secById(room, id)) throw new Error('Подпапка не найдена');
  const gone = secSubtree(room, id);
  room.sections = secList(room).filter((s) => !gone.includes(s.id));
  return gone;
}

// ── Замок группы паролем ─────────────────────────────────────────────────────────────────────────────────
export const LOCK_REQ_MAX = 50;
export function lockSupported(room) { return !!room && room.type === 'group' && room.privacy !== 'public'; }

/** Поля для publicView. */
export function sectionsView(room) {
  return {
    sectionsOn: sectionsOn(room),
    sections: secList(room).map((s) => ({ id: s.id, parentId: s.parentId || null, meta: s.meta, rule: s.rule || { minRole: 'member', allow: [] }, ...(Array.isArray(s.owners) && s.owners.length ? { own: s.owners } : {}), ...(secWriteOwners(s) ? { owners: Array.isArray(s.owners) && s.owners.length ? s.owners : [room.owner].filter(Boolean) } : {}), write: secWriteOwners(s) ? 'owners' : 'all', ...(s.comments ? { comments: true } : {}), open: secOpen(room, s.id), keyEpoch: s.keyEpoch || 1, keyStale: !!s.keyStale, order: s.order || 0 })),
    pwLock: lockSupported(room) && !!room.pwLock,
    lockReset: room.lockReset || {},
    lockReqs: Array.isArray(room.lockReqs) ? room.lockReqs : [],
  };
}
