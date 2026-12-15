#!/usr/bin/env node
// check-i18n.mjs — проверка словарей десктопа (волна 3, 26.09.2026): ключи, которых нет в одном из языков; расхождение
// плейсхолдеров {x} между языками (и между формами множественного числа); ключи, которые нигде не используются.
// Запуск: node scripts/check-i18n.mjs   (код выхода 1 при пропусках/расхождениях; «не используется» — предупреждение)
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const app = readFileSync(join(root, 'packages/desktop/renderer/app.js'), 'utf8');
const html = readFileSync(join(root, 'packages/desktop/renderer/index.html'), 'utf8');
const start = app.indexOf('const I18N = {'); const end = app.indexOf('\n};', start);
const I18N = new Function('return ' + app.slice(start + 'const I18N = '.length, end + 3))();
const langs = Object.keys(I18N); const base = 'en';
const ph = (v) => { const out = new Set(); const add = (str) => { for (const m of String(str).matchAll(/\{(\w+)\}/g)) out.add(m[1]); }; if (v && typeof v === 'object') Object.values(v).forEach(add); else add(v); return [...out].sort().join(','); };
let bad = 0, warn = 0;
for (const L of langs) {
  if (L === base) continue;
  for (const k of Object.keys(I18N[base])) if (!(k in I18N[L])) { console.log(`❌ ${L}: нет ключа ${k}`); bad++; }
  for (const k of Object.keys(I18N[L])) {
    if (!(k in I18N[base])) { console.log(`❌ ${base}: нет ключа ${k} (есть в ${L})`); bad++; continue; }
    const a = ph(I18N[base][k]), b = ph(I18N[L][k]);
    if (a !== b) { console.log(`❌ ${k}: плейсхолдеры ${base}={${a}} ${L}={${b}}`); bad++; }
    const v = I18N[L][k]; if (v && typeof v === 'object') { const forms = Object.keys(v); if (!forms.includes('other') && !forms.includes('one')) { console.log(`❌ ${k} (${L}): у форм нет ни one, ни other`); bad++; } }
  }
}
// использование: t('key'…), data-i18n="key", data-i18n-html, data-i18n-ph, а также динамические префиксы t(`prefix.${…}`) / t('a.' + x)
const code = app.slice(0, start) + app.slice(end + 3); // код без самого словаря
const used = new Set(); const prefixes = [];
for (const m of code.matchAll(/\bt\((?:'([^']+)'|"([^"]+)")/g)) used.add(m[1] || m[2]);
for (const m of [...code.matchAll(/data-i18n(?:-html|-ph)?="([^"]+)"/g), ...html.matchAll(/data-i18n(?:-html|-ph)?="([^"]+)"/g)]) used.add(m[1]);
for (const m of code.matchAll(/\bt\(`([^`$]+)\$\{/g)) prefixes.push(m[1]);
for (const m of code.matchAll(/\bt\('([^']+)' \+/g)) prefixes.push(m[1]);
const unused = Object.keys(I18N[base]).filter((k) => !used.has(k) && !prefixes.some((p) => k.startsWith(p)) && !code.includes(`'${k}'`) && !code.includes(`"${k}"`));
for (const k of unused) { console.log(`⚠ не используется: ${k}`); warn++; }
console.log(`${bad ? '❌' : '✅'} i18n: языков ${langs.length}, ключей ${Object.keys(I18N[base]).length}, ошибок ${bad}, предупреждений ${warn}`);
process.exit(bad ? 1 : 0);
