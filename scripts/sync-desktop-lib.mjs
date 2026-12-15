// sync-desktop-lib.mjs — делает Electron-клиент самодостаточным для сборки.
// Копирует исходники @prizrak/crypto, @prizrak/transport и @prizrak/client
// внутрь packages/desktop/lib, ПЕРЕПИСЫВАЯ относительные импорты так, чтобы они
// не «выходили» за пределы упаковки (иначе .app падает с ERR_MODULE_NOT_FOUND).
import { mkdirSync, copyFileSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const lib = join(root, 'packages', 'desktop', 'lib');

function copyDir(srcRel, dstRel) {
  const src = join(root, srcRel), dst = join(lib, dstRel);
  mkdirSync(dst, { recursive: true });
  for (const f of readdirSync(src)) if (f.endsWith('.js')) copyFileSync(join(src, f), join(dst, f));
}
// Универсальная переписка путей: любой ../../<pkg>/src/ → ./<pkg>/
function rewrite(code) {
  return code
    .replace(/\.\.\/\.\.\/crypto\/src\//g, './crypto/')
    .replace(/\.\.\/\.\.\/transport\/src\//g, './transport/');
}

copyDir('packages/crypto/src', 'crypto');
copyDir('packages/transport/src', 'transport');

// 🛡 движок VPN внутрь приложения (SOCKS-режим): только нужные модули клиента,
// без старого демо (client.js/node.js) и серверных узлов.
function copyFiles(srcRel, dstRel, names) {
  const src = join(root, srcRel), dst = join(lib, dstRel);
  mkdirSync(dst, { recursive: true });
  for (const f of names) copyFileSync(join(src, f), join(dst, f));
}
copyFiles('packages/vpn/src', 'vpn', [
  'shadow.js', 'shaping.js', 'breath.js', 'wire.js', 'estafeta.js', 'client-tunnel.js', 'socks.js',
  // 2.1.191: выходной узел прямо в приложении («Поднять призрак-выход», обратный режим)
  'exit-node.js', 'exit-attach.js', 'exit-runtime.js', 'limiter.js', 'order.js', 'site.js', 'http-site.js',
  // 🛡 05.10.2026: «настоящий VPN» (TUN через sing-box) и системный прокси — общие с Prizrak VPN
  'tun-config.js', 'tun-helper.js', 'sysproxy.js',
]);
// 🛡 Помощник «Настоящий VPN» (скрипты Windows/macOS/Linux) — в ресурсы десктопа и Prizrak VPN. .ps1 — с BOM (UTF-8),
// иначе Windows PowerShell 5.1 читает кириллицу как ANSI.
function copyTree(srcRel, dstAbs) {
  const src = join(root, srcRel);
  for (const f of readdirSync(src, { withFileTypes: true })) {
    const s = join(src, f.name), d = join(dstAbs, f.name);
    if (f.isDirectory()) { mkdirSync(d, { recursive: true }); copyTree(join(srcRel, f.name), d); continue; }
    let buf = readFileSync(s);
    if (f.name.endsWith('.ps1') && !(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf)) buf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), buf]);
    mkdirSync(dstAbs, { recursive: true }); writeFileSync(d, buf);
  }
}
copyTree('packages/vpn/helper', join(root, 'packages', 'desktop', 'helper'));
// 🛡 Prizrak VPN (отдельное приложение): движок туннеля, TUN, системный прокси, отпечаток устройства — копии, правятся
// ТОЛЬКО в packages/vpn/src и packages/client/src.
{
  const vlib = join(root, 'prizrak-vpn', 'lib');
  mkdirSync(join(vlib, 'vpn'), { recursive: true });
  for (const f of ['shadow.js', 'shaping.js', 'breath.js', 'wire.js', 'estafeta.js', 'client-tunnel.js', 'socks.js', 'tun-config.js', 'tun-helper.js', 'sysproxy.js']) copyFileSync(join(root, 'packages/vpn/src', f), join(vlib, 'vpn', f));
  copyFileSync(join(root, 'packages/client/src/hwid.js'), join(vlib, 'hwid.js'));
  copyFileSync(join(root, 'packages/desktop/lib/hwid-collect.js'), join(vlib, 'hwid-collect.js'));
  copyTree('packages/vpn/helper', join(root, 'prizrak-vpn', 'helper'));
}

writeFileSync(join(lib, 'client.js'), rewrite(readFileSync(join(root, 'packages/client/src/client.js'), 'utf8')));
writeFileSync(join(lib, 'link-preview.js'), rewrite(readFileSync(join(root, 'packages/client/src/link-preview.js'), 'utf8')));
writeFileSync(join(lib, 'ghostdrive.js'), rewrite(readFileSync(join(root, 'packages/client/src/ghostdrive.js'), 'utf8')));
writeFileSync(join(lib, 'mentions.js'), readFileSync(join(root, 'packages/client/src/mentions.js'), 'utf8'));   // @упоминания (чистые функции)
writeFileSync(join(lib, 'markup.js'), readFileSync(join(root, 'packages/client/src/markup.js'), 'utf8'));   // 2.1.177: форматирование текста (жирный, курсив…)
writeFileSync(join(lib, 'update-hosts.js'), readFileSync(join(root, 'packages/client/src/update-hosts.js'), 'utf8'));   // зеркала обновлений (чистые функции)
for (const n of ['update-trust', 'bootstrap', 'vpn-promo', 'retention-keys']) writeFileSync(join(lib, n + '.js'), readFileSync(join(root, 'packages/client/src/' + n + '.js'), 'utf8')); // волна 3: манифест ключей, защита от отката, подписанный конфиг точек входа
writeFileSync(join(lib, 'drive-health.js'), readFileSync(join(root, 'packages/client/src/drive-health.js'), 'utf8'));   // 2.1.114: «Статус Prizrak-Drive» (чистые функции)
// Prizrak-Drive (настольный и консольный) берёт те же сводку и панель: копии, правятся ТОЛЬКО здесь, в packages/client и packages/desktop.
try {
  const hv = readFileSync(join(root, 'packages/client/src/drive-health.js'), 'utf8').replace(/^\/\/ drive-health\.js — /, '// health.js (= packages/client/src/drive-health.js — правится там, копия) — ');
  writeFileSync(join(root, 'prizrak-drive', 'src', 'health.js'), hv);
  writeFileSync(join(root, 'packages', 'drive', 'src', 'core', 'health.js'), hv);
  writeFileSync(join(root, 'prizrak-drive', 'renderer', 'health-view.js'), readFileSync(join(root, 'packages/desktop/renderer/health-view.js'), 'utf8'));
} catch (e) { console.warn('⚠ prizrak-drive: копии health.js / health-view.js не записаны:', e.message); }
// 2.1.124: роли и права в группах — та же логика, что у сервера и мобилки → window.PzRights.
{
  const src = readFileSync(join(root, 'packages/client/src/room-rights.js'), 'utf8');
  writeFileSync(join(lib, 'room-rights.js'), src); // 2.1.80: client.js импортирует правила подпапок — копия и для main
  const names = [...src.matchAll(/^export (?:const|function) ([A-Za-z_]\w*)/gm)].map((m) => m[1]);
  const body = src.replace(/^export (const|function) /gm, '$1 ');
  writeFileSync(join(root, 'packages', 'desktop', 'renderer', 'room-rights.js'),
    '// СГЕНЕРИРОВАНО scripts/sync-desktop-lib.mjs из packages/client/src/room-rights.js — не править руками.\n' +
    'window.PzRights = (() => {\n' + body + '\nreturn { ' + names.join(', ') + ' };\n})();\n');
}
// Волна 1 (26.09): окно ленты вокруг якоря + карта загруженного + очередь чата → window.PzHist (renderer) и lib/ (main).
for (const name of ['history-window', 'chat-queue', 'media-queue', 'media-pump', 'sound-gate', 'call-tones', 'node-version']) { // 2.1.152: лесенка звука входящих // волна 2: очередь загрузок и насос частей
  const src = readFileSync(join(root, `packages/client/src/${name}.js`), 'utf8');
  writeFileSync(join(lib, `${name}.js`), src);
  const names = [...src.matchAll(/^export (?:const|function|class) ([A-Za-z_]\w*)/gm)].map((m) => m[1]);
  const body = src.replace(/^export (const|function|class) /gm, '$1 ');
  const g = { 'history-window': 'PzHist', 'chat-queue': 'PzChatQueue', 'media-queue': 'PzMediaQueue', 'media-pump': 'PzMediaPump', 'sound-gate': 'PzSoundGate', 'call-tones': 'PzCallTones', 'node-version': 'PzNodeVer' }[name];
  writeFileSync(join(root, 'packages', 'desktop', 'renderer', `${name}.js`),
    `// СГЕНЕРИРОВАНО scripts/sync-desktop-lib.mjs из packages/client/src/${name}.js — не править руками.\n` +
    `window.${g} = (() => {\n` + body + '\nreturn { ' + names.join(', ') + ' };\n})();\n');
}
// Волна 1: «Что нового» в приложении — тот же changelog-data.js, что на сайте (единый источник).
try { writeFileSync(join(root, 'packages', 'desktop', 'renderer', 'changelog-data.js'), readFileSync(join(root, 'web', 'changelog-data.js'), 'utf8')); } catch (e) { console.warn('⚠ changelog-data.js не скопирован:', e.message); }
// 2.1.129: QR-коды (QR профиля) → window.PzQr.
{
  const src = readFileSync(join(root, 'packages/client/src/qr.js'), 'utf8');
  const names = [...src.matchAll(/^export (?:const|function) ([A-Za-z_]\w*)/gm)].map((m) => m[1]);
  const body = src.replace(/^export (const|function) /gm, '$1 ');
  writeFileSync(join(root, 'packages', 'desktop', 'renderer', 'qr.js'),
    '// СГЕНЕРИРОВАНО scripts/sync-desktop-lib.mjs из packages/client/src/qr.js — не править руками.\n' +
    'window.PzQr = (() => {\n' + body + '\nreturn { ' + names.join(', ') + ' };\n})();\n');
  try { copyFileSync(join(root, 'packages', 'desktop', 'renderer', 'qr.js'), join(root, 'prizrak-vpn', 'renderer', 'qr.js')); } catch {} // 🛡 Prizrak VPN: QR для входа
}
// Renderer — классический <script>, не модуль: та же mentions.js оборачивается в window.PzMentions.
{
  const src = readFileSync(join(root, 'packages/client/src/mentions.js'), 'utf8');
  const names = [...src.matchAll(/^export (?:const|function) ([A-Za-z_]\w*)/gm)].map((m) => m[1]);
  const body = src.replace(/^export (const|function) /gm, '$1 ');
  writeFileSync(join(root, 'packages', 'desktop', 'renderer', 'mentions.js'),
    '// СГЕНЕРИРОВАНО scripts/sync-desktop-lib.mjs из packages/client/src/mentions.js — не править руками.\n' +
    'window.PzMentions = (() => {\n' + body + '\nreturn { ' + names.join(', ') + ' };\n})();\n');
}
// 2.1.177: форматирование текста — та же markup.js в окне как window.PzMarkup.
{
  const src = readFileSync(join(root, 'packages/client/src/markup.js'), 'utf8');
  const names = [...src.matchAll(/^export (?:const|function) ([A-Za-z_]\w*)/gm)].map((m) => m[1]);
  const body = src.replace(/^export (const|function) /gm, '$1 ');
  writeFileSync(join(root, 'packages', 'desktop', 'renderer', 'markup.js'),
    '// СГЕНЕРИРОВАНО scripts/sync-desktop-lib.mjs из packages/client/src/markup.js — не править руками.\n' +
    'window.PzMarkup = (() => {\n' + body + '\nreturn { ' + names.join(', ') + ' };\n})();\n');
}
writeFileSync(join(lib, 'call.js'), rewrite(readFileSync(join(root, 'packages/client/src/call.js'), 'utf8')));

// Защита: ни один файл в lib/ не должен импортировать «наружу» (../../…),
// иначе упакованное приложение упадёт с ERR_MODULE_NOT_FOUND.
function scan(dir) {
  for (const f of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, f.name);
    if (f.isDirectory()) scan(p);
    else if (f.name.endsWith('.js')) {
      const code = readFileSync(p, 'utf8');
      if (/from\s+['"]\.\.\/\.\.\//.test(code)) {
        console.error(`❌ В ${p} остался внешний импорт ../../ — упаковка сломается`);
        process.exit(1);
      }
    }
  }
}
scan(lib);
console.log('✅ desktop/lib синхронизирован (crypto + transport + client + call), внешних импортов нет');
