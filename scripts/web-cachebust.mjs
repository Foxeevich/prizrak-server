// web-cachebust.mjs — версия в URL у скриптов сайта: <script src="/i18n-drive.js?v=1a2b3c4d">.
// Зачем (21.09.2026): JS на сайте кэшируется браузером и Cloudflare на часы (max-age=14400). После выкладки
// новая страница приходила со СТАРЫМ словарём переводов — блок оставался по-английски. Хэш в URL меняется
// вместе с файлом, и браузер/CDN берут свежую копию сами, без чистки кэша и без API-токенов.
// Идемпотентно: пересчитывает ?v= по содержимому, старые метки заменяет. Запускается из deploy.sh и update.sh.
import { readFileSync, writeFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, dirname, relative, sep, posix } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WEB = join(ROOT, 'web');
const htmls = [];
(function walk(d) { for (const n of readdirSync(d)) { const p = join(d, n); if (n === 'download' || n === 'node_modules') continue; if (statSync(p).isDirectory()) walk(p); else if (/\.html$/.test(n)) htmls.push(p); } })(WEB);
const hashOf = new Map();
const vOf = (relPath) => { if (hashOf.has(relPath)) return hashOf.get(relPath); const f = join(WEB, relPath); if (!existsSync(f)) { hashOf.set(relPath, null); return null; } const h = createHash('sha256').update(readFileSync(f)).digest('hex').slice(0, 10); hashOf.set(relPath, h); return h; };
let changed = 0, total = 0;
for (const f of htmls) {
  const src = readFileSync(f, 'utf8');
  const dir = relative(WEB, dirname(f));
  // Только СВОИ файлы: скрипты, стили и картинки по абсолютному пути от корня сайта (/lang.js, /icon-512.png) или
  // относительному (img/icon-192.png в web/how/). Чужие CDN (https://…) не трогаем. Картинки тоже — 21.09 Cloudflare
  // четыре часа отдавал старый значок сайта после выкладки нового.
  const out = src.replace(/(<(?:script|img|link)\b[^>]*\b(?:src|href)=")([A-Za-z0-9_./-]+\.(?:js|css|png|svg|jpg|webp|ico))(\?v=[0-9a-f]+)?(")/g, (m, a, path, _old, z) => {
    if (/^\/\//.test(path)) return m;
    const rel = path.startsWith('/') ? path.slice(1) : posix.join(dir.split(sep).join('/'), path);
    const v = vOf(rel); if (!v) return m; total++; return `${a}${path}?v=${v}${z}`;
  });
  if (out !== src) { writeFileSync(f, out); changed++; }
}
console.log(`✅ версии файлов сайта (js/css/картинки): ${total} ссылок в ${htmls.length} страницах, изменено файлов: ${changed}`);
