// sync-mobile-lib.mjs — делает React Native клиент самодостаточным.
// Копирует исходники @prizrak/crypto, @prizrak/transport и @prizrak/client
// внутрь packages/mobile/src/lib, переписывая относительные импорты так, чтобы
// Metro-бандлер собирал их из локальной папки (как это сделано для desktop/lib).
import { mkdirSync, copyFileSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const lib = join(root, 'packages', 'mobile', 'src', 'lib');

function copyDir(srcRel, dstRel) {
  const src = join(root, srcRel), dst = join(lib, dstRel);
  mkdirSync(dst, { recursive: true });
  for (const f of readdirSync(src)) if (f.endsWith('.js')) copyFileSync(join(src, f), join(dst, f));
}
function rewrite(code) {
  return code
    .replace(/\.\.\/\.\.\/crypto\/src\//g, './crypto/')
    .replace(/\.\.\/\.\.\/transport\/src\//g, './transport/');
}

copyDir('packages/crypto/src', 'crypto');

writeFileSync(join(lib, 'client.js'), rewrite(readFileSync(join(root, 'packages/client/src/client.js'), 'utf8')));
writeFileSync(join(lib, 'link-preview.js'), rewrite(readFileSync(join(root, 'packages/client/src/link-preview.js'), 'utf8')));
writeFileSync(join(lib, 'ghostdrive.js'), rewrite(readFileSync(join(root, 'packages/client/src/ghostdrive.js'), 'utf8')));
writeFileSync(join(lib, 'mentions.js'), readFileSync(join(root, 'packages/client/src/mentions.js'), 'utf8'));   // @упоминания (чистые функции)
writeFileSync(join(lib, 'markup.js'), readFileSync(join(root, 'packages/client/src/markup.js'), 'utf8'));   // 2.1.214: форматирование текста (жирный, курсив…)
writeFileSync(join(lib, 'update-hosts.js'), readFileSync(join(root, 'packages/client/src/update-hosts.js'), 'utf8'));   // зеркала обновлений (чистые функции)
for (const n of ['update-trust', 'bootstrap', 'vpn-promo', 'gift-search']) writeFileSync(join(lib, n + '.js'), readFileSync(join(root, 'packages/client/src/' + n + '.js'), 'utf8')); // волна 3: манифест ключей, защита от отката, подписанный конфиг точек входа
writeFileSync(join(lib, 'drive-health.js'), readFileSync(join(root, 'packages/client/src/drive-health.js'), 'utf8'));   // «Статус Prizrak-Drive» (client.js импортирует)
writeFileSync(join(lib, 'retention-keys.js'), readFileSync(join(root, 'packages/client/src/retention-keys.js'), 'utf8'));   // 2.1.149: сроки автоудаления (чистые функции)
writeFileSync(join(lib, 'room-rights.js'), readFileSync(join(root, 'packages/client/src/room-rights.js'), 'utf8'));
writeFileSync(join(lib, 'node-version.js'), readFileSync(join(root, 'packages/client/src/node-version.js'), 'utf8')); // 2.1.191: версия узлов
writeFileSync(join(lib, 'call-tones.js'), readFileSync(join(root, 'packages/client/src/call-tones.js'), 'utf8')); // 2.1.191: гудки по нормам РФ
writeFileSync(join(lib, 'sound-gate.js'), readFileSync(join(root, 'packages/client/src/sound-gate.js'), 'utf8')); // 2.1.190: лесенка звука входящих
writeFileSync(join(lib, 'history-window.js'), readFileSync(join(root, 'packages/client/src/history-window.js'), 'utf8')); // волна 1: окно ленты вокруг якоря
writeFileSync(join(lib, 'chat-queue.js'), readFileSync(join(root, 'packages/client/src/chat-queue.js'), 'utf8'));         // волна 1: очередь чата + надгробия
writeFileSync(join(lib, 'media-queue.js'), readFileSync(join(root, 'packages/client/src/media-queue.js'), 'utf8'));       // волна 2: очередь загрузок «новое первым»
writeFileSync(join(lib, 'media-pump.js'), readFileSync(join(root, 'packages/client/src/media-pump.js'), 'utf8'));         // волна 2: адаптивный насос частей
writeFileSync(join(lib, 'qr.js'), readFileSync(join(root, 'packages/client/src/qr.js'), 'utf8'));   // 2.1.166: QR-коды (профиль → сканировать при встрече)   // 2.1.160: роли и права в группах (чистые функции)

// Мобильная заглушка call.js: транспорт звонков (stealth/SRTP) тянет node:tls/net,
// которых нет в React Native. Аудио/видео-звонки в мобильном v1 не поддержаны —
// сохраняем только чистую parseRelay, а Call бросает понятную ошибку при попытке звонка.
const callStub = `// call.js (mobile stub) — звонки в мобильном клиенте пока не поддержаны.
export function parseRelay(relayUrl) {
  const s = String(relayUrl).replace(/^stealth:\\/\\//, '');
  const [host, port] = s.split(':');
  return { host: host || '127.0.0.1', port: Number(port || 8810) };
}
export class Call {
  constructor() { throw new Error('Звонки пока недоступны в мобильном клиенте Prizrak'); }
}
`;
writeFileSync(join(lib, 'call.js'), callStub);

function scan(dir) {
  for (const f of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, f.name);
    if (f.isDirectory()) scan(p);
    else if (f.name.endsWith('.js')) {
      const code = readFileSync(p, 'utf8');
      if (/from\s+['"]\.\.\/\.\.\//.test(code)) {
        console.error(`❌ В ${p} остался внешний импорт ../../ — сборка сломается`);
        process.exit(1);
      }
    }
  }
}
scan(lib);
// Волна 1: «Что нового» на телефоне — тот же changelog-data.js, что на сайте (единый источник), как ES-модуль.
try {
  const cl = readFileSync(join(root, 'web', 'changelog-data.js'), 'utf8').replace('window.CHANGELOG = [', 'export const CHANGELOG = [');
  writeFileSync(join(root, 'packages', 'mobile', 'src', 'changelog-data.js'), '// СГЕНЕРИРОВАНО scripts/sync-mobile-lib.mjs из web/changelog-data.js — не править руками.\n' + cl);
} catch (e) { console.warn('⚠ mobile changelog-data.js не записан:', e.message); }
console.log('✅ mobile/src/lib синхронизирован (crypto + transport + client + call), внешних импортов нет');
