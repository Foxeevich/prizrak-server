// owner-transfer.mjs — 2.1.64: передача владельца группы/канала. Старый владелец становится обычным.
import { makeRoom, addParticipant, transferOwner, setRole, canManage, canPost, canActOn, isParticipant, publicView, recipientsOf, ban } from '../src/rooms.js';

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };
const throws = (fn, re, m) => { try { fn(); ok(false, m + ' (не бросило)'); } catch (e) { ok(re.test(e.message), m + ' — ' + e.message); } };

// ── Группа ──
{
  const fox = 'fox:x.org', ann = 'ann:x.org', bob = 'bob:x.org', eve = 'eve:x.org', out = 'out:x.org';
  const g = makeRoom({ type: 'group', name: 'G', creator: fox, domain: 'x.org' });
  addParticipant(g, ann); addParticipant(g, bob); addParticipant(g, eve);
  setRole(g, fox, ann, 'admin'); setRole(g, fox, bob, 'moderator');
  ban(g, fox, eve);
  throws(() => transferOwner(g, ann, bob), /только владелец/, 'админ не может передать владение');
  throws(() => transferOwner(g, fox, fox), /уже владелец/, 'себе — нельзя');
  throws(() => transferOwner(g, fox, out), /должен состоять/, 'не участнику — нельзя');
  throws(() => transferOwner(g, fox, eve), /забанен/, 'забаненному — нельзя');
  transferOwner(g, fox, bob);
  ok(g.owner === bob, 'группа: bob — владелец');
  ok(!g.moderators.includes(bob) && !g.admins.includes(bob) && g.members.includes(bob), 'bob без прежней роли, в members');
  ok(!g.admins.includes(fox) && !g.moderators.includes(fox) && g.members.includes(fox), 'fox — рядовой участник группы');
  ok(!canManage(g, fox), 'fox больше не управляет группой');
  ok(canManage(g, bob), 'bob управляет');
  ok(canActOn(g, bob, fox) && !canActOn(g, fox, bob), 'bob может исключить fox, не наоборот');
  ok(g.admins.includes(ann) && canManage(g, ann), 'остальные админы остаются админами');
  ok(canActOn(g, ann, fox), 'админ ann теперь выше fox');
  g.readOnly = true; ok(!canPost(g, fox) && canPost(g, bob), '«только чтение»: fox больше не пишет, bob пишет');
  const pv = publicView(g); ok(pv.owner === bob && pv.prevOwner === fox && pv.transferredAt > 0, 'publicView: owner/prevOwner/transferredAt');
  throws(() => transferOwner(g, fox, ann), /только владелец/, 'бывший владелец больше не может передавать');
}
// ── Канал ──
{
  const fox = 'fox:x.org', sub = 'sub:x.org', adm = 'adm:x.org';
  const c = makeRoom({ type: 'channel', name: 'C', creator: fox, domain: 'x.org' });
  addParticipant(c, sub); addParticipant(c, adm); setRole(c, fox, adm, 'admin');
  transferOwner(c, fox, sub);
  ok(c.owner === sub && !c.subscribers.includes(sub) && c.members.includes(sub), 'канал: подписчик стал владельцем');
  ok(canPost(c, sub), 'новый владелец вещает');
  ok(c.subscribers.includes(fox) && !c.members.includes(fox) && !c.admins.includes(fox), 'fox — подписчик канала');
  ok(!canPost(c, fox) && !canManage(c, fox), 'fox больше не вещает и не управляет');
  ok(isParticipant(c, fox), 'fox остаётся в канале (читает)');
  ok(recipientsOf(c, sub).includes(fox) && recipientsOf(c, sub).includes(adm), 'fox получает посты как подписчик');
  ok(canPost(c, adm), 'админ канала остался админом');
}
console.log(`\nowner-transfer: ${pass} ok, ${fail} fail`);
process.exit(fail ? 1 : 0);
