#!/usr/bin/env node
// prune-versions.mjs — какие файлы с версиями в имени — «древности», которые можно убрать.
// Правило (Fox 30.09.2026): после выкладки на серверах остаются ТОЛЬКО текущая версия каждого пакета и одна предыдущая.
//
// «Пакет» = папка + имя файла, где номер версии (X.Y.Z) заменён на {v}: Prizrak-{v}-universal.apk, prizrak-server-{v}.zip,
// Prizrak-Setup-{v}.exe, Prizrak-Setup-{v}.exe.blockmap и т.д. — у каждого пакета своя очередь версий. Файлы без номера
// версии (Prizrak.apk, manifest*.json, SHA256SUMS) не трогаются никогда. Папки api/ и models/ не трогаются никогда.
// Страховки: файл, на который ссылается любой текущий манифест (--protect <папка с manifest*.json>), не удаляется, даже
// если он «старый»; пакет, у которого версий ≤ keep, не трогается.
//
//   ls-список путей на вход:  printf '%s\n' … | node scripts/prune-versions.mjs --stdin [--keep 2] [--protect dist/update-mirror/api]
//   локальная папка:          node scripts/prune-versions.mjs --dir web/download [--keep 2] [--protect …]
// На выход — пути (как пришли), которые можно удалить, по одному в строке. В stderr — сводка.
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, basename, dirname } from 'node:path';

const args = process.argv.slice(2);
const opt = (k, d = null) => { const i = args.indexOf(k); return i >= 0 && args[i + 1] != null ? args[i + 1] : d; };
const KEEP = Math.max(1, Number(opt('--keep', 2)) || 2);
const VER = /(\d+)\.(\d+)\.(\d+)/;
const SKIP_DIR = /(^|\/)(api|models)(\/|$)/;

function listDir(root) {
  const out = [];
  const walk = (rel) => {
    for (const n of readdirSync(join(root, rel))) {
      const r = rel ? rel + '/' + n : n; let st; try { st = statSync(join(root, r)); } catch { continue; }
      if (st.isDirectory()) { if (!SKIP_DIR.test(r + '/')) walk(r); } else out.push(r);
    }
  };
  walk(''); return out;
}
function protectedNames(dir) {
  const names = new Set(); if (!dir || !existsSync(dir)) return names;
  const grab = (v) => { if (typeof v === 'string') { const b = basename(v.split('?')[0]); if (VER.test(b)) names.add(b); } else if (v && typeof v === 'object') for (const x of Object.values(v)) grab(x); };
  for (const f of readdirSync(dir)) if (/\.json$/.test(f)) { try { grab(JSON.parse(readFileSync(join(dir, f), 'utf8'))); } catch {} }
  return names;
}
const cmp = (a, b) => (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]);

export function pickOld(paths, keep = KEEP, protect = new Set()) {
  const fam = new Map();
  for (const p0 of paths) {
    const p = String(p0).trim().replace(/^\.\//, ''); if (!p || SKIP_DIR.test(p)) continue;
    const b = basename(p); const m = b.match(VER); if (!m) continue;
    const key = dirname(p) + '/' + b.replace(VER, '{v}');
    const v = [Number(m[1]), Number(m[2]), Number(m[3])];
    if (!fam.has(key)) fam.set(key, []); fam.get(key).push({ p: p0, v, b });
  }
  const old = []; const stat = [];
  for (const [key, list] of fam) {
    const vers = [...new Map(list.map((x) => [x.v.join('.'), x.v])).values()].sort(cmp).reverse();
    if (vers.length <= keep) continue;
    const keepSet = new Set(vers.slice(0, keep).map((v) => v.join('.')));
    const gone = list.filter((x) => !keepSet.has(x.v.join('.')) && !protect.has(x.b));
    if (gone.length) { old.push(...gone.map((x) => x.p)); stat.push(`${key}: оставляю ${[...keepSet].join(', ')}, убираю ${gone.length}`); }
  }
  return { old, stat };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const protect = protectedNames(opt('--protect'));
  let paths;
  if (args.includes('--stdin')) paths = readFileSync(0, 'utf8').split('\n').filter(Boolean);
  else if (opt('--dir')) paths = listDir(opt('--dir'));
  else { console.error('нужно --stdin или --dir <папка>'); process.exit(2); }
  const { old, stat } = pickOld(paths, KEEP, protect);
  for (const s of stat) console.error('  · ' + s);
  if (old.length) process.stdout.write(old.join('\n') + '\n');
}
