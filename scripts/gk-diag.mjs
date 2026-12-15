#!/usr/bin/env node
// gk-diag.mjs — диагностика групп на общем ключе (00G) прямо по базе сервера. ТОЛЬКО ЧТЕНИЕ.
// Печатает: какие группы переведены, эпоху ключа, «нужна новая эпоха», участников; кому и какие эпохи ключа
// выданы (сами обёртки НЕ печатаются); последние посты журнала: seq, время, автор, эпоха (шифртекст НЕ печатается).
//
// Запуск на сервере, где группа «дома» (домен в конце id группы: !xxxx:prizrak.im → сервер prizrak.im):
//   node gk-diag.mjs                      — сам ищет базу в /opt/prizrak
//   node gk-diag.mjs /путь/к/store.sqlite  — если база лежит в другом месте
//   node gk-diag.mjs '' '!id:prizrak.im'   — только одна группа
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

process.removeAllListeners('warning');
const { DatabaseSync } = await import('node:sqlite');

function findDb(dir, depth = 0, out = []) {
  if (depth > 5) return out;
  let list = []; try { list = readdirSync(dir); } catch { return out; }
  for (const n of list) {
    if (n === 'node_modules' || n.startsWith('.up')) continue;
    const p = join(dir, n); let st; try { st = statSync(p); } catch { continue; }
    if (st.isDirectory()) findDb(p, depth + 1, out);
    else if (/\.(sqlite|db)$/.test(n) && st.size > 0) out.push({ p, size: st.size, m: st.mtimeMs });
  }
  return out;
}
let dbPath = process.argv[2];
if (!dbPath) {
  const c = findDb('/opt/prizrak').sort((a, b) => b.size - a.size);
  if (!c.length) { console.error('База не найдена в /opt/prizrak — укажите путь: node gk-diag.mjs /путь/store.sqlite'); process.exit(1); }
  dbPath = c[0].p;
  if (c.length > 1) console.log('Найдено несколько баз, беру самую большую. Остальные:', c.slice(1).map((x) => x.p).join(', '));
}
if (!existsSync(dbPath)) { console.error('Нет файла', dbPath); process.exit(1); }
const db = new DatabaseSync(dbPath, { readOnly: true });
const J = (s) => { try { return JSON.parse(s); } catch { return null; } };
const t = (ms) => ms ? new Date(Number(ms)).toISOString().replace('T', ' ').slice(0, 19) + 'Z' : '—';
console.log('База:', dbPath);

const only = process.argv[3] || null;
const rooms = db.prepare('SELECT id, data FROM rooms').all().map((r) => J(r.data)).filter((r) => r && r.type === 'group' && (r.gk || (only && r.id === only)));
if (!rooms.length) { console.log('Групп на общем ключе в этой базе нет (значит, группа «дома» на другом сервере).'); process.exit(0); }
for (const r of rooms) {
  if (only && r.id !== only) continue;
  const parts = [...new Set([r.owner, ...(r.admins || []), ...(r.members || [])].filter(Boolean))];
  console.log('\n══ Группа', r.id, '«' + (r.name || '') + '»');
  console.log('   общий ключ:', !!r.gk, '· эпоха:', r.keyEpoch, '· нужна новая эпоха (keyStale):', !!r.keyStale, '· история новичкам:', r.historyVisible !== false);
  console.log('   владелец:', r.owner, '· админы:', (r.admins || []).join(', ') || '—');
  console.log('   участники (' + parts.length + '):', parts.join(', '));
  const grants = db.prepare('SELECT userId, epoch, length(wrapped) AS n FROM channel_keys WHERE roomId=? ORDER BY userId, epoch').all(r.id);
  const byU = {}; for (const g of grants) (byU[g.userId] ||= []).push(g.epoch + (g.n ? '' : '(пусто!)'));
  console.log('   выданные ключи (кому → эпохи):');
  for (const u of parts) console.log('     ', byU[u] ? '✅' : '❌', u, '→', byU[u] ? byU[u].join(', ') : 'НЕТ НИ ОДНОЙ ЭПОХИ');
  for (const u of Object.keys(byU)) if (!parts.includes(u)) console.log('      (бывший участник)', u, '→', byU[u].join(', '));
  const posts = db.prepare('SELECT seq, at, data FROM channel_posts WHERE roomId=? ORDER BY seq DESC LIMIT 25').all(r.id).reverse();
  console.log('   последние посты журнала (' + posts.length + '):');
  for (const p of posts) { const d = J(p.data) || {}; console.log('      seq', p.seq, t(p.at), 'от', d.from, '· эпоха', d.epoch, '· msgId', d.msgId, d.editedAt ? '· правка' : ''); }
  const kr = (() => { try { return db.prepare("SELECT count(*) AS n FROM keyreqs WHERE data LIKE ?").get('%' + r.id + '%').n; } catch { return null; } })();
  if (kr != null) console.log('   запросов ключа в очереди:', kr);
}
