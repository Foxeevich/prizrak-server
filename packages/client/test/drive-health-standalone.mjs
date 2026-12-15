// 0.3.8: health.js копируется в Prizrak-Drive (настольный и консольный), где нет клиентской библиотеки —
// копии обязаны грузиться сами по себе (Fox 04.10: консоль на Debian падала на import './update-hosts.js').
import { readFileSync } from 'node:fs';
let fails = 0; const ok = (c, m) => { if (!c) { fails++; console.error('❌', m); } else console.log('✅', m); };
for (const rel of ['../../../prizrak-drive/src/health.js', '../../../packages/drive/src/core/health.js', '../src/drive-health.js']) {
  const src = readFileSync(new URL(rel, import.meta.url), 'utf8');
  ok(!/^\s*import\s.*from\s+'\.\//m.test(src), rel + ': нет локальных импортов (./…)');
  try { const m = await import(rel); ok(typeof m.localizeSummary === 'function' || Object.keys(m).length > 0, rel + ': импортируется'); } catch (e) { ok(false, rel + ': ' + e.message); }
}
process.exit(fails ? 1 : 0);
